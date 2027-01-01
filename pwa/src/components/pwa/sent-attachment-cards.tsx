import { useMemo } from "react";
import { FILE_PREVIEW_MAX_BYTES } from "@pi-air/protocol/session";
import { videoHint } from "@/lib/pwa/video-preview";
import { VideoCover } from "./video-cover";
import { useReaderTrigger } from "./reader-layout";
import type { AttachmentDescriptor } from "@pi-air/protocol/session";
import { useI18n, type Messages } from "@/lib/i18n";
import { attachmentFile, fileKey } from "@/lib/pwa/file-source";
import { AttachmentThumbnail, attachmentSizeLabel } from "./attachment-cards";
import { IMAGE_MIME, TEXT_MIME, type PublishedFileRead } from "./published-file";
import { usePublishedFilesView } from "./published-files-context";
import { FileDownloadButton, TemporaryFileRelease, fileDownloadError, fileDownloadPending, useFileDownloadStatus, useMediaScope } from "./media-delivery";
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
  const scope = useMediaScope();
  const downloadStatus = useFileDownloadStatus();
  const name = state?.fileName ?? file.file_name;
  const size = state?.byteLength ?? file.byte_length;
  const canFetch = files?.canFetch === true;
  const ready = state?.phase === "ready";
  const video = state?.preview ? state.preview.kind === "video" : videoHint(name, file.mime_type);
  const small = size <= FILE_PREVIEW_MAX_BYTES;
  const previewable = video || small && (state?.preview ? state.preview.kind === "image" || state.preview.kind === "text"
    : IMAGE_MIME.test(file.mime_type) || TEXT_MIME.test(file.mime_type));
  const pending = !!files && fileDownloadPending(files, key, state, scope);
  const error = files ? fileDownloadError(files, key, state, scope) ?? (!previewable && state?.phase === "error" ? state.error : undefined) : undefined;
  const errorText = fetchError(t, error);
  const progress = !pending && state?.stream?.stage === 'verifying' ? t.files.downloadVerifying
    : errorText ? undefined : downloadStatus(state, size, pending);
  const controls = files && (pending || ready || canFetch) ? <div className="pwa-attachment-actions">
    <FileDownloadButton file={file} files={files} name={name} error={errorText ? error : undefined} pending={pending} canFetch={canFetch}
      downloadLabel={t.attachments.download(name)} saveLabel={t.attachments.save(name)} />
  </div> : null;
  const release = files && <TemporaryFileRelease files={files} id={key} />;

  if (video) {
    const poster = state?.poster ?? attachment.preview;
    const playable = canFetch || ready;
    const cover = <VideoCover poster={poster} playable={playable} />;
    const props = { "data-attachment-id": file.attachment_id, title: name, "aria-label": name };
    return <div className="pwa-sent-video-item">
      {playable ? <button type="button" className="pwa-attachment-card pwa-attachment-open pwa-sent-video" {...props} {...trigger}
        aria-label={`${t.files.playVideo} ${name}`} onClick={event => onRead(file, event.currentTarget, poster)}>{cover}</button>
        : <div className="pwa-attachment-card pwa-sent-video" {...props}>{cover}</div>}
      {(controls || progress || errorText) && <div className="pwa-sent-video-actions">
        {progress ? <span className="pwa-published-meta" role="status">{progress}</span>
          : errorText ? <span className="pwa-published-error" role="alert">{errorText}</span> : null}
        {controls}
      </div>}
      {release}
    </div>;
  }
  const status = progress ?? errorText ?? (state?.phase === "manual" ? t.files.noPreview : attachmentSizeLabel(size, locale));
  const body = <>
    <AttachmentThumbnail preview={small ? attachment.preview : undefined} fileName={name} />
    <span className="pwa-attachment-meta">
      <span className="pwa-attachment-name" title={name}>{name}</span>
      <span className="pwa-attachment-status" title={status} aria-hidden={progress || errorText ? true : undefined}>{status}</span>
    </span>
  </>;
  return <div className="pwa-sent-attachment-item">
    <div className="pwa-attachment-card" data-status={errorText ? "failed" : undefined} data-attachment-id={file.attachment_id} role="group" aria-label={name}>
      {previewable && (canFetch || ready) ? <button type="button" className="pwa-attachment-body pwa-attachment-open" {...trigger}
        aria-label={t.attachments.view(name)} title={t.attachments.view(name)} onClick={event => onRead(file, event.currentTarget)}>{body}</button>
        : <div className="pwa-attachment-body">{body}</div>}
      {controls}
      {progress ? <span className="pwa-sr-only" role="status">{progress}</span>
        : errorText ? <span className="pwa-sr-only" role="alert">{errorText}</span> : null}
    </div>
    {release}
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
