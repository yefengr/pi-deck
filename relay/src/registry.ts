import { encodeFileRoute, encodeOuter, type Endpoint, type FileRoute, type FileRouteFrame, type HostRoute, type OuterFrame, type OwnerRoute } from '@pi-air/protocol/outer';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type WebSocket from 'ws';
import { Pairing } from './pairing.js';
import type { TransportPool } from './transport.js';

const { version }: { version: string } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export type Peer = { socket: WebSocket; id: string; role: 'host' | 'owner'; disconnect: () => void };
type HostFrame<T> = Extract<OuterFrame<'hostToRelay'>, { type: T }>;
type OwnerFrame<T> = Extract<OuterFrame<'ownerToRelay'>, { type: T }>;
type Discovery = Extract<OuterFrame<'relayToOwner'>, { type: 'device_state' | 'device_offline' | 'endpoint_upserted' | 'endpoint_removed' }>;
type Outcome = 'accepted' | 'busy' | 'stale' | 'closed' | 'denied';
type FileIngress = FileRoute<'ownerToRelay'> | FileRoute<'hostToRelay'>;
// 文件读取不依附在线 endpoint；固定桶名不能与协议 UUID 相交。
const FILE_BUCKET = 'file';
type Device = {
  id: string;
  peer?: Peer;
  control: string;
  revision: number;
  owners: Set<string>;
  endpoints: Map<string, Endpoint>;
  fileReturns: Map<string, Owner>;
  metadata: Pick<HostFrame<'device_snapshot'>, 'control_version' | 'session_version' | 'host_build'>;
};
type Owner = { peer: Peer; subscriptions: Set<string>; visible: Map<string, string>; fileReturns: Map<Device, string> };

function stateFrame(device: Device): Extract<Discovery, { type: 'device_state' }> {
  return { type: 'device_state', device_id: device.id, online: true, control_runtime_id: device.control,
    ...device.metadata, endpoints: [...device.endpoints.values()] };
}

function compareAcl(device: Device, revision: number, owners: Set<string>): 'stale' | 'conflict' | undefined {
  if (revision < device.revision) return 'stale';
  if (revision === device.revision && (device.owners.size !== owners.size || [...owners].some((id) => !device.owners.has(id)))) return 'conflict';
  return undefined;
}

export class PeerRegistry {
  private readonly devices = new Map<string, Device>();
  private readonly owners = new Map<WebSocket, Owner>();
  private readonly pairing: Pairing;

  constructor(private readonly transport: TransportPool, private readonly maxDeviceRecords: number, private readonly relayBuild: number, now = Date.now) {
    this.pairing = new Pairing(now);
  }

  ready(peer: Peer): void {
    if (peer.role === 'owner') {
      this.owners.set(peer.socket, { peer, subscriptions: new Set(), visible: new Map(), fileReturns: new Map() });
      this.toOwner(peer, { type: 'relay_info', version, relay_build: this.relayBuild });
    }
  }

  snapshot(peer: Peer, frame: HostFrame<'device_snapshot'>): boolean {
    const old = this.devices.get(peer.id);
    const owners = new Set(frame.authorized_owner_ids);
    const { control_version, session_version, host_build } = frame;
    const replacement: Device = {
      id: peer.id, peer, control: frame.control_runtime_id, revision: frame.acl_revision, owners,
      endpoints: new Map(frame.endpoints.map((ep) => [ep.endpoint_id, ep])),
      fileReturns: new Map(),
      metadata: { control_version, session_version, host_build },
    };
    const limit = !old && this.devices.size >= this.maxDeviceRecords;
    let reason = limit ? 'limit' as const : old && compareAcl(old, replacement.revision, owners);
    if (old && (old.peer === peer || old.control === replacement.control)) reason ??= 'stale';
    if (!this.fitsDiscovery(replacement)) reason ??= 'limit';
    const ack = { type: 'device_snapshot_ack' as const, control_runtime_id: replacement.control, acl_revision: replacement.revision };
    if (reason) {
      this.toHost(peer, { ...ack, accepted: false, reason });
      return false;
    }
    // 在关闭旧连接之前完成替换；其清理及迟到帧只作用于旧 socket。
    this.devices.set(peer.id, replacement);
    if (old) {
      this.clearFileReturns(old);
      for (const id of old.owners) if (!owners.has(id)) this.revoke(peer.id, id);
      old.peer?.disconnect();
    }
    if (this.toHost(peer, { ...ack, accepted: true })) this.publishState(replacement);
    return true;
  }

