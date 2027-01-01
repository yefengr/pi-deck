import { PROTOCOL_VERSION as WIRE_SESSION_VERSION } from '@pi-air/protocol/session';
import { randomBytes, randomUUID, sign } from 'node:crypto';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { hostname } from 'node:os';
import { packageHostBuild } from './package-build.js';
import WebSocket from 'ws';
import { CONTROL_VERSION, decodeControlRequest, decodePairRequest, encodeControlEvent, encodeControlResponse, encodePairOk, encodePairReply } from '@pi-air/protocol/control';
import { decodeFilePayload, decodeFileRoute, rejectedFileRequest, decodeOuter, encodeOuter, LIMITS, PAIRING_TTL_MAX_MS, PAIRING_TTL_MIN_MS, PROTOCOL_VERSION, type Endpoint, type OuterFrame, type RouteToHost } from '@pi-air/protocol/outer';
import { encodeServerFrameV2, PROTOCOL_VERSION_V2, TOOL_DETAILS_CAPABILITY, type ClientFrame, type ServerFrame } from '@pi-air/protocol/session';
import { decodeSession, sessionError } from '../worker/session.js';
import { executeControl, type ControlContext } from './control.js';
import { notificationsFor } from './notifications.js';
import { sanitizeDisplayName } from './display-name.js';
import type { ManagedManifest } from './managed-manifest.js';
import { RelayDownloads } from './relay-download.js';
import { RelayRoute } from './relay-route.js';
import { attachmentRequest, settleAttachment } from './relay-upload.js';
import { AirError, type Slot } from './store.js';

const ACK_TIMEOUT_MS = 5_000;
const HEARTBEAT_TIMEOUT_MS = 2 * LIMITS.heartbeatMs;
const OUTPUT_ACK_TIMEOUT_MS = 2_000;
const MAX_PENDING_OUTPUT_ACKS = 512;
const PUSH_TTL_MS = 30 * 60_000;
const MAX_PUSH_SUBSCRIPTIONS = 2048;
const PUSH_BYTES = 1024 * 1024;
const MAX_RECONNECT_MS = 15_000;
const OUTBOUND_SOCKET_BYTES = 8 * 1024 * 1024;
const OUTBOUND_CONTROL_RESERVE = 512 * 1024;
const ENDPOINT_SYNC_RETRY_MS = 25;
const PAIR_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

type Snapshot = Extract<OuterFrame<'hostToRelay'>, { type: 'device_snapshot' }>;
type Generation = {
  disconnected: AbortController;
  downloads?: RelayDownloads;
  ws: WebSocket;
  control: string;
  phase: 'challenge' | 'snapshot' | 'ready';
  snapshotRevision?: number;
  appliedRevision?: number;
  waitingRevision?: number;
  timer?: NodeJS.Timeout;
  heartbeatTimer?: NodeJS.Timeout;
  endpointRetry?: NodeJS.Timeout;
  announced: Map<string, Endpoint>;
  listOwners: Set<string>;
};
type PendingOutput = {
  gen: Generation;
  owner: string;
  timer: NodeJS.Timeout;
  resolve: (accepted: boolean) => void;
};
type PushSubscription = {
  gen: Generation;
  owner: string;
  endpointId: string;
  runtimeId: string;
  expiresAt: number;
};
type PairOffer = {
  code: string;
  expiresAt: number;
  generation: Generation;
  consumed?: { owner: string; requestId: string; attempt: string; route?: RouteToHost; revision: number };
};

export function relayUrl(raw: string): URL {
  const url = new URL(raw);
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && loopback))) throw new AirError('invalid_relay_url');
  return url;
}

export class RelayLink {
  private generation?: Generation;
  private retiring?: Generation;
  private retry?: NodeJS.Timeout;
  private failed = 0;
  private closed = false;
  private offer?: PairOffer;
  private controlPending = 0;
  private readonly pendingOutputs = new Map<string, PendingOutput>();
  private readonly pushSubscriptions = new Map<string, PushSubscription>();
  private readonly revocations = new Map<string, symbol>();
  private readonly displayHostname?: string;
  private readonly agent: HttpAgent | false;
  private readonly fixedUrl?: URL;
  private readonly hostBuild: number;
  private readonly routeSelection?: RelayRoute;

