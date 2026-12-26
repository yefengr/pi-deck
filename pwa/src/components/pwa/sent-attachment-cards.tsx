import { useMemo, useRef, useState } from "react";
import { ActionIcon, Progress } from "@mantine/core";
import { Download, X } from "lucide-react";
import { videoHint } from "@/lib/pwa/video-preview";
import { VideoCover } from "./video-cover";
import { useReaderTrigger } from "./reader-layout";
import type { AttachmentDescriptor } from "@pi-deck/protocol/session";
import { useI18n, type Messages } from "@/lib/i18n";
import { fileSaveName } from "@/lib/pwa/file-preview";
import { attachmentFile, fileKey } from "@/lib/pwa/file-source";
import { AttachmentThumbnail, attachmentSizeLabel } from "./attachment-cards";
import { IMAGE_MIME, TEXT_MIME, type PublishedFileRead } from "./published-file";
import { usePublishedFilesView } from "./published-files-context";
import "./attachment-cards.css";

type Props = { attachments: readonly AttachmentDescriptor[]; onRead: PublishedFileRead };

function fetchError(t: Messages, code: string | undefined): string | null {
  // 主动取消回到可获取状态，不显示失败。
  if (!code || code === "cancelled") return null;
  if (code === "unsupported") return t.attachments.fetchUpgrade;
  if (code === "file_changed" || code === "integrity_mismatch") return t.attachments.originalChanged;
  if (code === "no_space") return t.files.noMemory;
  if (code === "too_large") return t.files.tooLarge;
  if (code === "not_available" || code === "permission_denied" || code === "not_regular_file") return t.files.unavailable;
  return t.files.failed;
}

/** 在线会话中已发送的附件：点击从电脑取回原件，媒体与文本交给既有阅读器，其他类型只保存。 */
function SentAttachmentCard({ attachment, onRead }: { attachment: AttachmentDescriptor; onRead: PublishedFileRead }) {
  const { t, locale } = useI18n();
  const trigger = useReaderTrigger();
  const files = usePublishedFilesView();
  const file = useMemo(() => attachmentFile(attachment), [attachment]);
  const key = fileKey(file);
  const state = files?.getState(key);
  const pending = useRef(false);
  const [acquiring, setAcquiring] = useState(false);
  const name = file.file_name;
  const canFetch = files?.canFetch === true;
  const ready = state?.phase === "ready";
  const video = state?.preview ? state.preview.kind === "video" : videoHint(name, file.mime_type);
  const previewable = state?.preview ? state.preview.kind !== "none" : video || IMAGE_MIME.test(file.mime_type) || TEXT_MIME.test(file.mime_type);
  const fetching = !previewable && (acquiring || state?.phase === "opening" || state?.phase === "reading");
  const error = !previewable && state?.phase === "error" ? fetchError(t, state.error) : null;
  const disabled = !canFetch || files?.active === true;

  const acquire = async (trigger: HTMLButtonElement) => {
    if (!files || pending.current || disabled) return;
    const scope = files.scopeToken;
    pending.current = true;
    setAcquiring(true);
    try {
      const card = trigger.closest(".pwa-attachment-card");
      await files.open(file, "download");
      const result = files.getState(key);
      if (!card?.isConnected || files.scopeToken !== scope || result?.phase !== "ready" || !result.url) return;
      const link = document.createElement("a");
      link.href = result.url;
      link.download = fileSaveName(name);
      link.click();
    } catch { /* 失败已写入 controller 状态并在卡片上显示。 */ }
    finally { pending.current = false; setAcquiring(false); }
  };

  if (video) {
    const poster = state?.poster ?? attachment.preview;
    const playable = canFetch || ready;
    const cover = <VideoCover poster={poster} playable={playable} />;
    const props = { "data-attachment-id": file.attachment_id, title: name, "aria-label": name };
    return playable ? <button type="button" className="pwa-attachment-card pwa-attachment-open pwa-sent-video" {...props} {...trigger}
      aria-label={`${t.files.playVideo} ${name}`} onClick={event => onRead(file, event.currentTarget, poster)}>{cover}</button>
      : <div className="pwa-attachment-card pwa-sent-video" {...props}>{cover}</div>;
  }
  const progress = file.byte_length > 0 ? Math.min(100, Math.round((state?.receivedBytes ?? 0) / file.byte_length * 100)) : 0;
  const status = state?.phase === "manual" ? t.files.noPreview : error ?? attachmentSizeLabel(file.byte_length, locale);
  const body = <>
    <AttachmentThumbnail preview={attachment.preview} fileName={name} />
    <span className="pwa-attachment-meta">
      <span className="pwa-attachment-name" title={name}>{name}</span>
      {fetching ? <div className="pwa-attachment-progress">
        <Progress value={progress} aria-label={t.files.fetching} aria-valuenow={progress} />
        <span role="status">{progress}%</span>
      </div> : <span className="pwa-attachment-status" title={status} role={error ? "alert" : undefined}>{status}</span>}
    </span>
  </>;
  if (previewable && (canFetch || ready)) return <button type="button" data-attachment-id={file.attachment_id}
    className="pwa-attachment-card pwa-attachment-open" {...trigger} aria-label={t.attachments.view(name)} title={t.attachments.view(name)}
    onClick={event => onRead(file, event.currentTarget)}>{body}</button>;
  return <div className="pwa-attachment-card" data-status={error ? "failed" : undefined} data-attachment-id={file.attachment_id} role="group" aria-label={name}>
    <div className="pwa-attachment-body">{body}</div>
    <div className="pwa-attachment-actions">
      {fetching ? <ActionIcon type="button" aria-label={t.common.cancel} title={t.common.cancel} onClick={() => files?.cancel()}><X size={20} aria-hidden="true" /></ActionIcon>
        : ready && state?.url ? <ActionIcon component="a" href={state.url} download={fileSaveName(name)} aria-label={t.attachments.save(name)} title={t.attachments.save(name)}><Download size={20} aria-hidden="true" /></ActionIcon>
          : canFetch ? <ActionIcon type="button" disabled={disabled} aria-label={t.attachments.download(name)} title={t.attachments.download(name)} onClick={event => { void acquire(event.currentTarget); }}><Download size={20} aria-hidden="true" /></ActionIcon>
            : null}
    </div>
  </div>;
}

export function SentAttachmentCards({ attachments, onRead }: Props) {
  const { t } = useI18n();
  return <section className="pwa-attachment-cards" aria-label={t.attachments.title}>
    <div className="pwa-attachment-list">
      {attachments.map(item => <SentAttachmentCard key={item.attachment_id} attachment={item} onRead={onRead} />)}
    </div>
  </section>;
}