  subscribe(peer: Peer, frame: OwnerFrame<'subscribe_devices'>): void {
    const owner = this.owners.get(peer.socket);
    if (!owner) return;
    owner.subscriptions = new Set(frame.device_ids);
    owner.visible.clear();
    for (const id of owner.subscriptions) {
      if (!this.owners.has(peer.socket)) return;
      const device = this.devices.get(id);
      if (device?.peer && device.owners.has(peer.id)) this.show(owner, device);
      else this.toOwner(peer, { type: 'device_state', device_id: id, online: false });
    }
  }

  acl(peer: Peer, frame: HostFrame<'acl_update'>): void {
    const device = this.authority(peer, frame.control_runtime_id);
    const owners = new Set(frame.authorized_owner_ids);
    const valid = Boolean(device && !compareAcl(device, frame.acl_revision, owners));
    if (device && valid && frame.acl_revision > device.revision) {
      const revoked = [...device.owners].filter((id) => !owners.has(id));
      device.owners = owners;
      device.revision = frame.acl_revision;
      for (const id of revoked) this.revoke(device.id, id);
      this.publishState(device, false);
    }
    this.toHost(peer, { type: 'acl_ack', control_runtime_id: frame.control_runtime_id, acl_revision: frame.acl_revision, applied: valid });
  }

  endpoint(peer: Peer, frame: HostFrame<'endpoint_upsert' | 'endpoint_remove'>): 'discovery_limit' | undefined {
    const device = this.authority(peer, frame.control_runtime_id);
    if (!device) return;
    const base = { device_id: device.id, control_runtime_id: device.control };
    if (frame.type === 'endpoint_upsert') {
      const endpoints = new Map(device.endpoints);
      endpoints.set(frame.endpoint.endpoint_id, frame.endpoint);
      // 显式报告发现投影溢出，由调用方断开 Host 并记录，不能静默丢弃增量。
      if (!this.fitsDiscovery({ ...device, endpoints })) return 'discovery_limit';
      device.endpoints = endpoints;
      this.publishEndpoint(device, { type: 'endpoint_upserted', ...base, endpoint: frame.endpoint });
      return;
    }
    if (device.endpoints.get(frame.endpoint_id)?.runtime_instance_id !== frame.runtime_instance_id) return;
    device.endpoints.delete(frame.endpoint_id);
    this.publishEndpoint(device, { type: 'endpoint_removed', ...base, endpoint_id: frame.endpoint_id, runtime_instance_id: frame.runtime_instance_id });
  }

  offer(peer: Peer, frame: HostFrame<'pairing_offer'>): boolean {
    if (!this.authority(peer, frame.control_runtime_id)) return false;
    return this.pairing.offer(frame.code, { device: peer.id, host: peer.socket, control: frame.control_runtime_id, expiresAt: frame.expires_at });
  }

  resolve(peer: Peer, frame: OwnerFrame<'resolve_pairing_code'>): void {
    if (!this.owners.has(peer.socket)) return;
    const result = this.pairing.resolve(peer.socket, peer.id, frame.code, frame.request_id);
    const base = { type: 'pairing_target' as const, in_reply_to: frame.request_id };
    const device = result && this.devices.get(result.device);
    if (!result || device?.peer?.socket !== result.host || device.control !== result.control) {
      this.toOwner(peer, { ...base, found: false });
      return;
    }
    const { control_version, session_version } = device.metadata;
    this.toOwner(peer, { ...base, device_id: device.id, control_runtime_id: device.control, pair_attempt_id: result.id,
      control_version, session_version });
  }

  routeOwner(peer: Peer, frame: OwnerRoute): Outcome {
    const device = this.devices.get(frame.device_id);
    if (!device?.peer) return device?.owners.has(peer.id) ? 'closed' : 'denied';
    const result = this.authorize(device, frame, peer.id, peer.socket);
    if (typeof result === 'string') return result;
    return this.transport.route(device.peer.socket, this.lane(frame), (id) => encodeOuter('relayToHost', {
      ...frame, source_owner_id: peer.id, delivery_id: id,
    }), peer.socket, peer.id);
  }

