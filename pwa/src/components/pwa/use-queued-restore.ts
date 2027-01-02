import { PROTOCOL_VERSION as WIRE_SESSION_VERSION } from "@pi-air/protocol/session";
import { useCallback, useRef, useState } from "react";
import { getMessages } from "@/lib/i18n";
import type { PeerChannel } from "@/lib/pi-air/peer-channel";
import { attachmentTargetKey, type AttachmentComposer } from "@/lib/pwa/attachment-composer";
import type { QueuedCancellation, TimelinePending, TimelineScope } from "@/lib/pwa/timeline-runtime";

export type QueuedRestoreView = {
  id: string;
  text: string;
  attachmentCount: number;
  attachmentsUnavailable: boolean;
};

type Draft = {
  key: string;
  text: string;
  version: number;
  viewVersion: number;
  navigation: string;
  scope: TimelineScope;
  channel: PeerChannel;
};
type Attempt = {
  clientRequestId: string;
  attachmentCount: number;
  draft: Draft;
  attachmentVersion: number;
  handshake: number;
};
type Restore = { attempt: Attempt; cancellation: QueuedCancellation; attachmentsUnavailable: boolean };

type Options = {
  composer: AttachmentComposer;
  readDraft: () => Draft | null;
  writeDraft: (key: string, text: string) => void;
  notify: (message: string) => void;
};

export function useQueuedRestore({ composer, readDraft, writeDraft, notify }: Options) {
  const attempts = useRef(new Map<string, Attempt>());
  const handshake = useRef(0);
  const [held, setHeld] = useState<ReadonlyMap<string, Restore>>(new Map());
  const heldRef = useRef(held);
  const store = useCallback((id: string, restore?: Restore) => {
    const next = new Map(heldRef.current);
    if (restore) next.set(id, restore);
    else next.delete(id);
    heldRef.current = next;
    setHeld(next);
  }, []);
  const resetConnection = useCallback(() => {
    handshake.current += 1;
    attempts.current.clear();
  }, []);
  const forget = useCallback((id: string) => { attempts.current.delete(id); }, []);

  const emptyDraft = useCallback((draft: Draft) => {
    const snapshot = composer.snapshot();
    if (draft.text || (snapshot.target === attachmentTargetKey(draft.scope) && snapshot.items.length && !snapshot.active)) return "draft" as const;
    if (snapshot.active || snapshot.committing || snapshot.target !== attachmentTargetKey(draft.scope)) return "busy" as const;
    return null;
  }, [composer]);
  const warnBlocked = useCallback((reason: NonNullable<ReturnType<typeof emptyDraft>>) => {
    const q = getMessages().queued;
    notify(reason === "draft" ? q.processDraftFirst : q.composerBusy);
  }, [notify]);

  // 在 Runtime 锁行前预检；发帧前登记，即使传输同步应答也能关联。
  const prepare = useCallback((item: TimelinePending) => {
    const draft = readDraft();
    if (!draft || !item.queueId) return null;
    const blocked = emptyDraft(draft);
    if (blocked) { warnBlocked(blocked); return null; }
    const attempt: Attempt = { draft, clientRequestId: item.clientRequestId,
      attachmentCount: item.attachmentCount ?? 0, attachmentVersion: composer.revisionForScope(draft.scope), handshake: handshake.current };
    return (id: string) => { attempts.current.set(id, attempt); };
  }, [composer, emptyDraft, readDraft, warnBlocked]);

  const sameLease = useCallback((draft: Draft, { attempt, cancellation }: Restore) => {
    const capability = composer.snapshot().capability;
    return draft.channel === attempt.draft.channel && handshake.current === attempt.handshake
      && Boolean(cancellation.uploadScope) && capability.status === "supported" && capability.uploadScope === cancellation.uploadScope;
  }, [composer]);
  const fill = useCallback((draft: Draft, restore: Restore) => {
    const { cancellation } = restore;
    const attachments = cancellation.attachments ?? [];
    if (restore.attempt.attachmentCount !== attachments.length) return false;
    if (attachments.length && (!sameLease(draft, restore) || new Set(attachments.map(item => item.attachment_id)).size !== attachments.length
      || !composer.restoreAttachments(attachments))) return false;
    writeDraft(draft.key, cancellation.text);
    return true;
  }, [composer, sameLease, writeDraft]);

  const accept = useCallback((cancellations: readonly QueuedCancellation[]) => {
    for (const cancellation of cancellations) {
      const attempt = attempts.current.get(cancellation.requestId);
      if (!attempt || attempt.clientRequestId !== cancellation.clientRequestId) continue;
      forget(cancellation.requestId);
      const original = attempt.draft;
      const current = readDraft();
      let restore: Restore = { attempt, cancellation, attachmentsUnavailable: false };
      if (current && current.key === original.key && current.channel === original.channel && handshake.current === attempt.handshake
        && current.version === original.version && current.viewVersion === original.viewVersion && current.navigation === original.navigation
        && composer.revisionForScope(current.scope) === attempt.attachmentVersion && !emptyDraft(current)) {
        if (fill(current, restore)) continue;
        restore = { ...restore, attachmentsUnavailable: true };
      }
      store(cancellation.requestId, restore);
      if (current?.key === original.key) notify(restore.attachmentsUnavailable ? getMessages().queued.restoreAttachmentsUnavailable : getMessages().queued.restoreKept);
    }
  }, [composer, emptyDraft, fill, forget, notify, readDraft, store]);

  const restore = useCallback((id: string) => {
    const entry = heldRef.current.get(id);
    const draft = readDraft();
    if (!entry || !draft || draft.key !== entry.attempt.draft.key) return;
    const blocked = emptyDraft(draft);
    if (blocked) { warnBlocked(blocked); return; }
    if (fill(draft, entry)) store(id);
    else store(id, { ...entry, attachmentsUnavailable: true });
  }, [emptyDraft, fill, readDraft, store, warnBlocked]);

  const discard = useCallback((id: string) => {
    const entry = heldRef.current.get(id);
    if (!entry) return;
    const draft = readDraft();
    const uploadScope = entry.cancellation.uploadScope;
    store(id);
    if (!draft || draft.key !== entry.attempt.draft.key || !uploadScope || !sameLease(draft, entry)) return;
    for (const item of entry.cancellation.attachments ?? []) {
      draft.channel.send({ protocol_version: WIRE_SESSION_VERSION, type: "attachment_discard", id: crypto.randomUUID(),
        channel_id: draft.channel.channelId, session_id: draft.scope.sessionId, upload_scope: uploadScope, attachment_id: item.attachment_id });
    }
  }, [readDraft, sameLease, store]);

  const forDraft = (key: string): QueuedRestoreView[] => [...held].flatMap(([id, entry]) => {
    if (entry.attempt.draft.key !== key) return [];
    return [{ id, text: entry.cancellation.text, attachmentCount: entry.attempt.attachmentCount,
      attachmentsUnavailable: entry.attachmentsUnavailable }];
  });
  return { prepare, forget, resetConnection, accept, restore, discard, forDraft };
}
