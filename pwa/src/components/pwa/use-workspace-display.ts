import { useCallback, useMemo, useState, type RefObject } from 'react';
import type { ProviderBinding } from '@pi-deck/protocol/control';
import type { QuotaChange, QuotaScope } from '@/lib/pwa/display-snapshot';
import { useProjectQuota } from '@/lib/pwa/project-quota';
import { safeBinding, safeText } from '@/lib/pwa/safe-display';
import type { SessionStatusView } from '@/lib/pwa/session-status';
import { saveDisplayConfiguration, sessionQuotaWriter } from '@/lib/pwa/session-status-persistence';
import { makeTimelineScopeId, type TimelineSessionDetails } from '@/lib/pwa/timeline-store';
import type { TimelineRuntime, TimelineScope } from '@/lib/pwa/timeline-runtime';
import { channelLabel } from './use-provider-controls';

type Configuration = Parameters<typeof saveDisplayConfiguration>[1];
type Confirmation = { id: string; model?: Configuration['model']; thinking?: string | null; binding?: ProviderBinding | null;
  status?: Extract<SessionStatusView, { kind: 'ready' }> };

/** 帧到达时同步捕获实际配置，不用渲染后的模型菜单（可能已切到另一个会话）反推。 */
export function useDisplayConfirmations(runtime: RefObject<TimelineRuntime>) {
  const [confirmation, set] = useState<Confirmation>();
  const confirm = useCallback((scope: TimelineScope, patch: Configuration, status?: Confirmation['status']) => {
    if (!status) saveDisplayConfiguration(runtime.current, patch);
    const id = makeTimelineScopeId(scope);
    set(previous => {
      const next: Confirmation = previous?.id === id ? { ...previous } : { id };
      if (status) next.status = status;
      if (patch.model !== undefined) next.model = patch.model;
      if (patch.thinking !== undefined) next.thinking = patch.thinking;
      if (patch.binding !== undefined) next.binding = safeBinding(patch.binding ?? undefined) ?? null;
      return next;
    });
  }, [runtime]);
  return { confirmation, confirm, clearConfirmation: useCallback(() => set(undefined), []) };
}

/** 只读合并；显式无模型、无组和空扩展不能被晚到的旧行填回。 */
export function confirmedDisplay(saved: TimelineSessionDetails | undefined, confirmed?: Confirmation): TimelineSessionDetails | undefined {
  if (!confirmed) return saved;
  const { model, thinking, binding, status } = confirmed;
  const previous = saved?.modelDisplay;
  const actual = binding === undefined ? previous?.binding : binding ?? undefined;
  const matching = actual?.channel && actual.channel === previous?.binding?.channel && actual.groupId === previous.binding.groupId
    && (model === undefined || (model && model.id === previous.modelId && model.provider === previous.provider));
  const last = status?.status;
  return {
    model: model === undefined ? saved?.model : safeText(model?.name) ?? safeText(model?.id),
    thinking: thinking === undefined ? saved?.thinking : safeText(thinking),
    displayMeta: saved?.displayMeta,
    modelDisplay: { ...previous, binding: actual, channelKind: matching ? previous?.channelKind : undefined },
    quotaSnapshot: actual?.groupId && !actual.stale && saved?.quotaSnapshot?.groupId === actual.groupId ? saved.quotaSnapshot : undefined,
    lastStatus: last && status?.updatedAt !== undefined ? { context: last.context, usage: last.usage, branch: last.branch, extensions: last.extensions, updatedAt: status.updatedAt } : saved?.lastStatus,
  };
}

export function displayChannelName(details: TimelineSessionDetails | undefined, en: boolean) {
  const name = details?.modelDisplay?.binding?.channel;
  const kind = details?.modelDisplay?.channelKind;
  return name && kind ? channelLabel({ name, kind }, en) : name;
}

/** 草稿只读分组缓存。真实清单交接给正式会话时，写入器绑定原握手，不从后来选择的目标取值。 */
export function useWorkspaceQuota({ runtime, deviceId, pairedAt, projectId, previewGroup, onlineGroup, owner, channelId, sessionId, invalidated }: {
  runtime: RefObject<TimelineRuntime>; deviceId?: string; pairedAt?: string; projectId?: string; previewGroup?: string;
  onlineGroup?: string; owner?: string; channelId?: string; sessionId?: string; invalidated?: string;
}) {
  const project = deviceId && pairedAt && projectId ? { deviceId, pairedAt, projectId } : undefined;
  const quotaHistory = useProjectQuota(project && previewGroup ? { ...project, groupId: previewGroup } : undefined, owner ?? '');
  const quotaScope = useMemo<QuotaScope | undefined>(() => deviceId && pairedAt && projectId && onlineGroup
    ? { deviceId, pairedAt, projectId, groupId: onlineGroup } : undefined, [deviceId, pairedAt, projectId, onlineGroup]);
  const onQuota = useMemo(() => {
    if (!quotaScope || !sessionId || !channelId) return;
    let write: ReturnType<typeof sessionQuotaWriter> | undefined;
    return (changes: readonly QuotaChange[]) => {
      if (invalidated && changes[0]?.batch <= invalidated) return;
      if (!write) {
        const scope = runtime.current.currentScope;
        if (!scope || scope.channelId !== channelId || makeTimelineScopeId(scope) !== sessionId) return;
        write = sessionQuotaWriter(runtime.current, quotaScope);
      }
      write(changes);
    };
  }, [runtime, quotaScope, channelId, sessionId, invalidated]);
  return { quotaOwner: owner, quotaHistory, quotaScope, onQuota };
}