  routeHost(peer: Peer, frame: HostRoute): Outcome {
    const device = this.devices.get(peer.id);
    if (!device || device.peer !== peer || frame.device_id !== peer.id) return 'stale';
    const result = this.authorize(device, frame, frame.target_owner_id);
    if (typeof result === 'string') return result;
    const recipients = result ? [result] : [...this.owners.values()]
      .filter(({ peer }) => peer.id === frame.target_owner_id).map(({ peer }) => peer.socket);
    const lane = this.lane(frame);
    let accepted = false;
    const busy: { socket: WebSocket; local: boolean }[] = [];
    for (const socket of recipients) {
      let bytes = 0;
      const outcome = this.transport.route(socket, lane, (id) => {
        const text = encodeOuter('relayToOwner', { ...frame, delivery_id: id });
        bytes = Buffer.byteLength(text);
        return text;
      }, peer.socket, frame.target_owner_id);
      if (outcome === 'accepted') accepted = true;
      if (outcome === 'busy') busy.push({ socket, local: this.transport.receiverBusy(socket, lane, bytes) });
    }
    // 广播部分成功不得重发。局部或全局压力造成漏副本时仅断开未接纳的接收方，令其重同步。
    if (accepted) {
      for (const { socket } of busy) this.owners.get(socket)?.peer.disconnect();
      return 'accepted';
    }
    for (const { socket, local } of busy) if (local) this.owners.get(socket)?.peer.disconnect();
    return busy.length ? 'busy' : 'closed';
  }

  routeFileOwner(peer: Peer, frame: FileRouteFrame<'ownerToRelay'>): Outcome {
    const { route } = frame;
    const device = this.devices.get(route.device_id);
    if (!device?.peer) return device?.owners.has(peer.id) ? 'closed' : 'denied';
    const owner = this.owners.get(peer.socket);
    if (!owner || owner.peer !== peer) return 'closed';
    const result = this.authorize(device, route, peer.id);
    if (typeof result === 'string') return result;
    const host = device.peer;
    const forwarded = route.op === 'read' ? { ...route, return_id: this.fileReturn(device, owner) } : route;
    return this.transport.routeFile(host.socket, this.fileLane(route), (delivery_id) => encodeFileRoute('relayToHost', {
      ...frame, route: { ...forwarded, delivery_id, source_owner_id: peer.id },
    }), peer.socket, peer.id, this.fileDeliveryAllowed(device, host, route, owner, forwarded.op === 'read' ? forwarded.return_id : undefined));
  }

  routeFileHost(peer: Peer, frame: FileRouteFrame<'hostToRelay'>): Outcome {
    const { return_id, ...route } = frame.route;
    const device = this.authority(peer, route.target.control_runtime_id);
    if (!device || route.device_id !== device.id) return 'stale';
    const result = this.authorize(device, route, route.target_owner_id);
    if (typeof result === 'string') return result;
    const owner = device.fileReturns.get(return_id);
    if (!owner) return 'closed';
    if (owner.peer.id !== route.target_owner_id) return 'denied';
    return this.transport.routeFile(owner.peer.socket, this.fileLane(route), (delivery_id) =>
      encodeFileRoute('relayToOwner', { ...frame, route: { ...route, delivery_id } }), peer.socket, route.target_owner_id,
    this.fileDeliveryAllowed(device, peer, route, owner, return_id));
  }

  private fileDeliveryAllowed(device: Device, host: Peer, route: Pick<FileIngress, 'purpose' | 'target'>, owner: Owner, returnId?: string) {
    // 待发送帧只保留重封后的字节；复核闭包不捕获原始业务头或数据块。
    return () => this.authority(host, device.control) === device && this.owners.get(owner.peer.socket) === owner
      && this.authorize(device, route, owner.peer.id) === undefined
      && (returnId === undefined || device.fileReturns.get(returnId) === owner);
  }

  private fileReturn(device: Device, owner: Owner): string {
    const existing = owner.fileReturns.get(device);
    if (existing) return existing;
    const id = randomUUID();
    owner.fileReturns.set(device, id);
    device.fileReturns.set(id, owner);
    return id;
  }

