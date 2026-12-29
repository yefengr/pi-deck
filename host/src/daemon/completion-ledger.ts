import { z } from 'zod';
import { identitySchema } from '@pi-air/protocol/outer';
import { completionRecordSchema, MAX_CONTROL_PAGE_ITEMS, type CompletionPage, type CompletionRecord, type ControlRequest } from '@pi-air/protocol/control';
import type { CompletionBatch } from './supervisor-ipc.js';
import { AirError, type Slot, type Store } from './store.js';
import { readPrivateFile, writePrivateFileAtomic } from './store-files.js';

const FILE = 'completions.json';
const MAX_BYTES = 8 * 1024 * 1024;
const ledgerSchema = z.strictObject({ format: z.literal(1), device: identitySchema,
  revision: z.int().nonnegative(), items: z.array(completionRecordSchema).max(16384) });
export type Completion = NonNullable<CompletionBatch['candidate']> | {kind:'fault';resultId:string;reason:'blocked'};
export type CompletionTarget = Pick<Slot, 'project_id' | 'slot_id' | 'session_id'>;

/** 完成表只存每个槽位的最新结果。写盘和内存提交间没有 await，不恢复历史推送。 */
export class CompletionLedger {
  private readonly items = new Map<string, CompletionRecord>();
  private serial = 0;
  private disabled = false;
  constructor(private readonly store: Store, private readonly changed: (revision: number, slots: string[]) => void) {
    try {
      const saved = ledgerSchema.parse(JSON.parse(readPrivateFile(store.root, FILE, MAX_BYTES, 'missing', 'corrupt').toString('utf8')));
      if (saved.device !== store.state.deviceId) throw new AirError('notification_storage');
      this.serial = saved.revision;
      for (const item of saved.items) {
        if (this.items.has(item.slot_id) || item.revision > this.serial) throw new AirError('notification_storage');
        this.items.set(item.slot_id, item);
      }
      this.prune();
    } catch (error) {
      if (!(error instanceof AirError && error.code === 'missing')) this.disabled = true;
    }
  }

  get revision(): number { return this.serial; }

  private available(): void {
    if (this.disabled) throw new AirError('notification_storage');
  }

  private commit(removed: string[], next?: CompletionRecord): void {
    this.available();
    const revision = this.serial + 1;
    const drop = new Set(removed);
    const items = [...this.items.values()].filter(item => !drop.has(item.slot_id));
    if (next) items.push(next);
    try {
      const bytes = Buffer.from(JSON.stringify(ledgerSchema.parse({format:1,device:this.store.state.deviceId,revision,items})));
      if (bytes.length > MAX_BYTES) throw new AirError('capacity');
      writePrivateFileAtomic(this.store.root, FILE, bytes);
    } catch {
      this.disabled = true;
      throw new AirError('notification_storage');
    }
    for (const key of removed) this.items.delete(key);
    if (next) this.items.set(next.slot_id, next);
    this.serial = revision;
    this.changed(revision, removed);
  }

  prune(): void {
    if (this.disabled || !this.items.size) return;
    const { projects, slots } = this.store.state;
    const allowed = new Set(projects.map(p => p.project_id));
    const bySlot = new Map(slots.map(s => [s.slot_id,s]));
    const removed = [...this.items.values()].filter(item => {
      const slot = bySlot.get(item.slot_id);
      return !allowed.has(item.project_id) || slot?.project_id !== item.project_id || slot.session_id !== item.session_id;
    });
    if (removed.length) this.commit(removed.map(x => x.slot_id));
  }

  invalidate(target: CompletionTarget, retained: readonly string[] = []): void {
    const item = this.items.get(target.slot_id);
    if (item?.session_id !== target.session_id || item.project_id !== target.project_id) return;
    if (item.kind === 'run' && retained.includes(item.result_id)) return;
    this.commit([target.slot_id]);
  }

  complete(target: CompletionTarget, result: Completion): CompletionRecord | undefined {
    this.available();
    const { project_id, slot_id, session_id } = target;
    const previous = this.items.get(slot_id);
    if (previous?.session_id === session_id && previous.result_id === result.resultId) return;
    if (result.kind === 'run' && result.status === 'interrupted' && result.empty) return;
    const record: CompletionRecord = { project_id, slot_id, session_id, revision: this.serial + 1,
      unread: true, result_id: result.resultId, completed_at: Date.now(),
      ...(result.kind === 'fault' ? {kind:'fault',reason:result.reason} as const : {
        kind:'run',group_id:result.groupId,status:result.status,empty:result.empty,
      } as const) };
    this.commit([slot_id], record);
    return record;
  }

  isUnread(item: CompletionRecord): boolean {
    return !this.disabled && item.unread && this.items.get(item.slot_id) === item;
  }

  page(request: Extract<ControlRequest,{type:'completion_list'|'completion_read'}>, unavailable: ReadonlySet<string>): CompletionPage {
    this.available();
    this.prune();
    const visible = (r: CompletionRecord) => !unavailable.has(r.project_id);
    if (request.type === 'completion_read') {
      let current = this.items.get(request.slot_id);
      if (!current || !visible(current) || current.session_id !== request.session_id) return {revision:this.serial,items:[]};
      if (current.unread && current.result_id === request.result_id && current.revision === request.revision) {
        current = { ...current, unread: false, revision: this.serial + 1 };
        this.commit([request.slot_id], current);
      }
      return { revision: this.serial, items: [current] };
    }
    const ids = request.slot_ids && new Set(request.slot_ids);
    const cursor = request.cursor;
    const matches = [...this.items.values()].filter(r => visible(r) && (!ids || ids.has(r.slot_id)) && (!cursor || r.slot_id > cursor))
      .sort((a,b) => a.slot_id < b.slot_id ? -1 : a.slot_id === b.slot_id ? 0 : 1);
    const items = matches.slice(0, MAX_CONTROL_PAGE_ITEMS);
    return {revision:this.serial,items,...(matches.length > items.length && {next_cursor:items.at(-1)!.slot_id})};
  }
}
