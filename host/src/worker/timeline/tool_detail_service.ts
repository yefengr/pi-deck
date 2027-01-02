import { PROTOCOL_VERSION as WIRE_SESSION_VERSION } from '@pi-air/protocol/session';
import { createHash } from "node:crypto";
import { MAX_FRAGMENT_BYTES, TOOL_DETAIL_LEASE_MS, type ClientFrame, type ServerFrame } from "@pi-air/protocol/session";
import type { TimelineRuntime } from "./runtime.js";
import type { DetailResult } from "./tool_detail_source.js";
import { toolDetailStore } from "./tool_detail_store.js";

type Open = Extract<ClientFrame, { type: "tool_details_open" }>;
type ErrorCode = Extract<ServerFrame, { type: "tool_details_error" }>["code"];
type Output = Extract<ServerFrame, { type: "tool_details_chunk" | "tool_details_error" }>;
type Emit = (frame: Output) => Promise<boolean>;
type DetailSource = Pick<TimelineRuntime, "detailKey" | "details"> | {
  chunkBytes: number;
  watch: (changed: () => void) => () => void;
  details: () => Promise<DetailResult | undefined>;
};
type Subscription = { request: Open; revision: number; unwatch: () => void; timer: ReturnType<typeof setTimeout> | null;
  active: boolean; dirty: boolean };
type Snapshot = { frames: Iterable<Output>; terminal: boolean };

/** 详情独立于正式发布/发送门禁；每次更新都是完整替换快照，并逐帧等待接收方确认。 */
export class ToolDetailService {
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly chunkBytes: number;
  constructor(private readonly runtime: DetailSource,
    private readonly valid: (frame: Open) => boolean,
    private readonly send: Emit) {
    this.chunkBytes = "chunkBytes" in runtime ? runtime.chunkBytes : MAX_FRAGMENT_BYTES;
    if (!Number.isInteger(this.chunkBytes) || this.chunkBytes < 1 || this.chunkBytes > MAX_FRAGMENT_BYTES) throw new Error('invalid chunk size');
  }

  async open(request: Open, emit: Emit): Promise<Output | undefined> {
    this.closeChannel(request.channel_id);
    const subscription: Subscription = { request, revision: 0, unwatch: () => {}, timer: null, active: true, dirty: false };
    if (!toolDetailStore.acquire(subscription)) return this.error(subscription, "busy", true, true);
    this.subscriptions.set(request.channel_id, subscription);
    try {
      const changed = () => this.changed(subscription);
      subscription.unwatch = "watch" in this.runtime ? this.runtime.watch(changed)
        : toolDetailStore.watch(this.runtime.detailKey(request.tool_ref), changed);
      const snapshot = await this.snapshot(subscription);
      const outcome = await this.emitFrames(subscription, snapshot.frames, emit);
      if (outcome === "stale") return;
      if (outcome === "refused") {
        if ("watch" in this.runtime) { await this.refuse(subscription); return; }
        this.closeSubscription(subscription);
        return this.error(subscription, "busy", true, true);
      }
      if (snapshot.terminal) { this.closeSubscription(subscription); return; }
    } catch (error) {
      // 快照生成或输出意外失败时只清理自身，不向后续替代通道发送任何帧。
      this.closeSubscription(subscription);
      throw error;
    } finally {
      subscription.active = false;
    }
    // 初始快照占用请求槽，ping 要到输出完成才能续租；此时再启动实时订阅的租约。
    this.renew(request.channel_id);
    // 等待初始 ACK 期间的变更只保留一次最新替换，不逐块排队快照。
    if (subscription.dirty) this.schedule(subscription);
    return;
  }

  private changed(subscription: Subscription): void {
    if (!this.isCurrent(subscription)) return;
    subscription.dirty = true;
    this.schedule(subscription);
  }

  /** 通知本身保持同步且不阻塞 SDK 事件；同一订阅同时最多推送一份快照。 */
  private schedule(subscription: Subscription): void {
    if (subscription.active || !this.isCurrent(subscription)) return;
    subscription.active = true;
    void this.flush(subscription).catch(() => this.closeSubscription(subscription));
  }

  private async flush(subscription: Subscription): Promise<void> {
    try {
      while (subscription.dirty && this.isCurrent(subscription)) {
        subscription.dirty = false;
        const snapshot = await this.snapshot(subscription);
        const outcome = await this.emitFrames(subscription, snapshot.frames, this.send);
        if (outcome === "stale") return;
        if (outcome === "refused") { await this.refuse(subscription); return; }
        if (snapshot.terminal) { this.closeSubscription(subscription); return; }
      }
    } finally {
      subscription.active = false;
      // 收尾与通知竞争时补发一次最新快照；已关闭或替换的订阅由 isCurrent 拦下。
      if (subscription.dirty) this.schedule(subscription);
    }
  }

