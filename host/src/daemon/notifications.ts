import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { notificationPayloadSchema, type CompletionRecord, type ControlRequest, type PageActivityResult } from '@pi-air/protocol/control';
import { isNotification, notificationText } from '../notification-text.js';
import { CompletionLedger, type Completion, type CompletionTarget } from './completion-ledger.js';
import { NotificationBindings, notificationSubject, type Destination } from './notification-bindings.js';
import { AirError, type Store } from './store.js';
import { sendWebPush } from './web-push.js';

const ACTIVE_MS = 300_000;
const LEASE_MS = 45_000;
const MAX_CHANNELS = 128;
const MAX_JOBS = 512;
const MAX_CONCURRENT = 8;
const TTL_MS = 300_000;
const MAX_ATTEMPTS = 3;
const MAX_PER_MINUTE = 30;
type Activity = Extract<ControlRequest,{type:'page_activity'}>;
type Lease = { sequence:number; expires:number; wallExpires:number };
type Device = { id:string; channels:Map<string,Lease> };
type Job = { target:Destination; record:CompletionRecord; payload:string; cancel:AbortController; attempts:number; timer?:NodeJS.Timeout };

/** 页面的配对代仅在本次控制连接有效，不依赖通知存储和系统权限。 */
export class ActivityLeases {
  private readonly devices = new Map<string,Device>();
  constructor(private readonly now = () => performance.now(), private readonly wall = Date.now) {}
  clear(owner?: string): void { if (owner) this.devices.delete(owner); else this.devices.clear(); }

  update(owner: string, req: Activity, revision: number): PageActivityResult {
    const device = this.devices.get(owner) ?? { id: randomUUID(), channels: new Map<string, Lease>() };
    const result = { pairing_id: device.id, revision };
    if (req.pairing_id === undefined) {
      if (req.active) throw new AirError('stale');
      this.devices.set(owner, device);
      return result;
    }
    if (req.pairing_id !== device.id) throw new AirError('stale');
    const previous = device.channels.get(req.channel_id);
    if (previous && req.sequence <= previous.sequence) return result;
    const now = this.now();
    if (!previous && device.channels.size >= MAX_CHANNELS) {
      // 同一控制代保留释放序号；只回收最早失效的页面，不驱逐活跃页。
      const stale = [...device.channels].find(([,p]) => p.expires + ACTIVE_MS <= now);
      if (!stale) throw new AirError('capacity');
      device.channels.delete(stale[0]);
    }
    const remaining = req.active ? Math.min(LEASE_MS, Math.max(0, ACTIVE_MS - req.idle_ms)) : 0;
    device.channels.set(req.channel_id, { sequence:req.sequence, expires:now + remaining, wallExpires:this.wall() + remaining });
    return result;
  }

  active(): boolean {
    const now = this.now(), wall = this.wall();
    for (const device of this.devices.values()) for (const page of device.channels.values()) {
      if (page.expires > now && page.wallExpires > wall) return true;
    }
    return false;
  }
}

const services = new WeakMap<Store, Notifications>();
export function notificationsFor(store: Store): Notifications {
  let service = services.get(store);
  if (!service) { service = new Notifications(store); services.set(store, service); }
  return service;
}

/** Store 已串行化所有授权和完成提交；只有网络发送异步执行。 */
export class Notifications {
  readonly activity = new ActivityLeases();
  readonly bindings: NotificationBindings;
  readonly ledger: CompletionLedger;
  private readonly jobs = new Set<Job>();
  private readonly running = new Set<Job>();
  private readonly sent = new Map<string, number[]>();
  private readonly limits = new Map<string, {start:number;activity:number;binding:number}>();
  private site?: string;
  private readonly computer: string;
  private changed?: (revision: number) => void;
  private unavailable: ReadonlySet<string> = new Set();
  private closed = false;

  constructor(private readonly store: Store, private readonly send = sendWebPush) {
    try { this.computer = notificationText(hostname(), 64) ?? 'Pi Air'; } catch { this.computer = 'Pi Air'; }
    this.bindings = new NotificationBindings(store, owner => this.cancel(job => job.target.owner === owner));
    this.ledger = new CompletionLedger(store,(revision,slots) => {
      this.cancel(job => slots.includes(job.record.slot_id));
      try { this.changed?.(revision); } catch { /* 不让在线失效提示影响已提交的记录。 */ }
    });
    store.onProjectsChanged(() => this.prune());
  }

  connect(site: string | undefined, unavailable: ReadonlySet<string>, changed: (revision:number)=>void): void {
    this.closed = false;
    this.site = notificationSubject(this.store.root, site);
    this.unavailable = unavailable;
    this.changed = changed;
  }

  close(): void {
    this.closed = true;
    this.changed = undefined;
    this.activity.clear();
    this.cancel(() => true);
  }

  prune(): void {
    try { this.ledger.prune(); } catch { /* 不影响项目删除和会话切换。 */ }
  }

