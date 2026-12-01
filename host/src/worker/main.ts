import { z } from 'zod';
import type { AgentSessionRuntime } from '@earendil-works/pi-coding-agent';
import { encodeServerFrameV2 } from '@pi-deck/protocol/session';
import { SESSION_BYTES, type WorkerMessage } from '../daemon/supervisor-ipc.js';
import { bindRuntime, createRuntime, MissingCredentials, planSession, type WorkerInit } from './runtime.js';
import { decodeSession, executeSession, sessionError } from './session.js';

const pathname = z.string().min(1).max(4096);
const token = z.string().min(1).max(96);
const ownerId = z.string().length(44);
const ipc = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('init'), cwd: pathname, agentDir: pathname, sessionId: z.string().uuid(), sessionPath: pathname.optional() }),
  z.strictObject({ type: z.literal('grant'), sessionPath: pathname }),
  z.strictObject({ type: z.literal('task'), id: token, ownerId, ct: z.string().min(1).max(SESSION_BYTES), trafficClass: z.enum(['normal', 'bulk']) }),
  z.strictObject({ type: z.literal('permit'), id: token, allowed: z.boolean() }),
  z.strictObject({ type: z.literal('revoke'), ownerId }),
  z.strictObject({ type: z.literal('stop') }),
]);
type Task = Extract<z.infer<typeof ipc>, { type: 'task' }>;
type Active = { task: Task; cancelled: boolean; unsupportedUi: boolean; run?: Promise<void> };

class Worker {
  private runtime?: AgentSessionRuntime;
  private planning?: Promise<Awaited<ReturnType<typeof planSession>>>;
  private boot?: Promise<void>;
  private unbind?: () => void;
  private init?: WorkerInit;
  private active?: Active;
  private ready = false;
  private stopping = false;
  private uiNoticeSent = false;

  message(raw: unknown): void {
    if (this.stopping) return;
    const parsed = ipc.safeParse(raw);
    if (!parsed.success) { void this.stop(); return; }
    const msg = parsed.data;
    switch (msg.type) {
      case 'init': {
        if (this.init) { void this.stop(); return; }
        this.init = msg;
        this.planning = planSession(msg);
        void this.planning.then(({ planned }) => { if (!this.stopping) void this.send({ type: 'plan', sessionPath: planned }); }, (error) => this.fail(error));
        return;
      }
      case 'grant':
        if (!this.planning || !this.init || this.boot) { void this.stop(); return; }
        this.boot = this.start(this.init, this.planning, msg.sessionPath);
        void this.boot.catch((error) => this.fail(error));
        return;
      case 'task':
        if (!this.ready || this.active || Buffer.byteLength(msg.ct) > SESSION_BYTES) { void this.send({ type: 'result', id: msg.id }); return; }
        this.active = { task: msg, cancelled: false, unsupportedUi: false };
        void this.send({ type: 'admit', id: msg.id });
        return;
      case 'permit':
        if (this.active?.task.id !== msg.id || this.active.run) return;
        if (!msg.allowed || this.active.cancelled) { void this.finish(this.active); return; }
        this.active.run = this.execute(this.active);
        return;
      case 'revoke':
        if (this.active?.task.ownerId === msg.ownerId) this.cancel(this.active);
        return;
      case 'stop': void this.stop();
    }
  }

  private async start(init: WorkerInit, planning: NonNullable<Worker['planning']>, path: string): Promise<void> {
    const { sdk, fresh, planned } = await planning;
    if (this.stopping) return;
    if (path !== planned) throw new Error('invalid session claim');
    this.runtime = await createRuntime(sdk, init, path, fresh);
    if (this.stopping) return;
    this.unbind = await bindRuntime(sdk, this.runtime, path, {
      notice: () => this.notice(), shutdown: () => { void this.stop(); },
      working: (value) => {
        if (value && (this.stopping || this.active?.cancelled)) {
          // prompt 的扩展输入钩子可能仍在收尾，真正进入 SDK 运行时再次发出中止。
          queueMicrotask(() => { void this.runtime?.session.abort().catch(() => undefined); });
        }
        if (!this.stopping) void this.send({ type: 'working', value });
      },
    });
    if (this.stopping) return;
    if (!this.runtime.session.model) throw new MissingCredentials();
    this.ready = true;
    await this.send({ type: 'ready', sessionId: this.runtime.session.sessionId, sessionPath: path });
  }

  private async execute(active: Active): Promise<void> {
    let ct: string | undefined;
    try {
      const frame = decodeSession(active.task.ct);
      if (!this.runtime || this.stopping || active.cancelled) return;
      let result;
      try { result = await executeSession(this.runtime, frame, active.task.ownerId); }
      catch { result = sessionError(frame, 'internal_error', '会话操作未完成'); }
      if (active.unsupportedUi) result = sessionError(frame, 'unsupported_type', '当前暂不支持该扩展交互');
      if (!active.cancelled && !this.stopping) ct = Buffer.from(encodeServerFrameV2(result)).toString('base64');
    } catch {
      // 不解码未知域、不输出正文或 SDK 错误详情。
    } finally { await this.finish(active, ct); }
  }

  private async finish(active: Active, ct?: string): Promise<void> {
    if (this.active !== active) return;
    this.active = undefined;
    await this.send({ type: 'result', id: active.task.id, ...(ct ? { ct } : {}) });
  }

  private cancel(active: Active): void {
    if (active.cancelled) return;
    active.cancelled = true;
    if (!active.run) { void this.finish(active); return; }
    const sdk = this.runtime?.session;
    sdk?.clearQueue();
    void sdk?.abort().catch(() => undefined);
  }

  private notice(): void {
    if (this.active) this.active.unsupportedUi = true;
    if (this.uiNoticeSent) return;
    this.uiNoticeSent = true;
    void this.send({ type: 'notice', code: 'unsupported_ui' });
  }

  private async fail(error: unknown): Promise<void> {
    if (this.stopping) return;
    await this.send({ type: 'failed', code: error instanceof MissingCredentials ? 'missing_credentials' : 'runtime_error' });
    await this.stop();
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    const active = this.active;
    if (active) this.cancel(active);
    try {
      await this.boot?.catch(() => undefined);
      await active?.run;
      this.runtime?.session.clearQueue();
      await this.runtime?.session.abort();
      this.unbind?.();
      await this.runtime?.dispose();
      await this.send({ type: 'disposed' });
      process.exit(0);
    } catch {
      // 父进程不会把缺失 disposed 的退出当成写锁已安全释放。
      process.exit(1);
    }
  }

  private send(message: WorkerMessage): Promise<void> {
    return new Promise((done) => {
      if (!process.connected || !process.send) return done();
      try { process.send(message, () => done()); } catch { done(); }
    });
  }
}

if (!process.send || !process.connected) process.exit(1);
const worker = new Worker();
process.on('message', (msg) => worker.message(msg));
process.once('disconnect', () => { void worker.stop(); });
process.once('SIGTERM', () => { void worker.stop(); });
process.once('SIGINT', () => { void worker.stop(); });