  constructor(source: URL | ManagedManifest, private readonly ctx: ControlContext, proxy?: URL) {
    const fixed = source instanceof URL;
    const secure = fixed ? source.protocol === 'wss:' : source.site.startsWith('https:');
    // 目录、健康探测和 WS 共用专用 agent，不读取终端代理或全局 agent。
    this.agent = fixed && !proxy ? false : secure
      ? new HttpsAgent({ proxyEnv: proxy ? { HTTPS_PROXY: proxy.href } : {}, timeout: ACK_TIMEOUT_MS })
      : new HttpAgent({ proxyEnv: proxy ? { HTTP_PROXY: proxy.href } : {}, timeout: ACK_TIMEOUT_MS });
    const packaged = packageHostBuild();
    if (!fixed && packaged && source.build !== packaged) throw new AirError('invalid_managed_manifest');
    this.hostBuild = fixed ? packaged : source.build;
    if (fixed) this.fixedUrl = source;
    else {
      this.routeSelection = new RelayRoute(ctx.store.root, source, this.agent as HttpAgent, () => this.routeChanged());
    }
    notificationsFor(ctx.store).connect(fixed ? undefined : source.site, ctx.unavailableProjects, revision => this.notifyCompletions(revision));
    try { this.displayHostname = sanitizeDisplayName(hostname()); } catch { /* 无法获取时省略可选名称。 */ }
  }

  get ready(): boolean { return this.generation?.phase === 'ready'; }

  get managedStatus(): { host_build: number; relay_supported: boolean | null } | undefined {
    return this.routeSelection ? { host_build: this.hostBuild, relay_supported: this.routeSelection.supported ?? null } : undefined;
  }

  start(): void {
    if (this.closed || this.generation || this.retiring || this.retry) return;
    this.routeSelection?.start();
    const url = this.fixedUrl ?? this.routeSelection?.url;
    if (!url) return;
    const ws = new WebSocket(url, { agent: this.agent, handshakeTimeout: ACK_TIMEOUT_MS, perMessageDeflate: false, maxPayload: LIMITS.sessionBytes });
    const gen: Generation = { disconnected: new AbortController(), ws, control: randomUUID(), phase: 'challenge', announced: new Map(), listOwners: new Set() };
    notificationsFor(this.ctx.store).activity.clear();
    this.generation = gen;
    this.deadline(gen);
    ws.on('error', () => ws.terminate());
    ws.on('close', () => this.disconnected(gen));
    ws.on('ping', () => this.heartbeatDeadline(gen));
    ws.on('open', () => {
      try { this.send(gen, { type: 'hello', protocol_version: PROTOCOL_VERSION, role: 'host', pubkey: this.ctx.store.state.deviceId }); }
      catch { ws.terminate(); }
    });
    ws.on('message', (data, binary) => {
      if (gen !== this.generation) return;
      try {
        if (binary) {
          if (gen.phase === 'ready' && data instanceof Uint8Array) this.fileRoute(gen, data);
          return;
        }
        const frame = decodeOuter('relayToHost', data.toString());
        this.receive(gen, frame);
      } catch {
        // 永不在错误里打印线上的 ct、签名或配对码。
      }
    });
  }

  close(): void {
    notificationsFor(this.ctx.store).close();
    this.closed = true;
    this.routeSelection?.close();
    clearTimeout(this.retry);
    this.retry = undefined;
    this.retireGeneration();
    if (this.agent) this.agent.destroy();
  }

  private routeChanged(): void {
    clearTimeout(this.retry);
    this.retry = undefined;
    this.failed = 0;
    this.retireGeneration();
    this.start();
  }

  private retireGeneration(): void {
    const gen = this.generation;
    if (!gen) return;
    // 立即废止旧代输出；等旧 socket 关闭后才能启动下一代。
    this.generation = undefined;
    this.retiring = gen;
    this.offer = undefined;
    this.revocations.clear();
    this.releaseGeneration(gen);
    gen.ws.terminate();
  }

  validateCapacity(slots: readonly Slot[]): void {
    const control = this.generation?.control ?? randomUUID();
    const endpoints = this.endpoints(slots, true);
    try {
      encodeOuter('hostToRelay', this.snapshot(control, endpoints));
      encodeOuter('relayToOwner', { type: 'device_state', device_id: this.ctx.store.state.deviceId,
        online: true, control_runtime_id: control, ...this.discoveryMetadata(), endpoints });
    } catch { throw new AirError('capacity'); }
  }

  createOffer(ttlMs: number = LIMITS.pairingTtlMs): { code: string; expires_at: number } {
    const gen = this.generation;
    if (gen?.phase !== 'ready') throw new AirError('relay_offline');
    if (!Number.isSafeInteger(ttlMs) || ttlMs < PAIRING_TTL_MIN_MS || ttlMs > PAIRING_TTL_MAX_MS) throw new AirError('invalid_ttl');
    const code = Array.from(randomBytes(8), (byte) => PAIR_ALPHABET[byte & 31]!).join('');
    const expiresAt = Date.now() + ttlMs;
    if (!this.send(gen, { type: 'pairing_offer', control_runtime_id: gen.control, code, expires_at: expiresAt })) throw new AirError('relay_offline');
    this.offer = { code, expiresAt, generation: gen };
    return { code, expires_at: expiresAt };
  }

