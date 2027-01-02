import type { MouseEvent } from "react";
import { ActionIcon, UnstyledButton } from "@mantine/core";
import { Eye, FileArchive, FileAudio, FileText, Play, RefreshCw, X } from "lucide-react";
import { PublishedAudio } from './published-audio';
import { FILE_PREVIEW_MAX_BYTES, isPublishedAudioMime, type PublishedFileDescriptor } from "@pi-air/protocol/session";
import { useI18n } from "@/lib/i18n";
import { useReaderTrigger } from "./reader-layout";
import { usePublishedFilesView } from "./published-files-context";
import { MediaCard, type PublishedFileRead } from "./media-card";
import { FileDownloadButton, TemporaryFileRelease, fileDownloadError, fileDownloadPending, mediaInfo, useFileDownloadStatus, useMediaAccess, useMediaScope } from "./media-delivery";
import { PublishedName, publishedFileError, publishedFileSize, transferPercent } from "./media-thumbnail";
import "./published-files.css";

export { MediaGroup } from "./media-group";
export type { PublishedFileRead } from "./media-card";
export { IMAGE_MIME, downloadBlocked } from "./media-delivery";
export const TEXT_MIME = /^(text\/|application\/(json|xml|javascript))/;

type PublishedFileProps = { file: PublishedFileDescriptor; live: boolean; onRead: PublishedFileRead; timelineKey?: string };

export function PublishedFile({ file, live, onRead, timelineKey }: PublishedFileProps) {
  const { t, format } = useI18n();
  const trigger = useReaderTrigger();
  const view = usePublishedFilesView();
  const access = useMediaAccess();
  const mediaScope = useMediaScope();
  const downloadStatus = useFileDownloadStatus();
  const id = file.publication_id;
  const mediaFiles = access === "retained" || access === "online" && live ? view : null;
  const mediaState = mediaFiles?.getState(id);
  const info = mediaInfo(file, mediaState);
  const audio = isPublishedAudioMime(mediaState?.mimeType ?? file.mime_type) && (!mediaState?.preview || mediaState.preview.kind === 'audio');
  const files = audio ? mediaFiles : live ? view : null;
  const canFetch = files?.canFetch === true && (!audio || access === 'online');
  if (info) {
    const qualified = access === "retained" || canFetch || !!mediaState;
    return <MediaCard file={file} info={info} files={qualified ? mediaFiles : null} state={mediaState}
      canFetch={access === "online" && canFetch} onRead={onRead} timelineKey={timelineKey} />;
  }

  const state = files?.getState(id);
  const name = state?.fileName ?? file.file_name;
  const size = state?.byteLength ?? file.byte_length;
  const mime = state?.mimeType ?? file.mime_type;
  const text = size <= FILE_PREVIEW_MAX_BYTES && (state?.preview ? state.preview.kind === "text" : TEXT_MIME.test(mime));
  const ready = state?.phase === "ready";
  const canRead = canFetch || ready;
  const previewable = canRead && text;
  const read = (event: MouseEvent<HTMLButtonElement>) => onRead(file, event.currentTarget);
  const pending = !!files && fileDownloadPending(files, id, state, mediaScope);
  const stateError = !text && state?.phase === "error" && state.error !== "cancelled" ? state.error ?? "io_error" : undefined;
  const error = files ? fileDownloadError(files, id, state, mediaScope) ?? stateError : undefined;
  const errorText = error && publishedFileError(error, t.files);
  const status = !errorText ? downloadStatus(state, size, pending) : undefined;
  const progress = transferPercent(state?.receivedBytes ?? 0, size);
  const FileIcon = audio ? FileAudio : mime === "application/zip" ? FileArchive : FileText;
  const stream = audio && state?.stream?.audio ? state.stream : undefined;
  const AudioIcon = stream?.error ? RefreshCw : stream ? X : Play;
  const audioAction = stream?.error ? t.common.retry : !stream ? t.files.listen : stream.localUrl || stream.playback ? t.files.collapseAudio : t.common.cancel;
  const token = files?.scopeToken;
  const row = <>
    <FileIcon size={20} aria-hidden="true" />
    <span className="pwa-published-info"><PublishedName name={name} />
      {status ? <span className="pwa-published-meta pwa-published-progress" aria-hidden="true">
        {pending && !state?.stage && <span className="pwa-published-progress-track"><span style={{ width: `${progress}%` }} /></span>}
        <span className={pending ? "pwa-published-slot" : undefined} title={status}>{status}</span>
      </span> : errorText ? <span className="pwa-published-error pwa-published-slot" aria-hidden="true" title={errorText}>{errorText}</span>
        : <span className="pwa-published-meta pwa-published-slot">{publishedFileSize(size, format.number)}</span>}
      {!canRead && !pending ? <span className="pwa-published-meta">{t.files.offline}</span> : null}
    </span>
  </>;
  return <article aria-label={name} className="pwa-card pwa-published-file" data-publication-id={id} data-viewport-row={timelineKey}>
    <div className="pwa-published-footer">
      <div className="pwa-published-controls">
        {previewable ? <UnstyledButton type="button" className="pwa-published-row" onClick={read} aria-label={t.files.view} title={name} {...trigger}>{row}</UnstyledButton> : <div className="pwa-published-row">{row}</div>}
        {previewable ? <ActionIcon className="pwa-published-icon-action" aria-label={`${t.files.preview} ${name}`} title={`${t.files.preview} ${name}`} onClick={read} {...trigger}><Eye size={20} aria-hidden="true" /></ActionIcon> : null}
        {audio && files?.listen && (canRead || stream) && <ActionIcon className="pwa-published-icon-action" aria-label={`${audioAction} ${name}`}
          title={audioAction} onClick={() => {
            if (files.scopeToken !== token || files.getState(id)?.stream !== stream) return;
            if (stream && !stream.error) files.closePlayback?.(id);
            else { mediaScope.markAttempted(id); files.listen?.(file); }
          }}><AudioIcon size={20} aria-hidden="true" /></ActionIcon>}
        {files && <FileDownloadButton file={file} files={files} name={name} pending={pending} error={error}
          canFetch={canFetch} className="pwa-published-icon-action" saveLabel={state?.stage ? t.files.save : t.files.download} />}
      </div>
      {stream && <PublishedAudio id={id} name={name} stream={stream} />}
      {status ? <span className="pwa-sr-only" role="status">{status}</span> : errorText ? <span className="pwa-sr-only" role="alert">{errorText}</span> : null}
      {files && <TemporaryFileRelease files={files} id={id} />}
    </div>
  </article>;
}
