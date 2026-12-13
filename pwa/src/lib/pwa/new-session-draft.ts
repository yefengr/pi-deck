import type { DraftMetadata } from "./draft-storage";

export const NEW_SESSION_DRAFT_KEY = JSON.stringify(["new-session"]);
export function newSessionDraftKey(deviceId: string, projectId: string, worktreeId?: string): string {
  // 主工作区沿用可跨电脑和项目切换的共享稿；工作树草稿只能用同一个稳定身份取回。
  return worktreeId ? JSON.stringify([deviceId, "new-worktree", projectId, worktreeId]) : NEW_SESSION_DRAFT_KEY;
}

export type DraftMap = Readonly<Record<string, string>>;
export function legacyNewSessionTarget(key: string): { deviceId: string; projectId: string } | null {
  try {
    const value: unknown = JSON.parse(key);
    return Array.isArray(value) && value.length === 3 && typeof value[0] === "string" && value[0] !== "" && value[1] === "new" && typeof value[2] === "string" && value[2] !== ""
      ? { deviceId: value[0], projectId: value[2] } : null;
  } catch { return null; }
}

/** 多份旧稿只按明确目标取回；来源随共享稿落盘，清空或账本接管后再删源。 */
export function recoverNewSessionDraft(drafts: DraftMap, metadata: DraftMetadata, target?: { deviceId: string; projectId: string | null } | null, allowSingle = true) {
  if (drafts[NEW_SESSION_DRAFT_KEY]) return { drafts, metadata };
  const legacy = Object.keys(drafts).filter((key) => drafts[key].trim() && legacyNewSessionTarget(key));
  const source = allowSingle && legacy.length === 1 ? legacy[0] : legacy.find((key) => {
    const entry = legacyNewSessionTarget(key)!;
    return entry.deviceId === target?.deviceId && entry.projectId === target.projectId;
  });
  if (!source) return { drafts, metadata };
  const next = { ...drafts, [NEW_SESSION_DRAFT_KEY]: drafts[source] };
  if (allowSingle && legacy.length === 1) { delete next[source]; return { drafts: next, metadata }; }
  return { drafts: next, metadata: { ...metadata, [NEW_SESSION_DRAFT_KEY]: { sourceLegacyKey: source } } };
}

export function clearNewSessionDraft(drafts: DraftMap, metadata: DraftMetadata) {
  const next = { ...drafts, [NEW_SESSION_DRAFT_KEY]: "" };
  const source = metadata[NEW_SESSION_DRAFT_KEY]?.sourceLegacyKey;
  if (source) delete next[source];
  const nextMetadata = { ...metadata };
  delete nextMetadata[NEW_SESSION_DRAFT_KEY];
  return { drafts: next, metadata: nextMetadata };
}