  private clearFileReturns(device: Device, ownerId?: string): void {
    for (const [id, owner] of device.fileReturns) {
      if (ownerId !== undefined && owner.peer.id !== ownerId) continue;
      device.fileReturns.delete(id);
      owner.fileReturns.delete(device);
    }
  }

  private fileLane(frame: Pick<FileIngress, 'device_id' | 'target'>) {
    return { deviceId: frame.device_id, lane: 'bulk' as const,
      endpointId: frame.target.kind === 'session' ? frame.target.endpoint_id : FILE_BUCKET };
  }

  detach(peer: Peer): void {
    this.transport.remove(peer.socket);
    this.pairing.remove(peer.socket);
    if (peer.role === 'owner') {
      const owner = this.owners.get(peer.socket);
      if (owner) for (const [device, id] of owner.fileReturns) device.fileReturns.delete(id);
      this.owners.delete(peer.socket);
      return;
    }
    const device = this.devices.get(peer.id);
    if (device?.peer !== peer) return;
    device.peer = undefined;
    device.endpoints.clear();
    this.clearFileReturns(device);
    this.publishState(device);
  }

  private authorize(device: Device, frame: OwnerRoute | HostRoute | Pick<FileIngress, 'purpose' | 'target'>, owner: string, sender?: WebSocket): Outcome | WebSocket | undefined {
    const pairing = frame.purpose === 'pairing';
    if (!pairing && !device.owners.has(owner)) return 'denied';
    const t = frame.target;
    if (t.kind === 'control' ? t.control_runtime_id !== device.control : device.endpoints.get(t.endpoint_id)?.runtime_instance_id !== t.runtime_instance_id) return 'stale';
    if (!pairing) return undefined;
    if (!device.peer) return 'closed';
    return this.pairing.check(frame.pair_attempt_id, device.peer.socket, device.id, device.control, owner, sender) ?? 'denied';
  }

  private lane(frame: OwnerRoute | HostRoute) {
    return { deviceId: frame.device_id, lane: frame.purpose === 'pairing' ? 'pairing' as const : frame.traffic_class,
      ...(frame.target.kind === 'session' ? { endpointId: frame.target.endpoint_id } : {}) };
  }

  private revoke(deviceId: string, ownerId: string): void {
    const device = this.devices.get(deviceId);
    if (device) this.clearFileReturns(device, ownerId);
    this.transport.revoke(deviceId, ownerId);
    this.pairing.revoke(deviceId);
  }

  private authority(peer: Peer, control: string): Device | undefined {
    const device = this.devices.get(peer.id);
    return device?.peer === peer && device.control === control ? device : undefined;
  }

  private fitsDiscovery(device: Device): boolean {
    try { encodeOuter('relayToOwner', stateFrame(device)); return true; } catch { return false; }
  }

  private publishEndpoint(device: Device, frame: Discovery): void {
    for (const owner of this.owners.values()) {
      if (!device.peer || owner.visible.get(device.id) !== device.control || !device.owners.has(owner.peer.id)) continue;
      this.toOwner(owner.peer, frame);
    }
  }

  private publishState(device: Device, replace = true): void {
    for (const owner of this.owners.values()) {
      if (!owner.subscriptions.has(device.id)) continue;
      const seen = owner.visible.get(device.id);
      if (device.peer && device.owners.has(owner.peer.id)) {
        if (replace || seen !== device.control) this.show(owner, device);
      } else if (seen) {
        owner.visible.delete(device.id);
        this.toOwner(owner.peer, { type: 'device_offline', device_id: device.id, control_runtime_id: seen });
      }
    }
  }

  private show(owner: Owner, device: Device): void {
    owner.visible.set(device.id, device.control);
    this.toOwner(owner.peer, stateFrame(device));
  }

  private toOwner(peer: Peer, frame: OuterFrame<'relayToOwner'>): boolean {
    return this.send(peer, encodeOuter('relayToOwner', frame));
  }

  private toHost(peer: Peer, frame: OuterFrame<'relayToHost'>): boolean {
    return this.send(peer, encodeOuter('relayToHost', frame));
  }

  private send(peer: Peer, text: string): boolean {
    const sent = this.transport.send(peer.socket, text);
    if (!sent) peer.disconnect();
    return sent;
  }
}
