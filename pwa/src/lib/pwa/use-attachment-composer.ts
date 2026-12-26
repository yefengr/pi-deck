import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { ComposerAttachmentItem } from "@/components/pwa/attachment-cards";
import type { Messages } from "@/lib/i18n";
import { AttachmentComposer, type AttachmentReadyMessage } from "./attachment-composer";
import { AttachmentUploadClient } from "./attachment-upload";
import { localPreview, type LocalPreview } from "./local-attachment-preview";
import type { SubmitOutcome } from "./message-submission";
import type { OperationHint } from "./operation-feedback";

export function attachmentErrorText(code: string | undefined, t: Messages["attachments"]): string {
  switch (code) {
    case "too_large": return t.tooLarge;
    case "prepare_failed": return t.prepareFailed;
    case "no_space": return t.noSpace;
    case "integrity_mismatch": return t.integrityFailed;
    case "timeout": return t.timeout;
    case "not_found": return t.notFound;
    case "busy": return t.busy;
    case "invalid_scope": return t.scopeChangedNotice;
    case "unsupported": return t.upgrade;
    default: return t.writeFailed;
  }
}

export function pruneAttachmentPreviews(previews: Map<string, LocalPreview>, ids: readonly string[]) {
  const retained = new Set(ids);
  for (const [id, preview] of previews) {
    if (retained.has(id)) continue;
    previews.delete(id);
    preview.dispose();
  }
}

class ComposerBridge {
  private onReady: (message: AttachmentReadyMessage) => SubmitOutcome = () => "not-handled";
  private onChange: () => void = () => {};
  private readonly previews = new Map<string, LocalPreview>();
  callbacks(onReady: (message: AttachmentReadyMessage) => SubmitOutcome, onChange: () => void) {
    this.onReady = onReady; this.onChange = onChange;
  }
  readonly composer = new AttachmentComposer({
    createClient: (onCapabilityChange) => new AttachmentUploadClient({ onCapabilityChange }),
    onChange: () => {
      pruneAttachmentPreviews(this.previews, this.composer.previewItemIds());
      this.onChange();
    }, onReady: (message) => this.onReady(message),
  });
  snapshot() {
    const snapshot = this.composer.snapshot();
    return { ...snapshot, items: snapshot.items.map(item => {
      const local = this.previews.get(item.id);
      return { ...item, previewUrl: local?.previewUrl, video: local?.video, preview: item.attachment?.preview ?? local?.poster };
    }) };
  }
  addFiles(files: readonly File[]) {
    const count = this.composer.snapshot().items.length;
    if (this.composer.addFiles(files)) return;
    // 只为输入框新选中的文件创建预览。冷启动导入沿用源草稿，扩展迁移交接保留原条目 ID。
    this.composer.snapshot().items.slice(count).forEach((item, index) => {
      const preview = localPreview(files[index]!, () => this.onChange());
      if (preview) this.previews.set(item.id, preview);
    });
    this.onChange();
  }
  dispose() {
    this.callbacks(() => "not-handled", () => {});
    this.composer.dispose();
    pruneAttachmentPreviews(this.previews, []);
  }
}

export function useAttachmentComposer(onReady: (message: AttachmentReadyMessage) => SubmitOutcome, t: Messages["attachments"]) {
  const [bridge] = useState(() => new ComposerBridge());
  const composer = bridge.composer;
  const [snapshot, setSnapshot] = useState(() => bridge.snapshot());
  useLayoutEffect(() => {
    bridge.callbacks(onReady, () => setSnapshot(bridge.snapshot()));
  }, [bridge, onReady]);
  useEffect(() => {
    const pageHide = (event: PageTransitionEvent) => { if (!event.persisted) bridge.dispose(); };
    window.addEventListener("pagehide", pageHide);
    return () => { window.removeEventListener("pagehide", pageHide); bridge.dispose(); };
  }, [bridge]);
  const items: readonly ComposerAttachmentItem[] = useMemo(() => snapshot.items.map((item) => ({
    ...item, ...(item.errorCode ? { errorText: attachmentErrorText(item.errorCode, t) } : {}),
  })), [snapshot.items, t]);
  const text = snapshot.committing ? t.committingNotice : snapshot.issue ? {
    too_many: t.tooMany, too_large: t.tooLarge, total_too_large: t.totalTooLarge, invalid_file: t.invalidFile,
    unsupported: t.upgrade, failed: t.failedNotice, disconnected: t.disconnectedNotice,
    send_failed: t.sendFailedNotice,
  }[snapshot.issue] : snapshot.capability.status === "unsupported" ? t.upgrade : null;
  const { committing, issue } = snapshot;
  const notice = useMemo<OperationHint | null>(() => text ? {
    text, busy: committing, transitionKey: `attachment:${committing ? "committing" : issue ?? "unsupported"}`,
    tone: committing ? "running" : issue === "failed" || issue === "send_failed" ? "error" : "neutral",
  } : null, [text, committing, issue]);
  const actions = useMemo(() => ({
    addFiles(files: readonly File[]) { bridge.addFiles(files); },
    remove(id: string) { composer.remove(id); },
    retry(id: string) { composer.retry(id); },
  }), [bridge, composer]);
  return { composer, snapshot, items, notice, ...actions };
}
