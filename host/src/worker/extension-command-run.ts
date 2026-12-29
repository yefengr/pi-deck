import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentSession, ExtensionError } from '@earendil-works/pi-coding-agent';
import { WorkspaceActivity } from './workspace-activity.js';

type Child = { promise?: Promise<void> };
type Preflight = NonNullable<NonNullable<Parameters<AgentSession['prompt']>[1]>['preflightResult']>;
type Run = {
  invocationName: string;
  children: Set<Child>;
  cancelled: boolean;
  rootPending: boolean;
  commandError?: boolean;
  ambiguousError?: boolean;
  unsupportedUi?: boolean;
  childUiNotified?: boolean;
};
type Scope = { run: Run; child: boolean };
export type CommandDisposition = 'handled' | 'unknown' | 'failed' | 'unsupported_ui';

export class ExtensionCommandRun {
  private readonly scope = new AsyncLocalStorage<Scope>();
  private active?: Run;
  private readonly rejected = new WeakSet<Preflight>();
  readonly activity: WorkspaceActivity;

  constructor(private readonly session: AgentSession) {
    this.activity = new WorkspaceActivity(session);
    // bindExtensions 在扩展 API 内动态调用这两个实例方法，原生行为与返回 Promise 保持不变。
    const { sendUserMessage, sendCustomMessage, prompt } = session;
    session.sendUserMessage = (...args) => this.track(() => sendUserMessage.apply(session, args));
    session.sendCustomMessage = (...args) => this.track(() => this.activity.track(() => sendCustomMessage.apply(session, args),
      args[1]?.deliverAs === 'nextTurn' ? 'nextTurn' : args[1]?.triggerTurn ? 'run' : 'message'));
    session.prompt = (...args) => {
      // SDK 在 settled 阶段可以延迟调用 prompt；回放时不会再经过 sendUserMessage。
      const context = this.scope.getStore();
      if (context && !this.isCurrent(context.run)) return Promise.resolve();
      return this.activity.track(() => {
        const original = prompt.apply(session, args);
        const preflight = args[1]?.preflightResult;
        // 只给原 SDK 调用的 Promise 拒绝作证。外层锁、会话准备或回执异常不能冒充启动失败。
        if (preflight) void original.catch(error => {
          if (error?.name !== 'AbortError') this.rejected.add(preflight);
        });
        return original;
      });
    };
  }

  rejectedPrompt(callback: Preflight): boolean { return this.rejected.has(callback); }

  get isCancelling(): boolean { return this.active?.cancelled === true; }
  cancel(): void { if (this.active) this.active.cancelled = true; }

  noteError(error: ExtensionError): void {
    const context = this.scope.getStore();
    if (error.event !== 'command' || !context || context.child || !context.run.rootPending || !this.isCurrent(context.run)) return;
    if (error.extensionPath === `command:${context.run.invocationName}`) context.run.commandError = true;
    else context.run.ambiguousError = true;
  }

  unsupportedInteraction(notify: () => void): boolean {
    const context = this.scope.getStore();
    if (!context) return false;
    if (!this.isCurrent(context.run)) return true;
    const { run, child } = context;
    if (!child && run.rootPending) run.unsupportedUi = true;
    else if (!run.childUiNotified) { run.childUiNotified = true; notify(); }
    return true;
  }

  async prompt(text: string, invocationName: string, disposition: (result: CommandDisposition) => void): Promise<void> {
    const run: Run = { invocationName, children: new Set(), cancelled: false, rootPending: true };
    this.active = run;
    let handled = false;
    try {
      await this.scope.run({ run, child: false }, () => this.session.prompt(text, { source: 'rpc', expandPromptTemplates: true,
        preflightResult: (result) => { handled = result === 'handled'; },
      }));
    } catch { handled = false; }
    run.rootPending = false;
    try { disposition(this.disposition(run, handled)); }
    finally { await this.drain(run); }
  }

  private disposition(run: Run, handled: boolean): CommandDisposition {
    if (run.cancelled) return 'unknown';
    if (run.unsupportedUi) return 'unsupported_ui';
    if (run.commandError) return 'failed';
    return handled && !run.ambiguousError ? 'handled' : 'unknown';
  }

  private isCurrent(run: Run): boolean { return run === this.active && !run.cancelled; }

  private track(invoke: () => Promise<void>): Promise<void> {
    const context = this.scope.getStore();
    if (!context) return invoke();
    const { run } = context;
    if (!this.isCurrent(run)) return Promise.reject(new Error('extension_command_inactive'));
    // 在 SDK 开始输入钩子前登记；回到调度器之前记录 SDK 原 Promise。
    const child: Child = {};
    run.children.add(child);
    try {
      const promise = this.scope.run({ run, child: true }, invoke);
      child.promise = promise;
      const forget = () => { run.children.delete(child); };
      void promise.then(forget, forget);
      return promise;
    } catch (error) {
      run.children.delete(child);
      throw error;
    }
  }

  private async drain(run: Run): Promise<void> {
    // SDK 的 run Promise 包含 settled hooks 和它们的回放；isIdle 在回放的预检中仍可能为真。
    // 只在命令根调用返回之后、树外围等待，不能让 SDK 子调用等待自己的父 Promise。
    try {
      for (;;) {
        if (run.children.size) await Promise.allSettled([...run.children].map((child) => child.promise!));
        else if (!this.session.isIdle) await this.session.waitForIdle();
        else return;
      }
    } finally {
      // 在最后一次检查所在的微任务内关闭作用域，避免交还许可前又接纳新调用。
      this.active = undefined;
      // 已进入异步预检的任务在首次 clearQueue 后仍可能把消息放进 SDK 队列。
      if (run.cancelled) this.session.clearQueue();
    }
  }
}
