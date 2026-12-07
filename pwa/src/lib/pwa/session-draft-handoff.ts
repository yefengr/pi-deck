import type { IdleAttachmentDraft } from "./attachment-composer";

/** 只随本端新建请求保存；附件原件仍由 AttachmentComposer 持有。 */
export type SessionDraftHandoff = {
  sourceKey: string;
  text: string;
  version: number;
  attachments: IdleAttachmentDraft;
};

/**
 * 首次握手前会话未定，输入先落在 provisional 键上；首个 session_ready 后并入真实会话键。
 * 只在本次浏览器生命周期内编辑过（version > 0）且仍有文字时迁移；目标已有文字则保留在前，
 * 暂存输入按空行附在后，两者相同时不重复。原文不做 trim 改写。
 */
export function migrateProvisionalDraft(
  drafts: Readonly<Record<string, string>>, sessionKey: string, provisionalKey: string, provisionalVersion: number,
): Readonly<Record<string, string>> | null {
  if (provisionalVersion <= 0 || provisionalKey === sessionKey) return null;
  const provisional = drafts[provisionalKey] ?? "";
  if (provisional === "") return null;
  const session = drafts[sessionKey] ?? "";
  const merged = session === "" || session === provisional ? provisional : `${session}\n\n${provisional}`;
  const next = { ...drafts, [sessionKey]: merged };
  // 迁移后移除源键，重复回调不会二次并入。
  delete next[provisionalKey];
  return next;
}

export function handoffDraftText(
  drafts: Readonly<Record<string, string>>, handoff: SessionDraftHandoff, targetKey: string, sourceVersion: number,
  targetVersion?: { current: number; expected: number },
): Readonly<Record<string, string>> | null {
  if ((targetVersion && targetVersion.current !== targetVersion.expected) || handoff.sourceKey === targetKey || handoff.version !== sourceVersion ||
      (drafts[handoff.sourceKey] ?? "") !== handoff.text || (drafts[targetKey] ?? "") !== "") return null;
  const next = { ...drafts, [targetKey]: handoff.text };
  delete next[handoff.sourceKey];
  return next;
}
