import { QUOTA_SUBSCRIPTION_RENEW_MS } from "@pi-deck/protocol/control";
import type { ProviderOperation, ProviderQuotaEvent } from "@pi-deck/protocol/control";

type QuotaOperation = Extract<ProviderOperation, { kind: "quotas" }>;
type Update = ProviderQuotaEvent["update"];
type Lease = {
  id: string;
  controller: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  sequence: number;
  members?: Set<string>;
  ready?: Promise<void>;
};

export type ProviderQuotaHandle = { refresh(): Promise<void>; close(): void };

/** 只有传输中断会保留句柄，等待 ControlClient 重新连接。 */
export class QuotaTransportDisconnected extends Error {
  constructor() { super("quota transport disconnected"); }
}

/** 同一个可见期可跨 Relay 重连，但每次连接都建立全新的只读订阅。 */
export class ProviderQuotaSubscription {
  private connected = false;
  private lease?: Lease;

  constructor(
    private readonly projectId: string,
    private readonly groupId: string,
    private readonly send: (operation: QuotaOperation, signal?: AbortSignal) => Promise<void>,
    private readonly onUpdate: (update: Update) => void,
    private readonly onError: (error: unknown) => void,
  ) {}

  connect(): void {
    if (this.connected) return;
    this.connected = true;
    const lease: Lease = { id: crypto.randomUUID(), controller: new AbortController(), sequence: 0 };
    this.lease = lease;
    lease.ready = this.accept(lease, "subscribe");
  }

  disconnect(closed = false): void {
    if (!this.connected && !closed) return;
    this.connected = false;
    this.invalidate(closed ? new Error("control client closed") : new QuotaTransportDisconnected());
  }

  close(): void {
    this.connected = false;
    this.release();
  }

  invalidate(error: unknown): void {
    this.stop();
    this.onError(error);
  }

  async refresh(): Promise<void> {
    const lease = this.lease;
    await lease?.ready;
    if (!lease?.members?.size || this.lease !== lease) throw new Error("quota subscription not ready");
    await this.send(this.operation(lease, "refresh"), lease.controller.signal);
  }

  receive({ subscription_id, project_id, group_id, sequence, update }: ProviderQuotaEvent): void {
    const lease = this.lease;
    if (!lease || lease.id !== subscription_id || project_id !== this.projectId || group_id !== this.groupId || sequence <= lease.sequence) return;
    if (update.kind === "item" && !lease.members?.has(update.entry.id)) return;
    lease.sequence = sequence;
    if (update.kind === "reset") lease.members = new Set(update.ids);
    if (update.kind === "closed") this.stop();
    this.onUpdate(update);
  }

  private operation(lease: Lease, action: QuotaOperation["action"]): QuotaOperation {
    return { kind: "quotas", action, groupId: this.groupId, subscriptionId: lease.id };
  }

  private async accept(lease: Lease, action: "subscribe" | "renew"): Promise<void> {
    try {
      await this.send(this.operation(lease, action), lease.controller.signal);
    } catch (error) {
      if (this.lease === lease) {
        this.release();
        this.onError(error);
      }
      return;
    }
    if (this.lease !== lease) return;
    lease.timer = setTimeout(() => { void this.accept(lease, "renew"); }, QUOTA_SUBSCRIPTION_RENEW_MS);
  }

  private release(): void {
    const lease = this.stop();
    if (lease) void this.send(this.operation(lease, "unsubscribe")).catch(() => { /* 服务端租期兜底回收。 */ });
  }

  private stop(): Lease | undefined {
    const lease = this.lease;
    if (!lease) return;
    this.lease = undefined;
    clearTimeout(lease.timer);
    lease.controller.abort();
    return lease;
  }
}