  private async emitFrames(subscription: Subscription, frames: Iterable<Output>, emit: Emit): Promise<"ok" | "refused" | "stale"> {
    for (const frame of frames) {
      if (!this.isCurrent(subscription)) return "stale";
      let accepted = false;
      try { accepted = await emit(frame); } catch { accepted = false; }
      // ACK 返回时订阅可能已关闭、撤销或被同通道替代；此时既不续发也不得发送终态。
      if (!this.isCurrent(subscription)) return "stale";
      if (!accepted) return "refused";
    }
    return "ok";
  }

  /** 推送被拒后本通道已不可继续；终态尽力经同一通道发出，不关闭无关通道。 */
  private async refuse(subscription: Subscription): Promise<void> {
    try { await this.send(this.error(subscription, "busy", true, true)); } catch { /* 接收方已断开 */ }
    this.closeSubscription(subscription);
  }

  private isCurrent(subscription: Subscription): boolean {
    return this.subscriptions.get(subscription.request.channel_id) === subscription;
  }

  private async snapshot(subscription: Subscription): Promise<Snapshot> {
    const request = subscription.request;
    if (!this.valid(request)) return { frames: [this.error(subscription, "cancelled", true, false)], terminal: true };
    const result = await this.runtime.details(request.tool_ref, request.group_id);
    // 按需查询结果没有变化时既不占用输出额度，也不推进客户端的替换版本。
    if (!result) return { frames: [], terminal: false };
    subscription.revision += 1;
    if (!("content" in result)) {
      return { frames: [this.error(subscription, result.code, result.terminal, !result.terminal)], terminal: result.terminal };
    }
    const bytes = Buffer.from(JSON.stringify(result.content), "utf8");
    const digest = createHash("sha256").update(bytes).digest("hex");
    return { frames: this.fragments(subscription, bytes, digest), terminal: result.content.source === "session" };
  }

  /** 仅保留整份 JSON 与当前分片编码，避免提前复制全部 base64 分片。 */
  private *fragments(subscription: Subscription, bytes: Buffer, digest: string): Generator<Output> {
    for (let offset = 0, index = 0; offset < bytes.length; offset += this.chunkBytes, index += 1) {
      const chunk = bytes.subarray(offset, offset + this.chunkBytes);
      const final = offset + chunk.length >= bytes.length;
      yield { ...this.base(subscription), type: "tool_details_chunk", index, data_base64: chunk.toString("base64"),
        ...(final ? { final: true, total_bytes: bytes.length, sha256: digest } : { final: false }) };
    }
  }

  close(channelId: string, id: string): void {
    if (this.subscriptions.get(channelId)?.request.id === id) this.closeChannel(channelId);
  }
  closeChannel(channelId: string): void {
    const subscription = this.subscriptions.get(channelId);
    if (subscription) this.closeSubscription(subscription);
  }
  private closeSubscription(subscription: Subscription): void {
    if (!this.isCurrent(subscription)) return;
    this.subscriptions.delete(subscription.request.channel_id);
    subscription.dirty = false;
    if (subscription.timer) clearTimeout(subscription.timer);
    subscription.timer = null;
    subscription.unwatch();
    toolDetailStore.release(subscription);
  }
  dispose(): void { for (const channelId of [...this.subscriptions.keys()]) this.closeChannel(channelId); }
  renew(channelId: string): void {
    const subscription = this.subscriptions.get(channelId);
    if (!subscription) return;
    if (subscription.timer) clearTimeout(subscription.timer);
    subscription.timer = setTimeout(() => this.closeChannel(channelId), TOOL_DETAIL_LEASE_MS);
    subscription.timer.unref?.();
  }

  private base(subscription: Subscription) {
    const frame = subscription.request;
    return { protocol_version: WIRE_SESSION_VERSION, target_channel_id: frame.channel_id, in_reply_to: frame.id,
      session_id: frame.session_id, leaf_id: frame.leaf_id, group_id: frame.group_id, tool_ref: frame.tool_ref,
      revision: Math.max(1, subscription.revision) };
  }
  private error(subscription: Subscription, code: ErrorCode, terminal: boolean, retryable: boolean): Output {
    return { ...this.base(subscription), type: "tool_details_error", code, terminal, retryable };
  }
}
