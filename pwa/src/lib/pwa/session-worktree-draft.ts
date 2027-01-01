import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { WorktreeSummary } from "@pi-air/protocol/control";
import type { Messages } from "@/lib/i18n";
import type { ControlClient } from "../control/control-client";
import { draftBelongsToDevice } from "./draft-storage";
import { NEW_SESSION_DRAFT_KEY, newSessionDraftKey } from "./new-session-draft";
import { useColdAttachmentDraft } from "./use-cold-attachment-draft";

export type WorktreeChoice = {
  deviceId: string;
  projectId: string;
  client: ControlClient;
  tree: WorktreeSummary;
  rejection?: "busy" | "stale";
};

/** 工作树不写入项目偏好。附件只按稳定身份暂存原件，切走时释放当前预览 URL。 */
export function useSessionWorktreeDraft(labels: Messages["attachments"]) {
  const [choice, select] = useState<WorktreeChoice>();
  const key = choice ? newSessionDraftKey(choice.deviceId, choice.projectId, choice.tree.worktree_id) : NEW_SESSION_DRAFT_KEY;
  const attachments = useColdAttachmentDraft(labels);
  const { clear, getFiles, addFiles } = attachments;
  const current = useRef(key);
  const stored = useRef(new Map<string, readonly File[]>());
  useLayoutEffect(() => {
    if (current.current === key) return;
    const previous = getFiles();
    if (previous.length) stored.current.set(current.current, previous);
    clear();
    const files = stored.current.get(key);
    if (files) addFiles(files);
    stored.current.delete(key);
    current.current = key;
  }, [addFiles, clear, getFiles, key]);
  const forgetDevice = useCallback((deviceId: string) => {
    for (const key of stored.current.keys()) if (draftBelongsToDevice(key, deviceId)) stored.current.delete(key);
    if (!draftBelongsToDevice(current.current, deviceId)) return;
    clear();
    select(undefined);
  }, [clear]);
  const hasFiles = useCallback(() => stored.current.size > 0 || getFiles().length > 0, [getFiles]);
  return { choice, select, key, attachments, forgetDevice, hasFiles };
}
