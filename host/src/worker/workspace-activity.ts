import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentSession, AgentSessionEvent } from '@earendil-works/pi-coding-agent';

/** Pi 1.10 在 settled 监听期间只登记调用，随后经同一实例方法逐个回放。
 * 仅跟踪在途数量和调用链，不复制消息，也不读取 SDK 私有队列。 */
export class WorkspaceActivity {
  private readonly scope = new AsyncLocalStorage<readonly symbol[]>();
  private readonly active = new Map<symbol, { started: boolean }>();
  private settling = false;
  private settlingOwner?: symbol;
  private readonly deferred = new Map<symbol | undefined, number>();
  private nextTurn = false;
  private locked = false;
  onChange?: () => void;
  onProgress?: () => void;

  constructor(private readonly session: AgentSession) {}

  observe(event: AgentSessionEvent): void {
    if (event.type === 'agent_start') {
      this.nextTurn = false;
      for (const id of this.scope.getStore() ?? []) {
        const call = this.active.get(id);
        if (call) call.started = true;
      }
    }
    if (event.type === 'agent_end') {
      this.settling = true;
      this.settlingOwner = this.scope.getStore()?.at(-1);
    }
    if (event.type === 'agent_start' || event.type === 'agent_settled') this.settling = false;
  }

  // 通知触发的 SDK 调用也可能尚在预检，尚未发出 agent_start。
  get hasPendingRun(): boolean { return this.active.size > 0 || this.deferred.size > 0; }

  get hasPendingStart(): boolean { return this.deferred.size > 0 || [...this.active.values()].some(call => !call.started); }

  get busy(): boolean { return this.hasPendingRun || this.settling || this.nextTurn || this.locked; }

  get executing(): boolean {
    const stack = this.scope.getStore();
    return !!stack?.length && this.active.has(stack[stack.length - 1]!);
  }

  get canSwitch(): boolean {
    const stack = this.scope.getStore();
    return !!stack && this.executing && !this.locked && !this.deferred.size && !this.nextTurn && !this.settling &&
      [...this.active.keys()].every((id) => stack.includes(id));
  }

  lock(value: boolean): void { this.locked = value; }

  async track(invoke: () => Promise<void>, mode: 'run' | 'nextTurn' | 'message' = 'run'): Promise<void> {
    if (this.locked) throw new Error('workspace_switch_pending');
    this.onChange?.();
    if (mode === 'nextTurn') this.nextTurn = true;
    if (mode !== 'run') return invoke();
    if (this.settling && !this.session.isStreaming) {
      const owner = this.settlingOwner;
      this.deferred.set(owner, (this.deferred.get(owner) ?? 0) + 1);
      this.onProgress?.();
      return invoke();
    }
    const stack = this.scope.getStore() ?? [];
    const parent = stack.at(-1);
    const count = this.deferred.get(parent);
    if (count === 1) this.deferred.delete(parent);
    else if (count) this.deferred.set(parent, count - 1);
    const id = Symbol();
    this.active.set(id, { started: false });
    this.onProgress?.();
    try { await this.scope.run([...stack, id], invoke); }
    finally {
      // 1.10 逐条 await 回放；前项拒绝后余项不会再进来，只能由本链原 Promise 退出证明放弃。
      this.deferred.delete(id);
      this.active.delete(id);
      this.onChange?.();
      this.onProgress?.();
    }
  }
}
