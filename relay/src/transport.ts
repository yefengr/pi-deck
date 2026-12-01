import { randomUUID } from 'node:crypto';
import { clearQueue, DeadlineHeap, enqueue, isOpen, LANES, LANE_QUOTAS, peekBucket, pendingFor, PeerState, resetLap, takeFrame } from "./transport-queues.js";
import {
  KEY_SEPARATOR,
  DEFAULT_MAX_BUFFERED_BYTES,
  DEFAULT_MAX_TOTAL_BUFFERED_BYTES,
  DEFAULT_CREDIT_TIMEOUT_MS,
  SYSTEM_RESERVE_BYTES,
  SYSTEM_RESERVE_RATIO,
  CONTROL_RESERVE_BYTES,
  CONNECTION_BUDGETS,
  DEVICE_BUDGETS,
  GLOBAL_BUDGETS,
  ENDPOINT_LANE_BUDGET,
  DEVICE_SESSION_BUDGET,
  GLOBAL_SESSION_BUDGET,
  type Budget,
} from "./transport-limits.js";

/** 外层 route 的流量级别。控制与配对各自保留额度，不占会话窗口。 */
export type Lane = "control" | "pairing" | "normal" | "bulk";

/** 一次转发目的：deviceId 定位设备，normal/bulk 还要 endpointId 做会话级公平与窗口。 */
export type RouteInput = { deviceId: string; lane: Lane; endpointId?: string };

/** 逐跳接纳结果；accepted 只表示已进入窗口与队列，不代表接收方已消费。 */
export type RouteOutcome = "accepted" | "busy" | "closed";

/**
 * 池只依赖 ws 的最小表面：真实 WebSocket 结构兼容，单测用可控假 socket。
 * send 的完成回调只说明数据已交给底层，不能当作接收方 credit。
 */
export type TransportPeer = {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(text: string, callback: (error?: Error) => void): void;
  terminate(): void;
};

export type TransportPoolOptions = {
  /** 单连接实际 WS 待写缓冲上限，默认 8 MiB；配置只应收紧。 */
  maxBufferedBytes?: number;
  /** 全池实际 WS 待写缓冲上限，默认 64 MiB；配置只应收紧。 */
  maxTotalBufferedBytes?: number;
  /** 已投递未归还 credit 的时限，默认 15 秒；<= 0 关闭过期清理（仅供测试）。 */
  creditTimeoutMs?: number;
};

/** 预算同时限制字节与帧数；窗口包含已写出未归还、排队未写出和已写进 WS 缓冲的投递。 */
export type CounterClaim = { readonly key: string; readonly budget: Budget };
export type QueuedFrame = { readonly ticket: Ticket; readonly text: string; readonly bytes: number };
export type Ticket = {
  readonly id: string;
  readonly receiver: PeerState;
  readonly lane: Lane;
  readonly deviceId: string;
  readonly endpointId: string | undefined;
  readonly endpointKey: string;
  readonly ownerId: string | undefined;
  readonly bytes: number;
  readonly claims: readonly CounterClaim[];
  deadline: number | undefined;
  sent: boolean;
  source: PeerState | undefined;
  dropped: boolean;
};

const MAX_FRAMES_PER_FLUSH = 64;
const EXPIRY_COMPACT_THRESHOLD = 64;

function isLane(value: string): value is Lane {
  return value === "control" || value === "pairing" || value === "normal" || value === "bulk";
}

function positiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

/** 入、出连接分别关联票据，任何一端退场时注销；仅慢接收方在 credit 超时后断开。 */
export class TransportPool {
  private readonly peers = new Map<TransportPeer, PeerState>();
  private readonly tickets = new Map<string, Ticket>();
  private readonly counters = new Map<string, { bytes: number; frames: number }>();
  private readonly expiries = new DeadlineHeap();
  /** 有排队帧但暂时写不出去的连接；任一连接腾出缓冲后要唤醒它们，避免全局预算造成滞留。 */
  private readonly blockedPeers = new Set<PeerState>();
  private readonly maxBufferedBytes: number;
  private readonly routeBufferedBytes: number;
  private readonly maxTotalBufferedBytes: number;
  private readonly creditTimeoutMs: number;
  private wsPendingTotal = 0;
  private peerSequence = 0;
  private expiryTimer: NodeJS.Timeout | undefined;
  private scheduledDeadline = Number.POSITIVE_INFINITY;
  private wakingDeferred = false;
  private closed = false;