  revoke(owner: string): void {
    this.ctx.providers?.revoke(owner);
    this.revocations.delete(owner);
    this.generation?.downloads?.revoke(owner);
    this.generation?.listOwners.delete(owner);
    this.failPendingOutputs(owner);
    for (const [key, subscription] of this.pushSubscriptions) {
      if (subscription.owner === owner) this.pushSubscriptions.delete(key);
    }
    this.offer = undefined;
    this.syncAcl();
  }

  syncEndpoints(): void {
    const gen = this.generation;
    if (gen?.phase !== 'ready') return;
    const next = new Map(this.endpoints().map((ep) => [ep.endpoint_id, ep]));
    for (const [id, ep] of gen.announced) {
      if (next.has(id)) continue;
      if (!this.send(gen, { type: 'endpoint_remove', control_runtime_id: gen.control, endpoint_id: id, runtime_instance_id: ep.runtime_instance_id })) return this.retryEndpoints(gen);
      gen.announced.delete(id);
    }
    for (const [id, ep] of next) {
      if (JSON.stringify(gen.announced.get(id)) === JSON.stringify(ep)) continue;
      if (!this.send(gen, { type: 'endpoint_upsert', control_runtime_id: gen.control, endpoint: ep })) return this.retryEndpoints(gen);
      gen.announced.set(id, ep);
    }
    this.prunePushSubscriptions(gen);
    clearTimeout(gen.endpointRetry);
    gen.endpointRetry = undefined;
  }

  private retryEndpoints(gen: Generation): void {
    gen.endpointRetry ??= setTimeout(() => {
      gen.endpointRetry = undefined;
      if (gen === this.generation) this.syncEndpoints();
    }, ENDPOINT_SYNC_RETRY_MS).unref();
  }

  private receive(gen: Generation, frame: OuterFrame<'relayToHost'>): void {
    if (gen.phase === 'challenge') {
      if (frame.type !== 'challenge') return;
      const sig = sign(null, Buffer.from(frame.nonce, 'base64'), this.ctx.store.privateKey).toString('base64');
      const snapshot = this.snapshot(gen.control, this.endpoints());
      gen.snapshotRevision = snapshot.acl_revision;
      gen.announced = new Map(snapshot.endpoints.map((ep) => [ep.endpoint_id, ep]));
      gen.phase = 'snapshot';
      this.deadline(gen);
      if (!this.send(gen, { type: 'auth', sig }) || !this.send(gen, snapshot)) gen.ws.terminate();
      return;
    }
    if (gen.phase === 'snapshot') {
      if (frame.type !== 'device_snapshot_ack' || frame.control_runtime_id !== gen.control || frame.acl_revision !== gen.snapshotRevision) return;
      if (!frame.accepted) return gen.ws.terminate();
      gen.appliedRevision = frame.acl_revision;
      gen.phase = 'ready';
      this.failed = 0;
      clearTimeout(gen.timer);
      this.heartbeatDeadline(gen);
      this.syncAcl();
      this.syncEndpoints();
      return;
    }
    if (frame.type === 'acl_ack') {
      if (frame.control_runtime_id !== gen.control || frame.acl_revision !== gen.waitingRevision) return;
      if (!frame.applied) return gen.ws.terminate();
      clearTimeout(gen.timer);
      gen.appliedRevision = frame.acl_revision;
      gen.waitingRevision = undefined;
      this.syncAcl();
      this.finishPair(gen);
      return;
    }
    if (frame.type === 'route_ack') {
      gen.downloads?.acknowledge(frame);
      this.completeOutput(frame.route_id, frame.outcome === 'accepted');
      return;
    }
    if (frame.type === 'route') void this.route(gen, frame);
  }

  private syncAcl(): void {
    const gen = this.generation;
    if (gen?.phase !== 'ready') return;
    const state = this.ctx.store.state;
    if (gen.waitingRevision === state.aclRevision || gen.appliedRevision === state.aclRevision) return;
    gen.waitingRevision = state.aclRevision;
    if (!this.send(gen, {
      type: 'acl_update', control_runtime_id: gen.control, acl_revision: state.aclRevision, authorized_owner_ids: state.owners.map((owner) => owner.publicKey),
    })) return gen.ws.terminate();
    this.deadline(gen);
  }

