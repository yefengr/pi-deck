import { createECDH, createHash, randomUUID } from 'node:crypto';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { z } from 'zod';
import { identitySchema, LIMITS } from '@pi-air/protocol/outer';
import { pushSubscriptionDataSchema, type NotificationBinding, type NotificationBindingOperation } from '@pi-air/protocol/control';
import { AirError, type Store } from './store.js';
import { fsyncDirectory, readPrivateFile, writePrivateFileAtomic } from './store-files.js';
import { newVapidKeys, validPushSubscription } from './web-push.js';

const TABLE = 'notification-bindings.json';
const MAX_BYTES = 1024 * 1024;
const subscription = z.strictObject({ id: z.uuid(), data: pushSubscriptionDataSchema });
const row = z.strictObject({
  owner: identitySchema, pairing: z.uuid(), version: z.int().nonnegative(),
  mutation: z.strictObject({ id: z.uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/) }).optional(),
  subscription: subscription.optional(),
});
const table = z.strictObject({
  format: z.literal(1), device: identitySchema, aclRevision: z.int().nonnegative(), keyId: z.uuid(),
  keys: z.strictObject({ publicKey: z.base64url().length(87), privateKey: z.base64url().length(43) }),
  rows: z.array(row).max(LIMITS.maxOwners),
});
type Table = z.infer<typeof table>;
type Binding = z.infer<typeof row>;
export type Destination = Binding & { subscription: z.infer<typeof subscription> };