  constructor(options: TransportPoolOptions = {}) {
    this.maxBufferedBytes = positiveInt(options.maxBufferedBytes, DEFAULT_MAX_BUFFERED_BYTES);
    this.maxTotalBufferedBytes = positiveInt(options.maxTotalBufferedBytes, DEFAULT_MAX_TOTAL_BUFFERED_BYTES);
    this.creditTimeoutMs = options.creditTimeoutMs ?? DEFAULT_CREDIT_TIMEOUT_MS;
    const reserve = Math.min(SYSTEM_RESERVE_BYTES, Math.floor(this.maxBufferedBytes / SYSTEM_RESERVE_RATIO));
    this.routeBufferedBytes = Math.max(1, this.maxBufferedBytes - reserve);
  }

  /** 登记一条连接；onClose 只在池主动断开它时回调（disconnect、credit 超时、发送失败）。 */
  add(peer: TransportPeer, onClose: () => void): void {
    if (this.closed || this.peers.has(peer)) return;
    this.peers.set(peer, new PeerState(this.peerSequence, peer, onClose));
    this.peerSequence += 1;
  }

  /** 非 route 系统帧：不受 lane 窗口限制，但仍受实际 WS 缓冲预算约束。 */
  send(peerSocket: TransportPeer, text: string): boolean {
    if (this.closed) return false;
    const peer = this.peers.get(peerSocket);
    if (peer === undefined || !isOpen(peer)) return false;
    const bytes = Buffer.byteLength(text, "utf8");
    if (!this.canWrite(peer, bytes, true)) return false;
    return this.writeText(peer, text, bytes);
  }

  /**
   * 把一帧投递到接收连接 peer。
   * encode 收到的 deliveryId 必须写进接收方帧；它抛出的错误（如 OuterError）原样上抛，此时不做任何记账。
   */
  route(
    peerSocket: TransportPeer,
    input: RouteInput,
    encode: (deliveryId: string) => string,
    source?: TransportPeer,
    ownerId?: string,
  ): RouteOutcome {
    if (this.closed) return "closed";
    const peer = this.peers.get(peerSocket);
    if (peer === undefined || !isOpen(peer)) return "closed";
    const lane = input.lane;
    if (!isLane(lane)) return "closed";

    const deliveryId = randomUUID();
    const text = encode(deliveryId);
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > CONNECTION_BUDGETS[lane].bytes) return "busy";

    const endpointId = input.endpointId;
    const sessionized = lane === "normal" || lane === "bulk";
    const endpointKey = sessionized ? `${input.deviceId}${KEY_SEPARATOR}${endpointId ?? ""}` : "";
    const claims = this.claimsFor(peer, input.deviceId, lane, endpointKey);
    if (!this.fits(claims, bytes)) return "busy";
    this.reserveCounters(claims, bytes);

