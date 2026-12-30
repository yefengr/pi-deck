import { useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { ActionIcon, UnstyledButton } from "@mantine/core";
import { Download, Eye, FileArchive, FileText, RefreshCw, X } from "lucide-react";
import type { PublishedFileDescriptor } from "@pi-air/protocol/session";
import { useI18n } from "@/lib/i18n";
import { useReaderTrigger } from "./reader-layout";
import { fileSaveName } from "@/lib/pwa/file-preview";
import { usePublishedFilesView } from "./published-files-context";
import { MediaCard, type PublishedFileRead } from "./media-card";
import { downloadBlocked, MediaDownload, mediaInfo, useMediaAccess, useMediaScope } from "./media-delivery";
import { PublishedName, publishedFileError, publishedFileSize, transferPercent } from "./media-thumbnail";
import "./published-files.css";

export { MediaGroup } from "./media-group";
export type { PublishedFileRead } from "./media-card";
export { IMAGE_MIME, downloadBlocked } from "./media-delivery";
export const TEXT_MIME = /^(text\/|application\/(json|xml|javascript))/;

const iconAction = (label: string) => ({ className: "pwa-published-icon-action", "aria-label": label, title: label });

type PublishedFileProps = { file: PublishedFileDescriptor; live: boolean; onRead: PublishedFileRead; timelineKey?: string };

export function PublishedFile({ file, live, onRead, timelineKey }: PublishedFileProps) {
  const { t, format } = useI18n();
  const trigger = useReaderTrigger();
  const files = usePublishedFilesView();
  const access = useMediaAccess();
  const mediaScope = useMediaScope();
  const id = file.publication_id;
  const scope = files?.scopeToken;
  const mediaFiles = access === "retained" || access === "online" && live ? files : null;
  const mediaState = mediaFiles?.getState(id);
  const info = mediaInfo(file, mediaState);
  const state = live ? info ? mediaState : files?.getState(id) : undefined;
  const canFetch = live && files?.canFetch === true;
  const root = useRef<HTMLElement>(null);
  const generation = useRef(0);
  const pending = useRef(false);
  const [downloadError, setDownloadError] = useState<string>();
  const [acquiring, setAcquiring] = useState(false);
  const [source, setSource] = useState({ id, scope, live, canFetch });
  const sourceChanged = source.id !== id || source.scope !== scope || source.live !== live;
  if (sourceChanged || source.canFetch !== canFetch) {
    setSource({ id, scope, live, canFetch });
    setAcquiring(false);
    if (sourceChanged) setDownloadError(undefined);
  }
  useLayoutEffect(() => () => { pending.current = false; generation.current += 1; }, [id, scope, live, canFetch]);

  // 原先按普通文件发起的保存不能因取回的 MIME 改变而丢失其进度和回调。
  if (info && !acquiring) {
    const qualified = access === "retained" || canFetch || mediaState?.phase === "ready";
    return <MediaCard file={file} info={info} files={qualified ? mediaFiles : null} state={mediaState}
      canFetch={access === "online" && canFetch} onRead={onRead} timelineKey={timelineKey} />;
  }

  const name = state?.fileName ?? file.file_name;
  const size = state?.byteLength ?? file.byte_length;
  const mime = state?.mimeType ?? file.mime_type;
  const text = state?.preview ? state.preview.kind === "text" : TEXT_MIME.test(mime);
  const ready = state?.phase === "ready";
  const saveUrl = ready ? state.url : undefined;
  const canRead = canFetch || ready;
  const previewable = canRead && text;
  const read = (event: MouseEvent<HTMLButtonElement>) => onRead(file, event.currentTarget);
  const download = async () => {
    if (!files || !canFetch || files.scopeToken !== scope || downloadBlocked(files, id) || pending.current) return;
    pending.current = true;
    const request = ++generation.current;
    const current = () => request === generation.current && files.scopeToken === scope && root.current?.isConnected;
    setAcquiring(true);
    setDownloadError(undefined);
    try {
      await files.open(file, "download");
      if (!current()) return;
      const result = files.getState(id);
      if (result?.phase === "error" && result.error !== "cancelled") setDownloadError(result.error ?? "io_error");
      if (result?.phase !== "ready" || !result.url) return;
      const save = document.createElement("a");
      save.href = result.url;
      save.download = fileSaveName(result.fileName ?? file.file_name);
      save.click();
    } catch { if (current()) setDownloadError("io_error"); }
    finally {
      if (current()) { pending.current = false; setAcquiring(false); }
    }
  };
  const cancel = () => {
    if (!pending.current || !files || files.scopeToken !== scope) return;
    generation.current += 1;
    pending.current = false;
    setAcquiring(false);
    // 已切换到异件时只废弃本地保存；同件时仅释放卡片消费者。
    try { if (files.activeKey === id) files.cancel(id, "card"); }
    catch { setDownloadError("io_error"); }
  };
  const errorText = (error: string) => publishedFileError(error, t.files);
  const stateError = state?.phase === "error" && state.error !== "cancelled" ? state.error ?? "io_error" : undefined;
  // 已按媒体发起的下载在 Host 判定不可预览后仍归原来的共享保存操作。
  const sharedDownload = !!mediaFiles && (mediaScope.pending(id) || !!mediaScope.error(id));
  const error = !saveUrl && (downloadError ?? (sharedDownload ? mediaScope.error(id) : undefined) ?? (text ? undefined : stateError));
  const transferring = acquiring || sharedDownload && mediaScope.pending(id);
  const progress = transferPercent(state?.receivedBytes ?? 0, size);
  const progressText = `${t.files.fetchProgress} ${format.number(progress)}%`;
  const FileIcon = mime === "application/zip" ? FileArchive : FileText;
  const row = <>
    <FileIcon size={20} aria-hidden="true" />
    <span className="pwa-published-info"><PublishedName name={name} />
      {transferring ? <span className="pwa-published-meta pwa-published-progress" aria-hidden="true"><span className="pwa-published-progress-track"><span style={{ width: `${progress}%` }} /></span><span className="pwa-published-slot">{progressText}</span></span>
        : error ? <span className="pwa-published-error pwa-published-slot" aria-hidden="true" title={errorText(error)}>{errorText(error)}</span>
        : <span className="pwa-published-meta pwa-published-slot">{publishedFileSize(size, format.number)}</span>}
      {!canRead ? <span className="pwa-published-meta">{t.files.offline}</span> : null}
    </span>
  </>;
  return <article ref={root} aria-label={name} className="pwa-card pwa-published-file" data-publication-id={id} data-viewport-row={timelineKey}>
    <div className="pwa-published-footer">
      <div className="pwa-published-controls">
        {previewable ? <UnstyledButton type="button" className="pwa-published-row" onClick={read} aria-label={t.files.view} title={name} {...trigger}>{row}</UnstyledButton> : <div className="pwa-published-row">{row}</div>}
        {previewable ? <ActionIcon {...iconAction(`${t.files.preview} ${name}`)} onClick={read} {...trigger}><Eye size={20} aria-hidden="true" /></ActionIcon> : null}
        {sharedDownload ? <MediaDownload file={file} />
          : acquiring ? <ActionIcon {...iconAction(t.common.cancel)} onClick={cancel}><X size={20} aria-hidden="true" /></ActionIcon>
          : saveUrl ? <ActionIcon {...iconAction(t.files.download)} component="a" href={saveUrl} download={fileSaveName(name)} onClick={event => {
            const current = files?.getState(id);
            if (files?.scopeToken !== scope || current?.phase !== "ready" || current.url !== saveUrl) event.preventDefault();
          }}><Download size={20} aria-hidden="true" /></ActionIcon>
          : canFetch && files ? <ActionIcon {...iconAction(error ? t.common.retry : t.files.download)} disabled={downloadBlocked(files, id)} onClick={() => { void download(); }}>{error ? <RefreshCw size={20} aria-hidden="true" /> : <Download size={20} aria-hidden="true" />}</ActionIcon> : null}
      </div>
      {transferring ? <span className="pwa-sr-only" role="status">{progressText}</span>
        : error ? <span className="pwa-sr-only" role="alert">{errorText(error)}</span> : null}
    </div>
  </article>;
}