export function notificationSubject(root: string, managedSite?: string): string | undefined {
  try {
    const raw: unknown = managedSite ?? z.strictObject({ subject: z.string().max(512) }).parse(JSON.parse(
      readPrivateFile(root, 'notifications.json', 2048, 'missing', 'invalid').toString('utf8'),
    )).subject;
    if (typeof raw !== 'string' || !/^https:\/\/[a-z0-9.-]+(?:\/[^\s?#\\]*)?$/i.test(raw)) return;
    const url = new URL(raw);
    if (!url.hostname.includes('.') || isIP(url.hostname) || /(?:^|\.)(?:localhost|local|internal)\.?$/i.test(url.hostname)) return;
    return url.href;
  } catch { return; }
}

function unavailable(): never { throw new AirError('notification_storage'); }

/** 始终在 Store 锁内同步执行。不同步主 ACL 与通知表的写入时，以主 ACL 为准。 */
export class NotificationBindings {
  private current?: Table;
  private disabled = false;
  private loaded = false;
  constructor(private readonly store: Store, private readonly cancel: (owner: string) => void) {}

  private read(): Table | undefined {
    if (this.disabled) return unavailable();
    if (this.loaded) return this.current;
    try {
      const value = table.parse(JSON.parse(readPrivateFile(this.store.root, TABLE, MAX_BYTES, 'missing', 'corrupt').toString('utf8')));
      const owners = new Set(value.rows.map(item => item.owner));
      const subs = value.rows.flatMap(item => item.subscription ? [item.subscription.data] : []);
      const curve = createECDH('prime256v1');
      curve.setPrivateKey(Buffer.from(value.keys.privateKey, 'base64url'));
      if (value.device !== this.store.state.deviceId || curve.getPublicKey().toString('base64url') !== value.keys.publicKey ||
          owners.size !== value.rows.length || new Set(subs.map(sub => sub.endpoint)).size !== subs.length ||
          !subs.every(validPushSubscription)) return unavailable();
      this.current = value;
    } catch (error) {
      if (!(error instanceof AirError && error.code === 'missing')) { this.disabled = true; return unavailable(); }
    }
    this.loaded = true;
    return this.current;
  }

  private save(value: Table): Table {
    try {
      const bytes = Buffer.from(JSON.stringify(table.parse(value)));
      if (bytes.length > MAX_BYTES) return unavailable();
      writePrivateFileAtomic(this.store.root, TABLE, bytes);
      return this.current = value;
    } catch {
      // rename 后也可能失败。不得按旧内存版本继续发出通知。
      this.disabled = true;
      this.current = undefined;
      return unavailable();
    }
  }

  private reconciled(): Table | undefined {
    const state = this.store.state;
    const existing = this.read();
    if (!existing || existing.aclRevision === state.aclRevision) return existing;
    // 跨进程失配无法证明哪些 Owner 经历过撤权；作废全部旧代，保留本机 VAPID 身份。
    return this.save({ ...existing, aclRevision: state.aclRevision, rows: [] });
  }

  /** 已知本次变更的唯一 Owner 时，其余终端不需要重新登记。撤权本身不依赖通知表。 */
  aclChanged(owner: string, previous: number): void {
    this.cancel(owner);
    try {
      const current = this.read();
      if (!current) return;
      const revision = this.store.state.aclRevision;
      const continuous = previous === current.aclRevision && revision === previous + 1;
      this.save({ ...current, aclRevision: revision, rows: continuous ? current.rows.filter(r => r.owner !== owner) : [] });
    } catch { /* 重启时以 ACL 版本隔离旧表。 */ }
  }

  beforeRepair(owner: string): void {
    this.cancel(owner);
    // 持久表不可读时不能假定没有旧绑定；主状态和原授权不变，允许修复存储后重试。
    if (this.disabled) { this.loaded = false; this.disabled = false; this.current = undefined; }
    const value = this.reconciled();
    const old = value?.rows.find(r => r.owner === owner);
    if (!value || !old) return;
    try { this.save({ ...value, rows: value.rows.filter(r => r !== old) }); }
    catch {
      if (!old.subscription) return;
      // 只有私有原件能被可靠移出读取路径、目录已同步时，才把隔离视为作废成功。
      const root = this.store.root;
      try {
        readPrivateFile(root, TABLE, MAX_BYTES, 'missing', 'corrupt');
        renameSync(join(root, TABLE), join(root, `${TABLE}.${randomUUID()}.isolated`));
        fsyncDirectory(root);
        for (const r of value.rows) this.cancel(r.owner);
        this.disabled = false;
        this.loaded = false;
      } catch { return unavailable(); }
    }
  }

  execute(owner: string, op: NotificationBindingOperation, configured: boolean): NotificationBinding {
    const state = this.store.state;
    if (!state.owners.some(o => o.publicKey === owner)) throw new AirError('unauthorized');
    let current = this.reconciled();
    let item = current?.rows.find(r => r.owner === owner);
    if (!current || !item) {
      if (op.kind !== 'get') throw new AirError('stale');
      item = { owner, version: 0, pairing: randomUUID() };
      current = this.save(current ? { ...current, rows: [...current.rows, item] } : {
        format: 1, device: state.deviceId, aclRevision: state.aclRevision, keyId: randomUUID(), keys: newVapidKeys(), rows: [item],
      });
    }
    if (op.kind !== 'get') item = this.mutate(current, item, op, configured);
    return { pairing_id: item.pairing, version: item.version, key_id: current.keyId, public_key: current.keys.publicKey,
      configured, ...(item.subscription && { binding_id: item.subscription.id }) };
  }

  private mutate(current: Table, item: Binding, op: Exclude<NotificationBindingOperation, {kind: 'get'}>, configured: boolean): Binding {
    if (op.pairing_id !== item.pairing) throw new AirError('stale');
    const digest = createHash('sha256').update(JSON.stringify(op)).digest('hex');
    if (item.mutation?.id === op.mutation_id) {
      if (item.mutation.digest !== digest) throw new AirError('request_conflict');
      return item;
    }
    if (op.expected_version !== item.version) throw new AirError('stale');
    const next: Binding = { owner: item.owner, pairing: item.pairing, version: item.version + 1, mutation: { id: op.mutation_id, digest } };
    if (op.kind === 'put') {
      if (!configured) throw new AirError('notification_unconfigured');
      if (op.key_id !== current.keyId) throw new AirError('stale');
      if (!validPushSubscription(op.subscription) || current.rows.some(r => r.owner !== item.owner &&
        r.subscription?.data.endpoint === op.subscription.endpoint)) throw new AirError('request_conflict');
      next.subscription = { id: op.binding_id, data: op.subscription };
    }
    this.cancel(item.owner);
    this.save({ ...current, rows: current.rows.map(r => r === item ? next : r) });
    return next;
  }

  destinations(): Destination[] {
    try {
      const current = this.reconciled();
      const acl = new Set(this.store.state.owners.map(o => o.publicKey));
      return current?.rows.filter((r): r is Destination => !!r.subscription && acl.has(r.owner)) ?? [];
    } catch { return []; }
  }

  keysFor(target: Destination) {
    const state = this.store.state;
    if (!this.disabled && this.current?.aclRevision === state.aclRevision && this.current.rows.includes(target) &&
        state.owners.some(o => o.publicKey === target.owner)) return this.current.keys;
  }

  expire(target: Destination): void {
    if (!this.keysFor(target)) return;
    this.execute(target.owner, { kind: 'delete', expected_version: target.version, pairing_id: target.pairing, mutation_id: randomUUID() }, false);
  }
}