    const sourcePeer = source === undefined ? undefined : this.peers.get(source);
    const ticket: Ticket = {
      id: deliveryId,
      receiver: peer,
      lane,
      deviceId: input.deviceId,
      endpointId,
      endpointKey,
      ownerId,
      bytes,
      claims,
      deadline: undefined,
      sent: false,
      source: sourcePeer,
      dropped: false,
    };
    this.tickets.set(deliveryId, ticket);
    peer.inboundTickets.add(deliveryId);
    if (sourcePeer !== undefined) sourcePeer.outboundTickets.add(deliveryId);
    enqueue(peer.queues[lane], endpointKey, { ticket, text, bytes });
    this.flush(peer);
    return "accepted";
  }

  /** 接收方消费或确定丢弃一份副本后归还窗口；只认该连接自己的、尚未归还的票据。 */
  credit(peerSocket: TransportPeer, deliveryId: string): boolean {
    if (this.closed) return false;
    const peer = this.peers.get(peerSocket);
    if (peer === undefined) return false;
    const ticket = this.tickets.get(deliveryId);
    if (ticket === undefined || ticket.receiver !== peer || ticket.dropped || !ticket.sent) return false;
    this.dropTicket(ticket);
    this.flush(peer);
    return true;
  }

  receiverBusy(peerSocket: TransportPeer, input: RouteInput, bytes: number): boolean {
    const peer = this.peers.get(peerSocket);
    if (!peer) return false;
    const endpointKey = `${input.deviceId}${KEY_SEPARATOR}${input.endpointId ?? ''}`;
    const claims = this.claimsFor(peer, input.deviceId, input.lane, endpointKey);
    const local = claims.filter((claim) => claim.key.startsWith(`conn${KEY_SEPARATOR}`) || claim.key.startsWith(`endpoint${KEY_SEPARATOR}`));
    return !this.fits(local, bytes) && this.hasOutstanding(peerSocket, input.deviceId, input.lane, input.endpointId);
  }

  /**
   * 该接收连接上是否还有未归还 credit 的同流票据（含已接受但尚未写出的）。
   * 供 server 在确认是单独一条标签页停止消费、其它标签仍能接纳时主动断开它；
   * 全局或接收瞬时忙不应据此断连，交给 busy 与 credit 超时处理。按该连接窗口线性扫描。
   */
  hasOutstanding(peerSocket: TransportPeer, deviceId: string, lane: Lane, endpointId?: string): boolean {
    const peer = this.peers.get(peerSocket);
    if (peer === undefined) return false;
    for (const id of peer.inboundTickets) {
      const ticket = this.tickets.get(id);
      if (ticket === undefined) continue;
      if (ticket.deviceId !== deviceId || ticket.lane !== lane) continue;
      if (endpointId !== undefined && ticket.endpointId !== endpointId) continue;
      return true;
    }
    return false;
  }

  /** 连接关闭或被接管：清掉它的出入票据、队列与定时资源；不回调 onClose。 */
  remove(peerSocket: TransportPeer): void {
    const peer = this.peers.get(peerSocket);
    if (peer === undefined) return;
    this.teardown(peer, false);
  }

  /** 池主动断开一条连接（如确认该标签页单独停止归还 credit）；它的 onClose 只会回调一次。 */
  disconnect(peerSocket: TransportPeer): void {
    const peer = this.peers.get(peerSocket);
    if (peer === undefined) return;
    this.failPeer(peer);
  }

  /** 撤销某设备对该 Owner 的关联：立即清掉两条方向上还在队列或窗口里的投递。 */
  revoke(deviceId: string, ownerId: string): void {
    if (this.closed) return;
    let affected = false;
    for (const ticket of [...this.tickets.values()]) {
      if (ticket.deviceId !== deviceId || ticket.ownerId !== ownerId) continue;
      this.dropTicket(ticket);
      affected = true;
    }
    if (!affected) return;
    for (const peer of [...this.peers.values()]) {
      this.pruneDroppedFrames(peer);
      this.flush(peer);
    }
  }

  /** 全局清理：释放票据、队列、计数与定时器；不终止 socket，也不回调 onClose（由 server 收尾）。 */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.disarmExpiry();
    this.expiries.clear();
    for (const peer of [...this.peers.values()]) this.teardown(peer, false);
    this.peers.clear();
    this.tickets.clear();
    this.counters.clear();
    this.blockedPeers.clear();
    this.wsPendingTotal = 0;
  }

  /** 已交给 ws.send 尚未回调的字节数（全池），用于背压观测。 */
  get bufferedBytes(): number {
    return this.wsPendingTotal;
  }

  /** 当前存活的 delivery 票据数，用于清理断言。 */
  get ticketCount(): number {
    return this.tickets.size;
  }

  /** 某连接某 lane 仍在窗口内的投递（含排队未写出），诊断用。 */
  lanePending(peerSocket: TransportPeer, lane: Lane): { bytes: number; frames: number } {
    const peer = this.peers.get(peerSocket);
    if (peer === undefined) return { bytes: 0, frames: 0 };
    let bytes = 0;
    let frames = 0;
    for (const id of peer.inboundTickets) {
      const ticket = this.tickets.get(id);
      if (ticket === undefined || ticket.lane !== lane) continue;
      bytes += ticket.bytes;
      frames += 1;
    }
    return { bytes, frames };
  }

  /** 某连接仍待写出且未被归还的帧数，诊断用。 */
  queuedFrames(peerSocket: TransportPeer): number {
    const peer = this.peers.get(peerSocket);
    if (peer === undefined) return 0;
    let count = 0;
    for (const lane of LANES) {
      for (const frames of peer.queues[lane].buckets.values()) {
        for (const frame of frames) if (!frame.ticket.dropped) count += 1;
      }
    }
    return count;
  }

  private claimsFor(peer: PeerState, deviceId: string, lane: Lane, endpointKey: string): CounterClaim[] {
    const conn = { key: `conn${KEY_SEPARATOR}${peer.id}${KEY_SEPARATOR}${lane}`, budget: CONNECTION_BUDGETS[lane] };
    if (lane === "normal" || lane === "bulk") {
      return [
        conn,
        { key: `endpoint${KEY_SEPARATOR}${peer.id}${KEY_SEPARATOR}${endpointKey}${KEY_SEPARATOR}${lane}`, budget: ENDPOINT_LANE_BUDGET },
        { key: `deviceSession${KEY_SEPARATOR}${deviceId}${KEY_SEPARATOR}${lane}`, budget: DEVICE_SESSION_BUDGET },
        { key: `globalSession${KEY_SEPARATOR}${lane}`, budget: GLOBAL_SESSION_BUDGET },
      ];
    }
    return [
      conn,
      { key: `device${KEY_SEPARATOR}${deviceId}${KEY_SEPARATOR}${lane}`, budget: DEVICE_BUDGETS[lane] },
      { key: `global${KEY_SEPARATOR}${lane}`, budget: GLOBAL_BUDGETS[lane] },
    ];
  }

  private fits(claims: readonly CounterClaim[], bytes: number): boolean {
    for (const claim of claims) {
      const state = this.counters.get(claim.key);
      if ((state?.bytes ?? 0) + bytes > claim.budget.bytes) return false;
      if ((state?.frames ?? 0) + 1 > claim.budget.frames) return false;
    }
    return true;
  }

  private reserveCounters(claims: readonly CounterClaim[], bytes: number): void {
    for (const claim of claims) {
      const state = this.counters.get(claim.key) ?? { bytes: 0, frames: 0 };
      state.bytes += bytes;
      state.frames += 1;
      this.counters.set(claim.key, state);
    }
  }

  private releaseCounters(claims: readonly CounterClaim[], bytes: number): void {
    for (const claim of claims) {
      const state = this.counters.get(claim.key);
      if (state === undefined) continue;
      state.bytes = Math.max(0, state.bytes - bytes);
      state.frames = Math.max(0, state.frames - 1);
      if (state.bytes === 0 && state.frames === 0) this.counters.delete(claim.key);
    }
  }

  private dropTicket(ticket: Ticket): void {
    if (ticket.dropped) return;
    ticket.dropped = true;
    this.tickets.delete(ticket.id);
    ticket.receiver.inboundTickets.delete(ticket.id);
    if (ticket.source !== undefined) {
      ticket.source.outboundTickets.delete(ticket.id);
      ticket.source = undefined;
    }
    this.releaseCounters(ticket.claims, ticket.bytes);
    this.pruneExpiryHead();
  }

  /**
   * 发送不足一个调度轮就停时的位置要保留，否则缓冲只剩一帧空间时会被最先的 lane 独占。
   * 返回 undefined 表示当前没有可写帧（空队列或缓冲已满）。
   */
  private selectSendable(peer: PeerState): { lane: Lane; key: string } | undefined {
    for (let lap = 0; lap < 2; lap++) {
      let waitForBuffer = false;
      for (const lane of LANES) {
        if (peer.scheduler.granted[lane] >= LANE_QUOTAS[lane]) continue;
        const queue = peer.queues[lane];
        const key = peekBucket(queue);
        if (key === undefined) continue;
        const frame = queue.buckets.get(key)?.[0];
        if (!frame) continue;
        if (!this.canWrite(peer, frame.bytes, false, lane)) { waitForBuffer = true; continue; }
        peer.scheduler.granted[lane]++;
        return { lane, key };
      }
      // 物理缓冲未释放时不得提前重开调度轮，否则先用完配额的 lane 可永久抢占。
      if (waitForBuffer) return undefined;
      resetLap(peer.scheduler);
    }
  }

  private flush(peer: PeerState): void {
    if (this.closed || !isOpen(peer) || peer.flushing) return;
    peer.flushing = true;
    try {
      for (let sent = 0; sent < MAX_FRAMES_PER_FLUSH; sent += 1) {
        const selection = this.selectSendable(peer);
        if (selection === undefined) return;
        const queue = peer.queues[selection.lane];
        const frame = queue.buckets.get(selection.key)?.[0];
        if (frame === undefined) continue;
        takeFrame(queue, selection.key);
        frame.ticket.sent = true;
        if (this.creditTimeoutMs > 0) {
          frame.ticket.deadline = Date.now() + this.creditTimeoutMs;
          this.expiries.push(frame.ticket);
          this.armExpiry();
        }
        this.writeText(peer, frame.text, frame.bytes);
        if (!isOpen(peer)) return;
      }
    } finally {
      peer.flushing = false;
      this.trackBlocked(peer);
    }
  }

  private trackBlocked(peer: PeerState): void {
    if (this.closed || peer.removed || !this.hasQueued(peer)) this.blockedPeers.delete(peer);
    else this.blockedPeers.add(peer);
  }

  private hasQueued(peer: PeerState): boolean {
    for (const lane of LANES) if (peer.queues[lane].order.length > 0) return true;
    return false;
  }

  /** 任一连接腾出缓冲后唤醒还在排队的连接；全局预算饱和时不让它们无限滞留。 */
  private wakeDeferred(): void {
    if (this.wakingDeferred || this.blockedPeers.size === 0) return;
    this.wakingDeferred = true;
    try {
      for (const peer of [...this.blockedPeers]) {
        this.blockedPeers.delete(peer);
        if (this.closed) return;
        this.flush(peer);
      }
    } finally {
      this.wakingDeferred = false;
    }
  }

  private canWrite(peer: PeerState, bytes: number, system: boolean, lane?: Lane): boolean {
    if (!isOpen(peer)) return false;
    const reserve = lane === 'control' || system ? 0 : Math.min(CONTROL_RESERVE_BYTES, Math.floor(this.routeBufferedBytes / 4));
    const systemReserve = system ? 0 : Math.min(SYSTEM_RESERVE_BYTES, Math.floor(this.maxTotalBufferedBytes / 4));
    const limit = (system ? this.maxBufferedBytes : this.routeBufferedBytes) - reserve;
    if (pendingFor(peer) + bytes > limit) return false;
    return this.wsPendingTotal + bytes <= this.maxTotalBufferedBytes - systemReserve - reserve;
  }

  /** 返回 false 表示同步写出失败（连接已被按断开处理）；异步失败走 onClose 通知。 */
  private writeText(peer: PeerState, text: string, bytes: number): boolean {
    peer.wsPendingBytes += bytes;
    this.wsPendingTotal += bytes;
    let settled = false;
    let failed = false;
    const settle = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      if (error != null) failed = true;
      this.settleWrite(peer, bytes, error ?? undefined);
    };
    try {
      peer.socket.send(text, settle);
    } catch (error) {
      settle(error instanceof Error ? error : new Error("send failed"));
    }
    return !failed;
  }

  private settleWrite(peer: PeerState, bytes: number, error?: Error): void {
    if (!peer.removed) {
      peer.wsPendingBytes = Math.max(0, peer.wsPendingBytes - bytes);
      this.wsPendingTotal = Math.max(0, this.wsPendingTotal - bytes);
    }
    if (error !== undefined) {
      this.failPeer(peer);
      return;
    }
    if (this.closed || peer.removed) return;
    this.flush(peer);
    this.wakeDeferred();
  }

  private failPeer(peer: PeerState): void {
    if (!this.closed && !peer.removed) {
      try {
        peer.socket.terminate();
      } catch {
        // 关闭已失效的套接字不是错误，票据仍要清掉
      }
    }
    this.teardown(peer, true);
  }

  private teardown(peer: PeerState, notify: boolean): void {
    this.peers.delete(peer.socket);
    this.blockedPeers.delete(peer);
    for (const id of [...peer.inboundTickets]) {
      const ticket = this.tickets.get(id);
      if (ticket !== undefined) this.dropTicket(ticket);
    }
    const receivers = new Set<PeerState>();
    for (const id of [...peer.outboundTickets]) {
      const ticket = this.tickets.get(id);
      if (!ticket) continue;
      receivers.add(ticket.receiver);
      this.dropTicket(ticket);
    }
    peer.outboundTickets.clear();
    for (const receiver of receivers) this.pruneDroppedFrames(receiver);
    for (const lane of LANES) clearQueue(peer.queues[lane]);
    if (!peer.removed) {
      peer.removed = true;
      this.wsPendingTotal = Math.max(0, this.wsPendingTotal - peer.wsPendingBytes);
      peer.wsPendingBytes = 0;
    }
    if (notify && !this.closed && !peer.closeNotified) {
      peer.closeNotified = true;
      peer.onClose();
    }
    if (!this.closed) this.wakeDeferred();
  }

  private pruneDroppedFrames(peer: PeerState): void {
    for (const lane of LANES) {
      const queue = peer.queues[lane];
      if (queue.buckets.size === 0) continue;
      let changed = false;
      for (const [key, frames] of [...queue.buckets]) {
        const kept = frames.filter((frame) => !frame.ticket.dropped);
        if (kept.length === frames.length) continue;
        changed = true;
        if (kept.length === 0) queue.buckets.delete(key);
        else queue.buckets.set(key, kept);
      }
      if (!changed) continue;
      const order = queue.order.filter((key) => queue.buckets.has(key));
      queue.order.length = 0;
      queue.order.push(...order);
      if (queue.cursor >= queue.order.length) queue.cursor = 0;
    }
  }

  private armExpiry(): void {
    if (this.closed) return;
    const next = this.expiries.peek();
    if (next?.deadline === undefined) {
      this.disarmExpiry();
      return;
    }
    if (this.expiryTimer !== undefined && this.scheduledDeadline <= next.deadline) return;
    this.disarmExpiry();
    this.scheduledDeadline = next.deadline;
    const timer = setTimeout(() => {
      this.expiryTimer = undefined;
      this.scheduledDeadline = Number.POSITIVE_INFINITY;
      this.expireTickets();
    }, Math.max(0, next.deadline - Date.now()));
    if (typeof timer.unref === "function") timer.unref();
    this.expiryTimer = timer;
  }

  private disarmExpiry(): void {
    if (this.expiryTimer !== undefined) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = undefined;
    }
    this.scheduledDeadline = Number.POSITIVE_INFINITY;
  }

  /** 清理堆顶已失效的票据，并按最早存活票据重新定时；remove/revoke 后不留下空转定时器。 */
  private pruneExpiryHead(): void {
    let top = this.expiries.peek();
    while (top !== undefined && top.dropped) {
      this.expiries.shift();
      top = this.expiries.peek();
    }
    if (top?.deadline === undefined) {
      this.disarmExpiry();
      return;
    }
    if (this.expiryTimer !== undefined && this.scheduledDeadline !== top.deadline) {
      this.disarmExpiry();
      this.armExpiry();
    }
  }

  private expireTickets(): void {
    if (this.closed) return;
    const now = Date.now();
    let next = this.expiries.peek();
    while (next !== undefined) {
      if (next.dropped || next.deadline === undefined) {
        this.expiries.shift();
        next = this.expiries.peek();
        continue;
      }
      if (next.deadline > now) break;
      this.expiries.shift();
      // 接收方在时限内没有归还 credit：不续发该流，只断开这条连接，其它连接不受影响。
      this.dropTicket(next);
      this.failPeer(next.receiver);
      next = this.expiries.peek();
    }
    if (this.expiries.size > this.tickets.size * 4 + EXPIRY_COMPACT_THRESHOLD) {
      this.expiries.rebuild([...this.tickets.values()].filter((ticket) => ticket.deadline !== undefined));
    }
    this.armExpiry();
  }
}
