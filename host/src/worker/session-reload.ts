import { PROTOCOL_VERSION as WIRE_SESSION_VERSION } from '@pi-air/protocol/session';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentSession, ResourceDiagnostic, ResourceLoader } from '@earendil-works/pi-coding-agent';
import { SESSION_RELOAD_BUSY, SESSION_RELOAD_FAILED, type ClientFrame, type ServerFrame } from '@pi-air/protocol/session';

export type ReloadRequest = Extract<ClientFrame, { type: 'session_reload' }>;
type ReloadOutcome = 'completed' | typeof SESSION_RELOAD_BUSY | typeof SESSION_RELOAD_FAILED;

export function sdkReloadBusy(session: AgentSession, allowActiveTool = false): boolean {
  return (!allowActiveTool && session.isStreaming) || session.isCompacting || session.isRetrying
    || session.getSteeringMessages().length > 0 || session.getFollowUpMessages().length > 0;
}

function hasUnloadedResources(resources: readonly { filePath: string }[], diagnostics: readonly ResourceDiagnostic[]): boolean {
  const loadedOrShadowed = new Set(resources.map(({ filePath }) => filePath));
  for (const diagnostic of diagnostics) {
    // 同名仲裁丢弃的候选即使也有非阻塞 warning，也不算加载失败。
    if (diagnostic.type === 'collision' && diagnostic.collision) loadedOrShadowed.add(diagnostic.collision.loserPath);
  }
  return diagnostics.some(({ type, path }) => type === 'error'
    || (type === 'warning' && path !== undefined && !loadedOrShadowed.has(path)));
}

export function resourceLoadFailed(loader: ResourceLoader): boolean {
  const skills = loader.getSkills();
  const prompts = loader.getPrompts();
  return loader.getExtensions().errors.length > 0 || hasUnloadedResources(skills.skills, skills.diagnostics)
    || hasUnloadedResources(prompts.prompts, prompts.diagnostics);
}

export class SessionReloadTask {
  cancelled = false;
  private failed = false;
  private readonly scope = new AsyncLocalStorage<true>();

  constructor(readonly request: ReloadRequest, readonly owner: string) {}

  noteFailure(): boolean {
    // IPC 请求可并行；只有重载自身的扩展回调能使本次结果失败。
    if (!this.scope.getStore()) return false;
    this.failed = true;
    return true;
  }

  async run(session: AgentSession, permitTurn: (owner: string, execute: () => Promise<void>) => Promise<boolean>,
    valid: () => boolean, resetOldExtensions: (phase: 'before_start' | 'load_failed') => void): Promise<ReloadOutcome> {
    try {
      let outcome: ReloadOutcome = SESSION_RELOAD_FAILED;
      const allowed = await permitTurn(this.owner, async () => {
        if (!valid()) return;
        if (sdkReloadBusy(session)) { outcome = SESSION_RELOAD_BUSY; return; }
        await this.scope.run(true, async () => {
          // SDK 先关闭旧扩展再加载资源。加载失败可能跳过 beforeSessionStart，
          // 但新扩展开始后若再失败，不能清掉它们已经上报的状态。
          let starting = false;
          try {
            await session.reload({ beforeSessionStart: () => {
              starting = true;
              resetOldExtensions('before_start');
            } });
          } finally {
            if (!starting) resetOldExtensions('load_failed');
          }
          // SDK 也会收集加载错误而不抛出；不把部分加载算作成功。
          if (!this.failed && !resourceLoadFailed(session.resourceLoader)) outcome = 'completed';
        });
      });
      return allowed ? outcome : SESSION_RELOAD_FAILED;
    } catch { return SESSION_RELOAD_FAILED; }
  }

  reply(outcome: 'accepted' | ReloadOutcome): ServerFrame {
    const direct = { protocol_version: WIRE_SESSION_VERSION, target_channel_id: this.request.channel_id,
      in_reply_to: this.request.id, action: 'session_reload' as const };
    return outcome === 'accepted' || outcome === 'completed'
      ? { ...direct, type: 'action_ok', session_id: this.request.session_id, phase: outcome }
      : { ...direct, type: 'action_error', error: outcome };
  }
}