  private fileRoute(gen: Generation, data: Uint8Array): void {
    const envelope = decodeFileRoute('relayToHost', data);
    const { route } = envelope;
    const owner = route.source_owner_id;
    try {
      if (route.device_id !== this.ctx.store.state.deviceId || !this.ctx.accepting() || !this.allowed(owner)) return;
      const permit = this.revocations.get(owner) ?? Symbol('authorization');
      this.revocations.set(owner, permit);
      const valid = () => this.generation === gen && this.revocations.get(owner) === permit &&
        this.ctx.accepting() && this.allowed(owner) && gen.ws.readyState === WebSocket.OPEN;
      let payload;
      try { payload = decodeFilePayload<'relayToHost'>(envelope); }
      catch {
        const rejected = rejectedFileRequest(envelope);
        if (route.op === 'read' && rejected?.op === 'read' && route.target.control_runtime_id === gen.control) {
          gen.downloads ??= new RelayDownloads(this.ctx, gen.ws, gen.disconnected.signal);
          void gen.downloads.accept(route, rejected, valid).catch(() => {});
        } else if (route.op === 'upload' && rejected?.op === 'upload' &&
            gen.announced.get(route.target.endpoint_id)?.runtime_instance_id === route.target.runtime_instance_id) {
          const ct = Buffer.from(encodeServerFrameV2({ type: 'attachment_error', protocol_version: WIRE_SESSION_VERSION,
            target_channel_id: rejected.channel_id, in_reply_to: rejected.id, session_id: rejected.session_id,
            upload_scope: rejected.upload_scope, upload_id: rejected.upload_id, code: 'invalid_upload', retryable: false })).toString('base64');
          this.send(gen, { type: 'route', target_owner_id: owner, device_id: route.device_id, purpose: 'session',
            target: route.target, route_id: randomUUID(), traffic_class: 'normal', ct });
        }
        return;
      }
      const { header, bytes } = payload;
      if (route.op === 'read' && header.type === 'read') {
        if (route.target.control_runtime_id !== gen.control) return;
        gen.downloads ??= new RelayDownloads(this.ctx, gen.ws, gen.disconnected.signal);
        void gen.downloads.accept(route, header, valid).catch(() => {});
        return;
      }
      if (route.op !== 'upload' || header.type !== 'upload') return;
      const { endpoint_id: endpoint, runtime_instance_id: runtime } = route.target;
      const current = () => gen.announced.get(endpoint)?.runtime_instance_id === runtime;
      void settleAttachment(header, () => this.ctx.supervisor.session(endpoint, runtime, {
        ownerId: owner, trafficClass: 'bulk', heartbeat: false, upload: { header, bytes: new Uint8Array(bytes) },
      }), current).then(ct => {
        if (this.generation !== gen || this.revocations.get(owner) !== permit || !this.allowed(owner)) return;
        this.send(gen, { type: 'route', target_owner_id: owner, device_id: route.device_id, purpose: 'session',
          target: route.target, route_id: randomUUID(), traffic_class: 'normal', ct });
      }).catch(() => { /* 连接已失效时不跨代补发。 */ });
    } finally {
      this.send(gen, { type: 'route_credit', delivery_id: route.delivery_id });
    }
  }

  private async route(gen: Generation, route: RouteToHost): Promise<void> {
    let admitted: Promise<string | undefined> | undefined;
    let outputClass: RouteToHost['traffic_class'] | undefined;
    const owner = route.source_owner_id;
    const permit = this.revocations.get(owner) ?? Symbol('authorization');
    try {
      outputClass = route.purpose === 'session' ? this.sessionTrafficClass(route) : undefined;
      admitted = this.admit(gen, route, permit, outputClass);
      if (admitted) this.revocations.set(owner, permit);
    }
    catch { /* 非法内层、撤销或过载：丢弃该副本。 */ }
    finally {
      // 数据已进入有界本地准入队列或被丢弃。Relay credit 不等待模型完成，
      // 否则单个卡死 Worker 会被误判为整条 Host 连接不读。
      this.send(gen, { type: 'route_credit', delivery_id: route.delivery_id });
    }
    try {
      const ct = await admitted;
      if (ct && this.revocations.get(owner) === permit && this.allowed(owner)) this.respond(gen, route, ct, outputClass);
    } catch { /* 不输出 ct、SDK 错误或敏感数据。 */ }
  }