  forget(owner: string): void {
    this.activity.clear(owner);
    this.limits.delete(owner);
    this.sent.delete(owner);
    this.cancel(job => job.target.owner === owner);
  }

  control(owner: string, request: Extract<ControlRequest,{type:'notification_binding'|'page_activity'}>) {
    const now = performance.now();
    let budget = this.limits.get(owner);
    if (!budget || now - budget.start >= 1000) {
      budget = {start:now,activity:0,binding:0}; this.limits.set(owner,budget);
    }
    if (request.type === 'page_activity') {
      if (++budget.activity > 64 && request.active) throw new AirError('capacity');
      return {type:'page_activity_result' as const, result:this.activity.update(owner,request,this.ledger.revision)};
    }
    if (++budget.binding > 12) throw new AirError('capacity');
    return {type:'notification_binding_result' as const, result:this.bindings.execute(owner, request.operation, !!this.site)};
  }

  complete(target: CompletionTarget, result: Completion, sessionName?: string, cancelled = false): void {
    if (this.closed || !this.current(target)) return;
    const record = this.ledger.complete(target, result);
    if (!record || cancelled || !this.site || this.activity.active() || (result.kind === 'run' && result.status === 'interrupted')) return;
    const success = result.kind === 'run' && result.status === 'complete';
    let title: string, detail: string;
    if (success) {
      const { notification } = result;
      if (!isNotification(notification)) return;
      ({ title, message: detail } = notification);
    } else {
      title = `${notificationText(sessionName,110) ?? 'Pi Air 会话'} · 执行异常`;
      detail = result.kind === 'fault' ? (result.reason === 'blocked' ? '会话执行意外中断' : '未能启动本轮执行') :
        '本轮执行未能完成';
    }
    const { deviceId, projects } = this.store.state;
    const project = notificationText(projects.find(p => p.project_id === target.project_id)?.name, 64) ?? '项目';
    const source = `${this.computer} / ${project}`;
    for (const dest of this.bindings.destinations()) {
      if (this.jobs.size >= MAX_JOBS) break;
      const data = { v:1, device_id:deviceId, project_id:target.project_id, slot_id:target.slot_id, session_id:target.session_id,
        pairing_id:dest.pairing, binding_id:dest.subscription.id, result_id:record.result_id, title };
      const payload = notificationPayloadSchema.safeParse({ ...data, body:`${source}\n${detail}` });
      // 正常通知必须保留完整文案；仅异常可退回安全的来源提示。
      const safe = !payload.success && !success ? notificationPayloadSchema.safeParse({ ...data, body:source }) : payload;
      if (safe.success) this.jobs.add({target:dest,record,payload:JSON.stringify(safe.data),cancel:new AbortController(),attempts:0});
    }
    queueMicrotask(() => this.dispatch());
  }

  private current(target: CompletionTarget): boolean {
    const {projects,slots} = this.store.state;
    return !this.unavailable.has(target.project_id) && projects.some(p => p.project_id === target.project_id) &&
      slots.some(s => s.slot_id === target.slot_id && s.session_id === target.session_id && s.project_id === target.project_id);
  }

  private cancel(matches: (job:Job)=>boolean): void {
    for (const job of this.jobs) if (matches(job)) {
      clearTimeout(job.timer);
      this.jobs.delete(job);
      job.cancel.abort();
    }
  }

  private dispatch(): void {
    for (const job of this.jobs) {
      if (this.running.size >= MAX_CONCURRENT) return;
      if (job.timer || this.running.has(job) || [...this.running].some(j => j.target.owner === job.target.owner)) continue;
      this.running.add(job);
      void this.deliver(job).catch(() => {}).finally(() => {
        this.running.delete(job);
        if (!job.timer) this.jobs.delete(job);
        this.dispatch();
      });
    }
  }

  private async deliver(job: Job): Promise<void> {
    const { target, record, payload, cancel } = job;
    const expires = record.completed_at + TTL_MS;
    const now = Date.now();
    if (this.closed || !this.site || expires <= now || !this.current(record) || !this.ledger.isUnread(record) || this.activity.active()) return;
    const keys = this.bindings.keysFor(target);
    if (!keys) return;
    const times = (this.sent.get(target.owner) ?? []).filter(t => now - t < 60_000);
    if (times.length >= MAX_PER_MINUTE) return;
    times.push(now); this.sent.set(target.owner,times);
    job.attempts++;
    const reply = await this.send(target.subscription.data,keys,this.site,payload,Math.ceil((expires-now)/1000),cancel.signal);
    if (cancel.signal.aborted || !('status' in reply)) return;
    if (reply.status === 404 || reply.status === 410) { this.bindings.expire(target); return; }
    if (job.attempts >= MAX_ATTEMPTS || (reply.status !== 429 && reply.status < 500)) return;
    const delay = Math.max(reply.retryAfterMs ?? 0, 1000 * (2 ** job.attempts));
    if (Date.now() + delay >= expires) return;
    job.timer = setTimeout(() => { job.timer = undefined; this.dispatch(); }, delay).unref();
  }
}
