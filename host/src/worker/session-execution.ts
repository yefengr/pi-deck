import { PROTOCOL_VERSION as WIRE_SESSION_VERSION } from '@pi-air/protocol/session';
import type { EventBus } from '@earendil-works/pi-coding-agent';
import type { ServerFrame } from '@pi-air/protocol/session';
import type { TimelineRuntime } from './timeline/runtime.js';

/** 一个原生会话一条总线。只汇总各扩展的忙闲，不接管它们的执行或通知。 */
export class SessionExecution {
  private readonly sources = new Set<string>();
  private readonly unsubscribe?: () => void;

  constructor(private readonly timeline: TimelineRuntime, private readonly bus: EventBus | undefined,
    private readonly publish: (frame: ServerFrame) => void) {
    this.unsubscribe = bus?.on('pi:background:state', (payload) => {
      if (!payload || typeof payload !== 'object' || !('source' in payload) || !('active' in payload)) return;
      const { source, active } = payload;
      if (typeof source !== 'string' || !source.trim() || typeof active !== 'boolean') return;
      const wasActive = this.backgroundActive;
      if (active) this.sources.add(source);
      else this.sources.delete(source);
      if (wasActive !== this.backgroundActive) this.changed();
    });
  }

  get backgroundActive(): boolean { return this.sources.size > 0; }

  snapshot() {
    const group = this.timeline.currentGroupId;
    return { ...(group && { group_id: group }), background_active: this.backgroundActive };
  }

  changed(): void {
    const session = this.timeline.sessionId;
    if (session) this.publish({ type: 'execution_state', protocol_version: WIRE_SESSION_VERSION, session_id: session,
      leaf_id: this.timeline.leafId, ...this.snapshot() });
  }

  stopBackground(): void { this.bus?.emit('pi:background:stop', {}); }

  waitForBackgroundIdle(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (!this.backgroundActive) return Promise.resolve(true);
    return new Promise((resolve) => {
      const finish = (idle: boolean) => {
        unsubscribe?.();
        signal.removeEventListener('abort', abort);
        resolve(idle);
      };
      const abort = () => finish(false);
      // 构造时安装的聚合监听先更新 sources，再由当前等待者核对所有来源是否退出。
      const unsubscribe = this.bus?.on('pi:background:state', () => {
        if (!this.backgroundActive) finish(true);
      });
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  resetBackground(): void {
    if (!this.backgroundActive) return;
    this.sources.clear();
    this.changed();
  }

  dispose(): void { this.unsubscribe?.(); }
}