  private admit(
    gen: Generation,
    route: RouteToHost,
    permit: symbol,
    outputClass: RouteToHost['traffic_class'] | undefined,
  ): Promise<string | undefined> | undefined {
    if (route.device_id !== this.ctx.store.state.deviceId || !this.ctx.accepting()) return;
    if (route.target.kind === 'control' && route.target.control_runtime_id !== gen.control) return;
    if (route.purpose === 'pairing') { this.pair(gen, route); return; }
    if (!this.allowed(route.source_owner_id)) return;
    if (route.purpose === 'control') {
      const request = decodeControlRequest(route.ct);
      if (request.type === 'page_activity') {
        gen.listOwners.add(route.source_owner_id);
        return executeControl(this.ctx, route.source_owner_id, request).then(encodeControlResponse);
      }
      if (this.controlPending >= 64) {
        return Promise.resolve(encodeControlResponse({
          type: `${request.type}_result`, control_version: CONTROL_VERSION, in_reply_to: request.request_id,
          target_channel_id: request.channel_id, status: 'error', error: { code: 'capacity' },
        }));
      }
      this.controlPending++;
      const owner = route.source_owner_id;
      if (request.type === 'list_slots' || request.type === 'completion_list') gen.listOwners.add(owner);
      const previousPin = request.type === 'set_session_pin'
        ? this.ctx.store.state.slots.find(slot => slot.slot_id === request.slot_id)?.pinnedAt : undefined;
      return executeControl(this.ctx, owner, request, gen.disconnected.signal, (event) =>
        this.output(gen, route, permit, 'control', encodeControlEvent(event)),
      ).then(response => {
        if (response.type === 'set_session_pin_result' && response.status === 'ok' && previousPin !== response.result.pinned_at) {
          this.notifyPinChange(gen, owner, request.channel_id);
        }
        return encodeControlResponse(response);
      }).finally(() => this.controlPending--);
    }
    if (route.target.kind === 'session' && route.traffic_class !== 'control') {
      const request = decodeSession(route.ct);
      const target = route.target;
      const trafficClass = route.traffic_class;
      const submit = () => {
        if (this.ctx.supervisor.revoking(target.endpoint_id, target.runtime_instance_id, route.source_owner_id) ||
            !this.registerPush(gen, route, request)) throw new AirError('capacity');
        return this.ctx.supervisor.session(target.endpoint_id, target.runtime_instance_id, {
          ownerId: route.source_owner_id, ct: route.ct, trafficClass, heartbeat: request.type === 'ping',
          onOutput: (ct) => this.output(gen, route, permit, outputClass ?? 'normal', ct),
        });
      };
      if (attachmentRequest(request)) return settleAttachment(request, submit,
        () => gen.announced.get(target.endpoint_id)?.runtime_instance_id === target.runtime_instance_id);
      try {
        return submit();
      } catch (error) {
        if (!(error instanceof AirError) || !['capacity', 'stale', 'slot_unknown', 'not_found'].includes(error.code)) throw error;
        const busy = error.code === 'capacity';
        const reply: ServerFrame = request.type === 'user_message' ? {
          protocol_version: WIRE_SESSION_VERSION, type: 'user_message_status', session_id: request.session_id, leaf_id: request.leaf_id,
          client_request_id: request.client_request_id, target_channel_id: request.channel_id, in_reply_to: request.id,
          status: 'rejected', code: busy ? 'queue_full' : 'invalid_target', retryable: false,
        } : sessionError(request, busy ? 'internal_error' : 'invalid_leaf', busy ? '会话通道已满，请重新同步' : '会话已停止或代次已变更');
        return Promise.resolve(Buffer.from(encodeServerFrameV2(reply)).toString('base64'));
      }
    }
  }

  private pair(gen: Generation, route: RouteToHost): void {
    const offer = this.offer;
    if (!offer || offer.generation !== gen || Date.now() >= offer.expiresAt || !route.pair_attempt_id) return;
    const request = decodePairRequest(route.ct);
    if (request.code !== offer.code) return;
    const owner = route.source_owner_id;
    if (offer.consumed) {
      if (offer.consumed.owner !== owner || offer.consumed.requestId !== request.request_id || offer.consumed.attempt !== route.pair_attempt_id) return;
      offer.consumed.route = route;
    } else {
      const notifications = notificationsFor(this.ctx.store);
      notifications.forget(owner);
      if (this.allowed(owner)) {
        try { notifications.bindings.beforeRepair(owner); }
        catch {
          this.respond(gen, route, encodePairReply({ type: 'pair_error', control_version: CONTROL_VERSION,
            in_reply_to: request.request_id, device_id: this.ctx.store.state.deviceId, code: 'notification_storage' }));
          return;
        }
      } else {
        if (this.ctx.store.state.owners.length >= LIMITS.maxOwners) return;
        const previous = this.ctx.store.state.aclRevision;
        this.ctx.store.update((draft) => {
          draft.owners.push({ publicKey: owner, permissions: {} });
          draft.aclRevision++;
        });
        notifications.bindings.aclChanged(owner, previous);
      }
      offer.consumed = { owner, requestId: request.request_id, attempt: route.pair_attempt_id, route, revision: this.ctx.store.state.aclRevision };
    }
    this.syncAcl();
    this.finishPair(gen);
  }

