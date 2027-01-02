import { useCallback, useLayoutEffect, useRef } from "react";
import { draftEditTime, persistSessionDraftMigration, readStoredDraftSnapshot, writeDraftChanges, type DraftChange, type DraftChangeMode, type DraftMetadata, type DraftRevision } from "./draft-storage";

type Drafts = Readonly<Record<string, string>>;
export type DraftUpdateMode = DraftChangeMode | "defer-clear";

/** 落盘请求从实际编辑发起，页面隐藏或关闭不重新提交内存快照。 */
export function useDraftPersistence(drafts: Drafts, metadata?: DraftMetadata, restoredRevisions?: ReadonlyMap<string, DraftRevision>) {
  const latest = useRef({ drafts, metadata });
  const revisions = useRef<Map<string, DraftRevision> | null>(null);
  const pending = useRef(0);
  const draftsSaved = useCallback((current: Drafts) => {
    if (pending.current) return false;
    const active = Object.entries(current).filter(([, text]) => text !== '');
    if (!active.length) return true;
    // 写入可能因配额、上限或跨窗冲突而跳过；以重开后实际能恢复的正文为准。
    try {
      const stored = readStoredDraftSnapshot(Date.now(), true);
      return active.every(([key, text]) => stored.drafts[key] === text);
    } catch { return false; }
  }, []);
  useLayoutEffect(() => { void persistSessionDraftMigration(); }, []);

  const recordDraftChanges = useCallback((nextDrafts: Drafts, nextMetadata?: DraftMetadata, mode: DraftUpdateMode = "edit") => {
    const previous = latest.current;
    if (previous.drafts === nextDrafts && previous.metadata === nextMetadata) return;
    const versions = revisions.current ??= new Map(restoredRevisions ?? readStoredDraftSnapshot().revisions);
    latest.current = { drafts: nextDrafts, metadata: nextMetadata };
    const changes: DraftChange[] = [];
    for (const key of new Set([...Object.keys(previous.drafts), ...Object.keys(nextDrafts)])) {
      const text = nextDrafts[key] ?? "";
      const sourceLegacyKey = text ? nextMetadata?.[key]?.sourceLegacyKey : undefined;
      if (text === (previous.drafts[key] ?? "") && sourceLegacyKey === previous.metadata?.[key]?.sourceLegacyKey) continue;
      changes.push({ key, text, sourceLegacyKey, basis: versions.get(key) });
    }
    if (!changes.length) return;
    const persist = (writeMode: DraftChangeMode) => {
      const at = draftEditTime();
      const stamp = globalThis.crypto?.randomUUID?.();
      for (const { key, basis } of changes) {
        versions.set(key, { at, stamp, order: writeMode === "settle" ? basis?.order ?? basis?.at ?? 0 : undefined });
      }
      pending.current++;
      void writeDraftChanges(changes, at, writeMode, stamp).finally(() => { pending.current--; });
    };
    // 附件上传期间只切换输入框。交接后仍按原编辑版本收尾，不认领其他窗口的新稿。
    if (mode === "defer-clear") return () => {
      if (changes.every(({ key, basis }) => versions.get(key) === basis)) persist("settle");
    };
    persist(mode);
  }, [restoredRevisions]);

  useLayoutEffect(() => {
    // 以页面打开时观察到的版本为起点，不在操作收尾时重新认领其他窗口的草稿。
    revisions.current ??= new Map(restoredRevisions ?? readStoredDraftSnapshot().revisions);
    // 旧稿搬移、暂存键迁移等状态更新不是用户重新输入。
    recordDraftChanges(drafts, metadata, "settle");
  }, [drafts, metadata, recordDraftChanges, restoredRevisions]);

  return { recordDraftChanges, draftsSaved };
}
