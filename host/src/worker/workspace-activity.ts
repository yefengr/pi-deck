import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentSession, AgentSessionEvent } from '@earendil-works/pi-coding-agent';

/** Pi 1.10 在 settled 监听期间只登记调用，随后经同一实例方法逐个回放。
 * 仅跟踪在途数量和调用链，不复制消息，也不读取 SDK 私有队列。 */
export class WorkspaceActivity {
  private readonly scope = new AsyncLocalStorage<readonly symbol[]>();
  private readonly active = new Set<symbol>();
  private settling = false;
  private deferred = 0;
  private nextTurn = false;
  private locked = false;
  onChange?: () => void;

  constructor(private readonly session: AgentSession) {}

  observe(event: AgentSessionEvent): void {
    if (event.type === 'agent_start') this.nextTurn = false;
    if (event.type === 'agent_end') this.settling = true;
    if (event.type === 'agent_start' || event.type === 'agent_settled') this.settling = false;
  }

  // 通知触发的 SDK 调用也可能尚在预检，尚未发出 agent_start。
  get hasPendingRun(): boolean { return this.active.size > 0 || this.deferred > 0; }

  get busy(): boolean { return this.hasPendingRun || this.settling || this.nextTurn || this.locked; }

  get executing(): boolean {
    const stack = this.scope.getStore();
    return !!stack?.length && this.active.has(stack[stack.length - 1]!);
  }

  get canSwitch(): boolean {
    const stack = this.scope.getStore();
    return !!stack && this.executing && !this.locked && !this.deferred && !this.nextTurn && !this.settling &&
      [...this.active].every((id) => stack.includes(id));
  }

  lock(value: boolean): void { this.locked = value; }

  async track(invoke: () => Promise<void>, mode: 'run' | 'nextTurn' | 'message' = 'run'): Promise<void> {
    if (this.locked) throw new Error('workspace_switch_pending');
    this.onChange?.();
    if (mode === 'nextTurn') this.nextTurn = true;
    if (mode !== 'run') return invoke();
    if (this.settling && !this.session.isStreaming) {
      this.deferred++;
      return invoke();
    }
    if (this.deferred) this.deferred--;
    const id = Symbol();
    this.active.add(id);
    try { await this.scope.run([...(this.scope.getStore() ?? []), id], invoke); }
    finally { this.active.delete(id); this.onChange?.(); }
  }
}
