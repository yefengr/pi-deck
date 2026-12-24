import type { ProviderBinding } from "@pi-deck/protocol/control";
import { SESSION_STATUS_MAX_EXTENSIONS, type SessionStatus } from "@pi-deck/protocol/session";
import type { PwaTimelineSessionRecord as Row, SavedSessionStatus } from "./db";
import type { ModelDisplay } from "./display-snapshot";
import { safeBinding, safeExtensions, safeText } from "./safe-display";

export type DisplayConfiguration = {
  model?: { provider: string; id: string; name?: string } | null;
  thinking?: string | null;
  binding?: ProviderBinding | null;
  projectId?: string;
  channelKind?: ModelDisplay["channelKind"];
};

/** 只将过滤后的展示值交给视图。扩展的 key 只用于实时渲染，不是持久化字段。 */
export function displayStatus(status: SessionStatus): SessionStatus {
  const { model, thinking_level, context, usage } = status;
  const binding = safeBinding(status.provider_binding);
  const extensions = status.extensions.slice(0, SESSION_STATUS_MAX_EXTENSIONS)
    .flatMap(item => safeExtensions([item]).map(line => ({ ...line, key: item.key })));
  return { context, usage, branch: safeText(status.branch) ?? null, extensions,
    ...(model && safeText(model.provider) && safeText(model.id) && { model: { ...model, name: safeText(model.name) ?? model.id } }),
    ...(thinking_level && { thinking_level }), ...(binding && { provider_binding: binding }) };
}

export function statusSignature({ model, thinking_level, provider_binding, context, usage, branch, extensions }: SessionStatus) {
  return JSON.stringify([model?.provider, model?.id, model?.name, thinking_level, provider_binding, context, usage, branch,
    extensions.map(({ label, text, section, tone }) => [label, text, section, tone])]);
}

export function displayConfiguration({ model, thinking, binding, projectId, channelKind }: DisplayConfiguration): DisplayConfiguration {
  const confirmed = model && safeText(model.provider) && safeText(model.id)
    ? { provider: model.provider, id: model.id, name: safeText(model.name) } : null;
  return { model: model === undefined ? undefined : confirmed, thinking: thinking === undefined ? undefined : safeText(thinking) ?? null,
    binding: binding === undefined ? undefined : safeBinding(binding ?? undefined) ?? null, projectId: safeText(projectId), channelKind };
}

function sameModel(display: ModelDisplay, model: DisplayConfiguration["model"]) {
  return model && display.provider === model.provider && display.modelId === model.id;
}

function sameChannel(display: ModelDisplay, binding: DisplayConfiguration["binding"]) {
  return !!binding?.channel && !binding.stale && display.binding?.channel === binding.channel && display.binding.groupId === binding.groupId;
}

/** 目录补全只认已经确认的模型、分组和实际渠道，不反过来确认配置。 */
function enrichChannel(row: Row, patch: DisplayConfiguration): Row | undefined {
  const display = row.modelDisplay;
  if (!display || !sameModel(display, patch.model) || !sameChannel(display, patch.binding)
    || (patch.projectId && display.projectId && patch.projectId !== display.projectId)) return;
  const projectId = display.projectId ?? patch.projectId;
  if (display.channelKind === patch.channelKind && display.projectId === projectId) return row;
  return { ...row, modelDisplay: { ...display, channelKind: patch.channelKind, projectId } };
}

/** 不同来源按字段合并，明确清除时同样保留次序。收到的值可能早于另一标签页已提交的新值。 */
export function applyDisplay(row: Row, pairedAt: string, order: string, patch: DisplayConfiguration, status?: SavedSessionStatus): Row | undefined {
  if (patch.channelKind) return enrichChannel(row, patch);
  const meta = { ...row.displayMeta, pairedAt };
  const next = { ...row, displayMeta: meta };
  const display = { ...row.modelDisplay };
  let changed = false;
  if (status && order > (meta.statusOrder ?? "") && (meta.statusOrder || status.updatedAt >= (row.lastStatus?.updatedAt ?? 0))) {
    next.lastStatus = order <= (meta.contextInvalidated ?? "") ? { ...status, context: null } : status;
    meta.statusOrder = order;
    changed = true;
  }
  if (patch.model !== undefined && order > (meta.modelOrder ?? "")) {
    if (!sameModel(display, patch.model)) delete display.channelKind;
    if (patch.model) {
      display.provider = patch.model.provider;
      display.modelId = patch.model.id;
      next.model = patch.model.name ?? patch.model.id;
    } else {
      delete display.provider;
      delete display.modelId;
      delete next.model;
    }
    meta.modelOrder = order;
    changed = true;
  }
  if (patch.thinking !== undefined && order > (meta.thinkingOrder ?? "")) {
    if (patch.thinking) next.thinking = patch.thinking;
    else delete next.thinking;
    meta.thinkingOrder = order;
    changed = true;
  }
  if (patch.binding !== undefined && order > (meta.bindingOrder ?? "")) {
    if (!sameChannel(display, patch.binding)) delete display.channelKind;
    if (patch.binding) {
      const previousName = display.binding?.groupId === patch.binding.groupId && safeText(display.binding?.groupName);
      display.binding = patch.binding.stale && patch.binding.groupId && !patch.binding.groupName && previousName
        ? { ...patch.binding, groupName: previousName } : patch.binding;
    } else delete display.binding;
    if (patch.projectId && display.projectId && patch.projectId !== display.projectId) delete display.channelKind;
    if (patch.projectId) display.projectId = patch.projectId;
    if (!patch.binding?.groupId || patch.binding.stale || patch.binding.groupId !== row.quotaSnapshot?.groupId
      || display.projectId !== row.quotaSnapshot?.projectId) delete next.quotaSnapshot;
    meta.bindingOrder = order;
    changed = true;
  } else if (patch.projectId && !display.projectId && order > (meta.bindingOrder ?? "")) {
    display.projectId = patch.projectId;
    changed = true;
  }
  if (!changed) return;
  if (Object.keys(display).length) next.modelDisplay = display;
  else delete next.modelDisplay;
  return next;
}

/** 即使尚无状态也要记下界线，防止旧确认在清除之后写回上下文。 */
export function withoutSessionContext(row: Row, order: string, pairedAt?: string): Row {
  const meta = row.displayMeta;
  if (meta && meta.pairedAt !== pairedAt || order <= (meta?.contextInvalidated ?? "")) return row;
  const clear = row.lastStatus?.context && order >= (meta?.statusOrder ?? "");
  if (pairedAt === undefined && !clear) return row;
  const next = { ...row };
  if (pairedAt !== undefined) next.displayMeta = { ...meta, pairedAt, contextInvalidated: order };
  if (clear && row.lastStatus) next.lastStatus = { ...row.lastStatus, context: null };
  return next;
}