  private finishPair(gen: Generation): void {
    const offer = this.offer;
    const pair = offer?.consumed;
    if (!offer || !pair?.route || offer.generation !== gen || Date.now() >= offer.expiresAt || !this.allowed(pair.owner)) return;
    if (gen.appliedRevision === undefined || gen.appliedRevision < pair.revision || gen.appliedRevision !== this.ctx.store.state.aclRevision) return;
    const route = pair.route;
    pair.route = undefined;
    this.respond(gen, route, encodePairOk({
      type: 'pair_ok', control_version: CONTROL_VERSION, in_reply_to: pair.requestId, device_id: this.ctx.store.state.deviceId,
      ...(this.displayHostname ? { hostname: this.displayHostname } : {}),
    }));
  }

  private respond(gen: Generation, route: RouteToHost, ct: string, trafficClass?: RouteToHost['traffic_class']): void {
    const sent = this.forward(gen, route, randomUUID(), trafficClass ?? route.traffic_class, ct);
    // 第一阶段会话只产生有界的小回执。若连保留的审计失败回执也不能送出，
    // 保持未知结果，绝不自动重发业务变更。
    if (!sent && route.purpose === 'session') {
      const request = decodeSession(route.ct);
      const failure = Buffer.from(encodeServerFrameV2(sessionError(request, 'internal_error', '会话回执未能送出，请重新同步'))).toString('base64');
      this.forward(gen, route, randomUUID(), trafficClass ?? route.traffic_class, failure, true);
    }
  }

