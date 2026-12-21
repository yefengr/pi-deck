import { addAbortListener } from 'node:events';
import {
  CONTROL_VERSION, QUOTA_SUBSCRIPTION_LEASE_MS, controlEventFitsRelayFrame,
  type ControlEvent, type ProviderOperation, type ProviderQuotaEvent, type ProviderResult,
} from '@pi-deck/protocol/control';
import { DeckError } from './store.js';
import type { ProviderQuotas, QuotaChange } from './provider-quota.js';
import { MAX_QUOTA_ROWS } from './provider-quota-targets.js';

const MAX_SUBSCRIPTIONS = 256;
const MAX_QUEUED_ITEMS = 3 * MAX_QUOTA_ROWS;
type Operation = Extract<ProviderOperation, { kind: 'quotas' }>;
export type QuotaPush = (event: ControlEvent) => Promise<boolean>;
type Subscription = {
  key: string;
  owner: string;
  channel: string;
  project: string;
  group: string;
  id: string;
  generation: AbortSignal;
  push: QuotaPush;
  check: () => void;
  detach: Disposable;
  timer?: ReturnType<typeof setTimeout>;
  expires: number;
  sequence: number;
  reset: boolean;
  sending: boolean;
  members: Set<string>;
  items: { id: string; refreshing?: boolean }[];
};

export class ProviderQuotaSubscriptions {
  private readonly entries = new Map<string, Subscription>();

  constructor(private readonly quotas: ProviderQuotas, private readonly leaseMs = QUOTA_SUBSCRIPTION_LEASE_MS) {}

  async run(owner: string, channel: string, project: string, op: Operation,
    generation?: AbortSignal, check?: () => void, push?: QuotaPush): Promise<ProviderResult> {
    if (!generation || !check || !push) throw new DeckError('runtime_error');
    generation.throwIfAborted();
    check();
    const key = `${owner}\u0000${channel}`;
    const reply = { quotaSubscriptionId: op.subscriptionId };
    if (op.action === 'subscribe') {
      await this.quotas.sync();
      generation.throwIfAborted();
      check();
      const members = this.requireMembers(op.groupId);
      const previous = this.entries.get(key);
      if (previous?.id === op.subscriptionId && this.active(previous)) {
        if (previous.project !== project || previous.group !== op.groupId || previous.generation !== generation) {
          throw new DeckError('stale');
        }
        previous.check();
        this.renew(previous);
        return reply;
      }
      if (previous) this.stop(previous);
      else if (this.entries.size >= MAX_SUBSCRIPTIONS) throw new DeckError('capacity');
      const detach = addAbortListener(generation, () => this.stop(subscription));
      const subscription: Subscription = {
        key, owner, channel, project, group: op.groupId, id: op.subscriptionId, generation, check, push, detach,
        expires: 0, sequence: 0, reset: false, sending: false, members: new Set(), items: [],
      };
      this.entries.set(key, subscription);
      this.renew(subscription);
      this.reset(subscription, members);
      return reply;
    }
    const current = this.entries.get(key);
    const matches = current?.id === op.subscriptionId && current.project === project &&
      current.group === op.groupId && current.generation === generation && current.expires > Date.now();
    if (!matches) {
      if (op.action === 'unsubscribe') return reply;
      throw new DeckError('stale');
    }
    if (op.action === 'renew') {
      current.check();
      this.renew(current);
    }
    if (op.action === 'unsubscribe') this.stop(current);
    if (op.action === 'refresh') {
      await this.quotas.sync();
      if (!this.active(current)) throw new DeckError('stale');
      current.check();
      this.quotas.refresh(this.requireMembers(op.groupId));
    }
    return reply;
  }

  changed(change: QuotaChange): void {
    for (const entry of this.entries.values()) {
      if (change.kind === 'reset') {
        if (!change.ids || [...entry.members].some((id) => change.ids?.has(id))) this.reset(entry, this.quotas.members(entry.group));
      } else if (entry.members.has(change.id)) {
        if (entry.items.length >= MAX_QUEUED_ITEMS) { this.finish(entry); continue; }
        entry.items.push(change);
        this.schedule(entry);
      }
    }
  }

  revoke(owner: string): void {
    for (const entry of this.entries.values()) if (entry.owner === owner) this.stop(entry);
  }

  invalidateProject(project: string): void {
    for (const entry of this.entries.values()) if (entry.project === project) this.stop(entry);
  }

  close(): void {
    for (const entry of this.entries.values()) this.stop(entry);
  }

  private requireMembers(group: string): readonly string[] {
    const members = this.quotas.members(group);
    if (!members) throw new DeckError('not_found');
    if (members.length > MAX_QUOTA_ROWS) throw new DeckError('capacity');
    return members;
  }

  private renew(entry: Subscription): void {
    clearTimeout(entry.timer);
    entry.expires = Date.now() + this.leaseMs;
    entry.timer = setTimeout(() => this.finish(entry), this.leaseMs).unref();
  }

  private reset(entry: Subscription, members?: readonly string[]): void {
    entry.members = new Set(members && members.length <= MAX_QUOTA_ROWS ? members : []);
    entry.reset = true;
    entry.items = [...entry.members].map((id) => ({ id }));
    this.schedule(entry);
  }

  private schedule(entry: Subscription): void {
    if (entry.sending) return;
    entry.sending = true;
    void Promise.resolve().then(() => this.drain(entry)).catch(() => this.stop(entry));
  }

  private active(entry: Subscription): boolean {
    return this.entries.get(entry.key) === entry && !entry.generation.aborted && Date.now() < entry.expires;
  }

  private async drain(entry: Subscription): Promise<void> {
    while (this.active(entry) && (entry.reset || entry.items.length)) {
      await this.quotas.sync();
      if (!this.active(entry)) break;
      entry.check();
      const ids = this.quotas.members(entry.group);
      if (!ids || ids.length > MAX_QUOTA_ROWS) return this.finish(entry);
      if (entry.reset) {
        entry.reset = false;
        if (!await this.send(entry, { kind: 'reset', ids: [...ids] })) return this.stop(entry);
        continue;
      }
      const item = entry.items.shift()!;
      if (!entry.members.has(item.id)) continue;
      const current = this.quotas.item(item.id);
      if (current && !await this.send(entry, { kind: 'item', ...current, refreshing: item.refreshing ?? current.refreshing })) {
        return this.stop(entry);
      }
    }
    entry.sending = false;
  }

  private finish(entry: Subscription): void {
    if (this.entries.get(entry.key) !== entry) return;
    this.stop(entry);
    try {
      entry.check();
      void this.send(entry, { kind: 'closed' }).catch(() => {});
    } catch { /* 授权不存在时不能再输出，包括关闭通知。 */ }
  }

  private stop(entry: Subscription): void {
    if (this.entries.get(entry.key) !== entry) return;
    this.entries.delete(entry.key);
    clearTimeout(entry.timer);
    entry.detach[Symbol.dispose]();
    entry.items = [];
  }

  private send(entry: Subscription, update: ProviderQuotaEvent['update']): Promise<boolean> {
    const event: ProviderQuotaEvent = {
      type: 'provider_quota', control_version: CONTROL_VERSION, target_channel_id: entry.channel,
      subscription_id: entry.id, project_id: entry.project, group_id: entry.group,
      sequence: ++entry.sequence, update,
    };
    return controlEventFitsRelayFrame(event) ? entry.push(event) : Promise.resolve(false);
  }
}
