import { useId, type MouseEvent } from "react";
import { UnstyledButton } from "@mantine/core";
import { Film, Image as ImageIcon } from "lucide-react";
import type { AttachmentPreview, PublishedFileDescriptor } from "@pi-air/protocol/session";
import type { FileSourceDescriptor } from "@/lib/pwa/file-source";
import { useI18n } from "@/lib/i18n";
import { singleMediaLayout, specialRatio } from "@/lib/pwa/media-layout";
import { MediaDownload, TemporaryFileRelease, fileDownloadError, fileDownloadPending, mediaBusy, mediaInfo, useFileDownloadStatus, useMediaScope } from "./media-delivery";
import { canOpenMedia, MediaThumbnail, PublishedName, publishedFileError, publishedFileSize, transferPercent, type CardMediaInfo } from "./media-thumbnail";
import type { PublishedFilesView, PublishedFileViewState } from "./published-files-context";
import { useReaderTrigger } from "./reader-layout";
import { useMediaGeometry, useMediaSize } from "./use-media-size";

export type PublishedFileRead = (file: FileSourceDescriptor, trigger: HTMLButtonElement, poster?: AttachmentPreview) => void;

export function MediaCard({ file, info, files, state, canFetch, onRead, timelineKey }: {
  file: PublishedFileDescriptor;
  info: CardMediaInfo;
  files: PublishedFilesView | null;
  state?: PublishedFileViewState;
  canFetch: boolean;
  onRead: PublishedFileRead;
  timelineKey?: string;
}) {
  const { t, format } = useI18n();
  const trigger = useReaderTrigger();
  const nameId = useId();
  const scope = useMediaScope();
  const downloadStatus = useFileDownloadStatus();
  const { root, width, viewportHeight } = useMediaSize();
  const id = file.publication_id;
  const token = files?.scopeToken;
  const name = state?.fileName ?? file.file_name;
  const size = state?.byteLength ?? file.byte_length;
  const ready = state?.phase === "ready" && !!state.url;
  const available = !!files && (canFetch || ready);
  const ratio = files ? scope.ratio(file, state) : info.ratio;
  const layout = singleMediaLayout(ratio, width, viewportHeight);
  const compact = !files || info.manual || layout.compact;
  const progress = transferPercent(state?.receivedBytes ?? 0, size);
  const pending = !!files && fileDownloadPending(files, id, state, scope);
  const auto = !!files && files.activeKey === id && files.activeIntent === "auto" && (state?.phase === "opening" || state?.phase === "reading");
  const transferring = pending || auto;
  const downloadError = files ? fileDownloadError(files, id, state, scope) : undefined;
  const readError = compact && state?.phase === "error" && state.error !== "cancelled" ? state.error ?? "io_error" : undefined;
  const error = downloadError ?? readError;
  const busy = !!files && mediaBusy(files, id);
  const progressText = downloadStatus(state, size, pending) ?? (auto ? `${t.files.fetchProgress} ${format.number(progress)}%` : undefined);
  const errorText = error && publishedFileError(error, t.files);
  const note = info.kind === "video" ? t.files.video : info.manual ? t.files.largeImage
    : specialRatio(ratio) ? (ratio < 1 ? t.files.longImage : t.files.panorama) : undefined;
  const evicted = available && !ready && (!state || state.phase === "idle") && scope.attempted(id) && !info.manual;
  const feedback = !available && !pending ? t.files.offline : busy && compact ? t.files.mediaBusy : evicted && compact ? t.files.reopenMedia : undefined;
  const Icon = info.kind === "video" ? Film : ImageIcon;
  useMediaGeometry(root, `${compact}:${layout.width}:${layout.height}:${name}:${note}:${transferring}:${errorText}:${feedback}`);

  const read = (event: MouseEvent<HTMLButtonElement>) => {
    if (!files || files.scopeToken !== token || !canOpenMedia(files, id, canFetch)) return;
    const current = files.getState(id);
    const latest = mediaInfo(file, current);
    if (!latest) return;
    scope.markAttempted(id);
    if (latest.kind === "video") onRead(file, event.currentTarget, current?.poster ?? file.poster);
    else onRead(file, event.currentTarget);
  };
  const button = available ? { onClick: read, title: name, "aria-describedby": nameId, ...trigger } : undefined;
  const thumbnail = <MediaThumbnail file={file} files={files} state={state} info={info} canFetch={canFetch}
    button={!compact && button ? { ...button, "aria-label": info.kind === "video" ? `${t.files.playVideo} ${name}` : t.files.viewImage } : undefined}
    quiet={compact} playable={available} />;
  const row = <>
    {compact ? files || info.kind === "video" && file.poster ? thumbnail : <Icon size={20} aria-hidden="true" /> : null}
    <span className="pwa-published-info">
      <PublishedName name={name} id={nameId} />
      {progressText && !errorText ? <span className="pwa-published-meta pwa-published-progress" aria-hidden="true">
        {transferring && !state?.stage && <span className="pwa-published-progress-track"><span style={{ width: `${progress}%` }} /></span>}
        <span className={transferring ? "pwa-published-slot" : undefined} title={progressText}>{progressText}</span>
      </span> : errorText ? <span className="pwa-published-error" aria-hidden="true">{errorText}</span>
        : <span className="pwa-published-meta">{publishedFileSize(size, format.number)}{compact && note ? <> · <span>{note}</span></> : null}</span>}
      {feedback ? <span className="pwa-published-meta">{feedback}</span> : null}
    </span>
  </>;
  return <article ref={root} aria-label={name} className={`pwa-card pwa-published-file pwa-media-card${info.kind === "image" ? " is-image" : ""}`}
    data-compact={compact || undefined} data-publication-id={id} data-viewport-row={timelineKey}
    style={!compact ? { width: layout.width } : undefined}>
    {!compact ? <div className="pwa-media-card-frame" style={{ height: layout.height }}>{thumbnail}</div> : null}
    <div className="pwa-published-footer">
      <div className="pwa-published-controls">
        {button ? <UnstyledButton {...button} type="button" className="pwa-published-row" aria-label={t.files.view}>{row}</UnstyledButton>
          : <div className="pwa-published-row">{row}</div>}
        {available || transferring ? <MediaDownload file={file} /> : null}
      </div>
      {errorText ? <span className="pwa-sr-only" role="alert">{errorText}</span>
        : progressText ? <span className="pwa-sr-only" role="status">{progressText}</span> : null}
      {files && <TemporaryFileRelease files={files} id={id} />}
    </div>
  </article>;
}
