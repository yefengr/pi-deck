import type { ServerFrame } from "../pi-deck/protocol-v2/frames";
import { MAX_QUEUED_BYTES, MAX_QUEUED_MESSAGES } from "../pi-deck/protocol-v2/schema";
import type { TimelineScope } from "./timeline-runtime";

export type QueueSnapshot = Extract<ServerFrame, { type: "queued_message_state" }>;
export type QueueItem = QueueSnapshot["items"][number];
export const QUEUE_SNAPSHOT_TIMEOUT_MS = 30_000;

type Stage = {
  leafId: string | null;
  next: number;
  bytes: number;
  items: Map<string, QueueItem>;
  requests: Set<string>;
  partial?: QueueItem;
};

type SnapshotResult = { kind: "complete"; items: QueueItem[] } | { kind: "ignored" | "pending" | "invalid" | "overflow" };

function sameEntry(a: QueueItem, b: QueueItem): boolean {
  return a.id === b.id && a.sender_ref === b.sender_ref && a.client_request_id === b.client_request_id
    && a.created_at === b.created_at && a.attachment_count === b.attachment_count
    && a.editable === b.editable && a.insertable === b.insertable;
}

/** 序号属于运行代和会话，不属于连接。重握手只丢弃半包，不能让旧发布重新取得操作资格。 */
export class QueueSnapshots {
  private readonly watermarks = new Map<string, number>();
  private key?: string;
  private stage?: Stage;
  private latest = 0;
  needsResync = false;

  get assembling(): number | undefined { return this.stage ? this.latest : undefined; }
  get subscribed(): boolean { return this.key !== undefined; }

  attach(scope: TimelineScope): void {
    this.key = JSON.stringify([scope.deviceId, scope.endpointId, scope.runtimeInstanceId, scope.sessionId]);
    this.latest = this.watermarks.get(this.key) ?? 0;
  }

  disconnect(clear = false): void {
    this.key = undefined;
    this.stage = undefined;
    this.needsResync = false;
    if (clear) this.watermarks.clear();
  }

  expire(id: number): void {
    if (id === this.assembling) this.reject("invalid");
  }

  private reject(kind: "invalid" | "overflow"): SnapshotResult {
    this.stage = undefined;
    this.needsResync = true;
    return { kind };
  }

  accept(frame: QueueSnapshot): SnapshotResult {
    const id = Number(frame.snapshot_id);
    if (!this.key || id < this.latest || (id === this.latest && !this.stage)) return { kind: "ignored" };
    if (id > this.latest) {
      this.latest = id;
      this.watermarks.set(this.key, id);
      this.stage = { leafId: frame.leaf_id, next: 0, bytes: 0, items: new Map(), requests: new Set() };
    }
    const stage = this.stage;
    if (stage && frame.chunk_index < stage.next) return { kind: "ignored" };
    if (!stage || frame.leaf_id !== stage.leafId || frame.chunk_index !== stage.next) return this.reject("invalid");
    stage.next++;
    if (stage.partial && frame.items.length !== 1) return this.reject("invalid");
    for (const item of frame.items) {
      if (stage.items.has(item.id) || (item.more && frame.items.length !== 1)) return this.reject("invalid");
      if (stage.partial && !sameEntry(stage.partial, item)) return this.reject("invalid");
      if (stage.items.size >= MAX_QUEUED_MESSAGES) return this.reject("overflow");
      stage.bytes += new TextEncoder().encode(item.text).byteLength;
      if (stage.bytes > MAX_QUEUED_BYTES) return this.reject("overflow");
      const combined = stage.partial ? { ...item, text: stage.partial.text + item.text } : item;
      if (item.more) {
        stage.partial = combined;
        continue;
      }
      if (item.client_request_id) {
        if (stage.requests.has(item.client_request_id)) return this.reject("invalid");
        stage.requests.add(item.client_request_id);
      }
      stage.partial = undefined;
      stage.items.set(item.id, combined);
    }
    if (!frame.final) return { kind: "pending" };
    if (stage.partial) return this.reject("invalid");
    this.stage = undefined;
    this.needsResync = false;
    return { kind: "complete", items: [...stage.items.values()] };
  }
}