  /** 单帧输出逐跳等待 Relay ACK；超时或有界队列满时让上游停止，不重发。 */
  private output(
    gen: Generation,
    route: RouteToHost,
    permit: symbol,
    trafficClass: RouteToHost['traffic_class'],
    ct: string,
  ): Promise<boolean> {
    if (this.generation !== gen || this.revocations.get(route.source_owner_id) !== permit || !this.allowed(route.source_owner_id)) {
      return Promise.resolve(false);
    }
    if (this.pendingOutputs.size >= MAX_PENDING_OUTPUT_ACKS) return Promise.resolve(false);
    const routeId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingOutputs.delete(routeId);
        resolve(false);
      }, OUTPUT_ACK_TIMEOUT_MS);
      timer.unref();
      this.pendingOutputs.set(routeId, { gen, owner: route.source_owner_id, timer, resolve });
      if (this.forward(gen, route, routeId, trafficClass, ct)) return;
      clearTimeout(timer);
      this.pendingOutputs.delete(routeId);
      resolve(false);
    });
  }

  /** 只向本代已准入且仍公告同一 runtime 的 Owner 推送，具体 channel 由 Worker 校验。 */
  async pushSession(slotId: string, runtimeId: string, ownerId: string, ct: string): Promise<boolean> {
    const gen = this.generation;
    if (this.closed || !this.ctx.accepting() || gen?.phase !== 'ready' || !this.allowed(ownerId) ||
        Buffer.byteLength(ct, 'utf8') > PUSH_BYTES) return false;
    this.prunePushSubscriptions(gen);
    const targets: PushSubscription[] = [];
    for (const subscription of this.pushSubscriptions.values()) {
      if (subscription.gen !== gen || subscription.owner !== ownerId || subscription.endpointId !== slotId ||
          subscription.runtimeId !== runtimeId) continue;
      targets.push(subscription);
    }
    if (targets.length === 0) return false;
    const results = await Promise.all(targets.map((target) => this.pushOnce(gen, target, ct)));
    return results.every(Boolean);
  }

  private registerPush(gen: Generation, route: RouteToHost, request: ClientFrame): boolean {
    if (route.target.kind !== 'session') return true;
    const endpoint = gen.announced.get(route.target.endpoint_id);
    if (!endpoint || endpoint.runtime_instance_id !== route.target.runtime_instance_id) return true;
    this.prunePushSubscriptions(gen);
    const key = this.pushKey(route.source_owner_id, route.target.endpoint_id, route.target.runtime_instance_id);
    if (!this.pushSubscriptions.has(key)) {
      if (request.type === 'session_hello' && request.tool_details !== TOOL_DETAILS_CAPABILITY) return true;
      if (this.pushSubscriptions.size >= MAX_PUSH_SUBSCRIPTIONS) return false;
    }
    // Relay 的投递路由可能先于 Worker channel 过期（例如队列延迟或重连）。
    // 在派发前恢复路由，Worker 仍独立校验 channel、Owner 和会话，不放行过期请求。
    this.pushSubscriptions.set(key, {
      gen, owner: route.source_owner_id, endpointId: route.target.endpoint_id,
      runtimeId: route.target.runtime_instance_id, expiresAt: Date.now() + PUSH_TTL_MS,
    });
    return true;
  }

  private pushOnce(gen: Generation, subscription: PushSubscription, ct: string): Promise<boolean> {
    if (this.generation !== gen || !this.allowed(subscription.owner) ||
        gen.announced.get(subscription.endpointId)?.runtime_instance_id !== subscription.runtimeId) {
      return Promise.resolve(false);
    }
    if (this.pendingOutputs.size >= MAX_PENDING_OUTPUT_ACKS) return Promise.resolve(false);
    const routeId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingOutputs.delete(routeId);
        resolve(false);
      }, OUTPUT_ACK_TIMEOUT_MS);
      timer.unref();
      this.pendingOutputs.set(routeId, { gen, owner: subscription.owner, timer, resolve });
      const sent = this.send(gen, {
        type: 'route', device_id: this.ctx.store.state.deviceId, purpose: 'session',
        target: { kind: 'session', endpoint_id: subscription.endpointId, runtime_instance_id: subscription.runtimeId },
        route_id: routeId, traffic_class: 'normal', ct, target_owner_id: subscription.owner,
      });
      if (sent) return;
      clearTimeout(timer);
      this.pendingOutputs.delete(routeId);
      resolve(false);
    });
  }

  private pushKey(owner: string, endpointId: string, runtimeId: string): string {
    return `${owner}\u0000${endpointId}\u0000${runtimeId}`;
  }

  private prunePushSubscriptions(gen?: Generation): void {
    const now = Date.now();
    for (const [key, subscription] of this.pushSubscriptions) {
      const announced = subscription.gen.announced.get(subscription.endpointId);
      if (subscription.expiresAt <= now || subscription.gen !== this.generation ||
          (gen !== undefined && subscription.gen !== gen) ||
          announced?.runtime_instance_id !== subscription.runtimeId) {
        this.pushSubscriptions.delete(key);
      }
    }
  }

  private completeOutput(routeId: string, accepted: boolean): void {
    const pending = this.pendingOutputs.get(routeId);
    if (!pending) return;
    this.pendingOutputs.delete(routeId);
    clearTimeout(pending.timer);
    pending.resolve(accepted && pending.gen === this.generation);
  }

  private failPendingOutputs(owner?: string, gen?: Generation): void {
    for (const [routeId, pending] of this.pendingOutputs) {
      if (owner !== undefined && pending.owner !== owner) continue;
      if (gen !== undefined && pending.gen !== gen) continue;
      this.pendingOutputs.delete(routeId);
      clearTimeout(pending.timer);
      pending.resolve(false);
    }
  }

  private forward(
    gen: Generation,
    route: RouteToHost,
    routeId: string,
    trafficClass: RouteToHost['traffic_class'],
    ct: string,
    failure = false,
  ): boolean {
    return this.send(gen, {
      type: 'route', device_id: route.device_id, purpose: route.purpose, target: route.target, route_id: routeId,
      traffic_class: trafficClass, ct, target_owner_id: route.source_owner_id,
      ...(route.pair_attempt_id ? { pair_attempt_id: route.pair_attempt_id } : {}),
    }, failure);
  }

  /** history 输出由初始请求推断 bulk；其余沿用入站类，不逐片解码 Worker ct。 */
  private sessionTrafficClass(route: RouteToHost): RouteToHost['traffic_class'] {
    if (route.traffic_class === 'bulk') return 'bulk';
    try {
      return decodeSession(route.ct).type === 'session_sync' ? 'bulk' : 'normal';
    } catch {
      return 'normal';
    }
  }

  // Relay 已按 Owner 分发到各窗口。只给同一 Owner 提供发起页标识，其他终端只看到失效提示。
  private notifyCompletions(revision: number): void {
    const gen = this.generation;
    if (gen?.phase !== 'ready' || !this.ctx.accepting()) return;
    const ct = encodeControlEvent({ type: 'completions_changed', control_version: CONTROL_VERSION, revision });
    for (const owner of gen.listOwners) {
      if (this.generation !== gen || !this.ctx.accepting()) return;
      if (!this.allowed(owner)) continue;
      this.send(gen, { type: 'route', device_id: this.ctx.store.state.deviceId, purpose: 'control',
        target: { kind: 'control', control_runtime_id: gen.control }, route_id: randomUUID(), traffic_class: 'control',
        ct, target_owner_id: owner });
    }
  }

  private notifyPinChange(gen: Generation, source: string, channel: string): void {
    if (this.generation !== gen || !this.ctx.accepting()) return;
    for (const owner of gen.listOwners) {
      if (!this.allowed(owner)) continue;
      const ct = encodeControlEvent({ type: 'session_pins_changed', control_version: CONTROL_VERSION,
        ...(owner === source ? { except_channel_id: channel } : {}) });
      if (!this.send(gen, { type: 'route', device_id: this.ctx.store.state.deviceId, purpose: 'control',
        target: { kind: 'control', control_runtime_id: gen.control }, route_id: randomUUID(), traffic_class: 'control',
        ct, target_owner_id: owner })) return;
    }
  }

  private allowed(owner: string): boolean {
    return this.ctx.store.state.owners.some((record) => record.publicKey === owner);
  }

  private discoveryMetadata() {
    return { control_version: CONTROL_VERSION, session_version: PROTOCOL_VERSION_V2, host_build: this.hostBuild };
  }

  private snapshot(control: string, endpoints: Endpoint[]): Snapshot {
    const state = this.ctx.store.state;
    return { type: 'device_snapshot', control_runtime_id: control, ...this.discoveryMetadata(),
      acl_revision: state.aclRevision, authorized_owner_ids: state.owners.map((owner) => owner.publicKey), endpoints };
  }

  private endpoints(slots: readonly Slot[] = this.ctx.store.state.slots, includeStarting = false): Endpoint[] {
    const projects = new Map(this.ctx.store.state.projects.map((p) => [p.project_id, p.name]));
    return slots.flatMap((slot) => {
      if (!slot.runtime_instance_id || (slot.state !== 'ready' && slot.state !== 'running' && !(includeStarting && slot.state === 'starting'))) return [];
      return [{ endpoint_id: slot.slot_id, runtime_instance_id: slot.runtime_instance_id, metadata: { name: projects.get(slot.project_id) ?? 'Session', working: slot.state === 'running' } }];
    });
  }

  private send(gen: Generation, frame: OuterFrame<'hostToRelay'>, failure = false): boolean {
    if (this.generation !== gen || gen.ws.readyState !== WebSocket.OPEN) return false;
    const text = encodeOuter('hostToRelay', frame);
    const limit = frame.type === 'route' && frame.purpose === 'session'
      ? OUTBOUND_SOCKET_BYTES - (failure ? OUTBOUND_CONTROL_RESERVE / 2 : OUTBOUND_CONTROL_RESERVE) : OUTBOUND_SOCKET_BYTES;
    if (gen.ws.bufferedAmount + Buffer.byteLength(text) > limit) return false;
    gen.ws.send(text, (error) => { if (error) gen.ws.terminate(); else gen.downloads?.wake(); });
    return true;
  }

  private deadline(gen: Generation): void {
    clearTimeout(gen.timer);
    gen.timer = setTimeout(() => gen.ws.terminate(), ACK_TIMEOUT_MS);
    gen.timer.unref();
  }

  // 静默断网时 TCP 可能始终不报错。独立于握手和 ACL 回执计时，只终止失联的这一代连接。
  private heartbeatDeadline(gen: Generation): void {
    if (gen !== this.generation || gen.phase !== 'ready') return;
    clearTimeout(gen.heartbeatTimer);
    gen.heartbeatTimer = setTimeout(() => gen.ws.terminate(), HEARTBEAT_TIMEOUT_MS).unref();
  }

  private releaseGeneration(gen: Generation): void {
    gen.disconnected.abort();
    clearTimeout(gen.timer);
    clearTimeout(gen.heartbeatTimer);
    clearTimeout(gen.endpointRetry);
    this.failPendingOutputs(undefined, gen);
    for (const [key, subscription] of this.pushSubscriptions) {
      if (subscription.gen === gen) this.pushSubscriptions.delete(key);
    }
  }

  private disconnected(gen: Generation): void {
    if (this.retiring === gen) {
      this.retiring = undefined;
      this.start();
      return;
    }
    if (this.generation !== gen) return;
    this.generation = undefined;
    this.offer = undefined;
    this.releaseGeneration(gen);
    if (this.closed) return;
    this.routeSelection?.refreshOnDisconnect();
    const base = Math.min(MAX_RECONNECT_MS, 250 * 2 ** Math.min(this.failed++, 7));
    this.retry = setTimeout(() => { this.retry = undefined; this.start(); }, base / 2 + Math.random() * base / 2);
  }
}
