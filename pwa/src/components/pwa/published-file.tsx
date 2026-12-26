import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { ActionIcon, UnstyledButton } from "@mantine/core";
import { Download, Eye, FileArchive, FileText, Film, Image as ImageIcon, RefreshCw, X } from "lucide-react";
import { videoHint } from "@/lib/pwa/video-preview";
import { VideoCover } from "./video-cover";
import { FILE_AUTO_IMAGE_BYTES, type AttachmentPreview, type PublishedFileDescriptor } from "@pi-deck/protocol/session";
import type { FileSourceDescriptor } from "@/lib/pwa/file-source";
import { useI18n } from "@/lib/i18n";
import { useReaderTrigger } from "./reader-layout";
import { fileSaveName } from "@/lib/pwa/file-preview";
import { usePublishedFilesView, type PublishedFilesView } from "./published-files-context";
import "./published-files.css";

const iconAction = (label: string) => ({ className: "pwa-published-icon-action", "aria-label": label, title: label });

export type PublishedFileRead = (file: FileSourceDescriptor, trigger: HTMLButtonElement, poster?: AttachmentPreview) => void;
export const IMAGE_MIME = /^image\/(png|jpeg|webp|gif)$/;
export const TEXT_MIME = /^(text\/|application\/(json|xml|javascript))/;
const SHORT_EXTENSION = /\.[a-z0-9]{1,8}$/i;

function PublishedName({ name }: { name: string }) {
  const extension = name.startsWith(".") ? "" : name.match(SHORT_EXTENSION)?.[0] ?? "";
  return <span className="pwa-published-name" title={name}>
    <span className="pwa-published-slot">{extension ? name.slice(0, -extension.length) : name}</span>
    {extension && <span className="pwa-published-extension">{extension}</span>}
  </span>;
}

export function downloadBlocked(files: PublishedFilesView, id: string): boolean {
  return files.active && (!files.activeKey || files.activeKey !== id && files.activeIntent !== "auto");
}

function useFileVisibility() {
  const root = useRef<HTMLElement>(null);
  const [near, setNear] = useState(false);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const nearObserver = new IntersectionObserver(entries => setNear(entries.some(entry => entry.isIntersecting)), { rootMargin: "200px" });
    const visibleObserver = new IntersectionObserver(entries => setVisible(entries.some(entry => entry.isIntersecting)));
    nearObserver.observe(element);
    visibleObserver.observe(element);
    return () => { nearObserver.disconnect(); visibleObserver.disconnect(); };
  }, []);
  return { root, near, visible };
}

export function PublishedFile({ file, live, onRead, timelineKey }: { file: PublishedFileDescriptor; live: boolean; onRead: PublishedFileRead; timelineKey?: string }) {
  const { t, format } = useI18n();
  const trigger = useReaderTrigger();
  const files = usePublishedFilesView();
  const id = file.publication_id;
  const scope = files?.scopeToken;
  const state = live ? files?.getState(id) : undefined;
  const canFetch = live && files?.canFetch === true;
  const active = files?.active;
  const { root, near, visible } = useFileVisibility();
  const attempted = useRef<"auto" | "manual" | null>(null);
  const generation = useRef(0);
  const pending = useRef(false);
  const [autoError, setAutoError] = useState<string>();
  const [downloadError, setDownloadError] = useState<string>();
  const [decodeFailure, setDecodeFailure] = useState<string | null>(null);
  const [acquiring, setAcquiring] = useState(false);
  const [source, setSource] = useState({ id, scope, live, canFetch });
  const sourceChanged = source.id !== id || source.scope !== scope || source.live !== live;
  if (sourceChanged || source.canFetch !== canFetch) {
    setSource({ id, scope, live, canFetch });
    setAcquiring(false);
    if (sourceChanged) {
      setAutoError(undefined);
      setDownloadError(undefined);
      setDecodeFailure(null);
    }
  }
  const name = state?.fileName ?? file.file_name;
  const size = state?.byteLength ?? file.byte_length;
  const sizeUnit = size < 1024 ? "B" : size < 1024 * 1024 ? "KiB" : "MiB";
  const displaySize = size < 1024 ? size : Math.round(size / (sizeUnit === "KiB" ? 1024 : 1024 * 1024) * 10) / 10;
  const mime = state?.mimeType ?? file.mime_type;
  const image = state?.preview ? state.preview.kind === "image" : IMAGE_MIME.test(mime);
  const text = state?.preview ? state.preview.kind === "text" : TEXT_MIME.test(mime);
  const ready = state?.phase === "ready";
  const saveUrl = ready ? state.url : undefined;
  const canRead = canFetch || ready;
  const video = state?.preview ? state.preview.kind === "video" : videoHint(name, mime);
  const poster = state?.poster ?? file.poster;
  const previewable = canRead && (image || text || video);
  const manualImage = image && size > FILE_AUTO_IMAGE_BYTES;
  const imageBroken = decodeFailure !== null && decodeFailure === saveUrl;
  const imageUrl = image && !manualImage && !imageBroken ? saveUrl : undefined;
  const pin = files?.pin;
  const unpin = files?.unpin;

  useLayoutEffect(() => { attempted.current = null; }, [id, scope, live]);
  useLayoutEffect(() => () => { pending.current = false; generation.current += 1; }, [id, scope, live, canFetch]);
  useEffect(() => {
    if (!visible || !imageUrl || !pin || !unpin) return;
    pin(id);
    return () => unpin(id);
  }, [visible, imageUrl, pin, unpin, id]);
  useEffect(() => {
    if (!near || !canFetch || !files || active || attempted.current || state && state.phase !== "idle" || !image || size > FILE_AUTO_IMAGE_BYTES) return;
    const request = generation.current;
    const current = () => request === generation.current && files.scopeToken === scope;
    void Promise.resolve().then(async () => {
      // 其他近视口卡片可能已在同一批 effect 内先占用通道；保持未尝试，等通道空闲。
      if (!current() || attempted.current || files.active) return;
      attempted.current = "auto";
      await files.open(file, "auto");
      if (!current() || attempted.current !== "auto") return;
      const result = files.getState(id);
      if (result?.phase === "error" && result.error !== "cancelled") setAutoError(result.error ?? "io_error");
    }).catch(() => { if (current() && attempted.current === "auto") setAutoError("io_error"); });
  }, [near, canFetch, files, file, state, image, size, scope, active, id]);

  const read = (event: MouseEvent<HTMLButtonElement>) => {
    // 预览接管自动意图，但不废弃同件已经发出的下载。
    attempted.current = "manual";
    setAutoError(undefined);
    if (video) onRead(file, event.currentTarget, poster);
    else onRead(file, event.currentTarget);
  };
  const download = async () => {
    if (!files || !canFetch || files.scopeToken !== scope || downloadBlocked(files, id) || pending.current) return;
    pending.current = true;
    attempted.current = "manual";
    const request = ++generation.current;
    const current = () => request === generation.current && files.scopeToken === scope && root.current?.isConnected;
    setAcquiring(true);
    setAutoError(undefined);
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
  const errorText = (error: string) => error === "no_space" ? t.files.noMemory : error === "too_large" ? t.files.tooLarge : error === "not_available" || error === "permission_denied" ? t.files.unavailable : t.files.failed;
  const stateError = state?.phase === "error" && state.error !== "cancelled" ? state.error ?? "io_error" : undefined;
  const error = !saveUrl && (downloadError ?? autoError ?? (image || text || video ? undefined : stateError));
  const imageError = autoError ?? stateError;
  const transferring = acquiring || active && files?.activeKey === id && files.activeIntent === "auto" && (state?.phase === "opening" || state?.phase === "reading");
  const progress = size > 0 ? Math.min(100, Math.round((state?.receivedBytes ?? 0) / size * 100)) : 0;
  const progressText = `${t.files.fetchProgress} ${format.number(progress)}%`;
  const FileIcon = video ? Film : image ? ImageIcon : mime === "application/zip" ? FileArchive : FileText;
  const row = <>
    <FileIcon size={20} aria-hidden="true" />
    <span className="pwa-published-info"><PublishedName name={name} />
      {transferring ? <span className="pwa-published-meta pwa-published-progress" aria-hidden="true"><span className="pwa-published-progress-track"><span style={{ width: `${progress}%` }} /></span><span className="pwa-published-slot">{progressText}</span></span>
        : error ? <span className="pwa-published-error pwa-published-slot" aria-hidden="true" title={errorText(error)}>{errorText(error)}</span>
        : <span className="pwa-published-meta pwa-published-slot">{format.number(displaySize)} {sizeUnit}{manualImage && previewable && <> · <span>{imageError ? errorText(imageError) : t.files.largeImage}</span></>}</span>}
      {!canRead ? <span className="pwa-published-meta">{t.files.offline}</span> : null}
    </span>
  </>;
  return <article ref={root} aria-label={name} className={`pwa-card pwa-published-file${image ? " is-image" : ""}`} data-publication-id={id} data-viewport-row={timelineKey}>
    {video ? <VideoCover poster={poster} playable={previewable} button={previewable ? {
      onClick: read, "aria-label": `${t.files.playVideo} ${name}`, title: name, ...trigger,
    } : undefined} /> : null}
    {image && previewable && !manualImage ? <button type="button" className={`pwa-published-image${imageUrl ? "" : " pwa-published-placeholder"}`} onClick={read} aria-label={t.files.viewImage} title={name} {...trigger}>
      {imageUrl ? <img src={imageUrl} alt={name} onError={() => setDecodeFailure(imageUrl)} /> : <>
        <ImageIcon size={24} aria-hidden="true" /><span className={imageBroken || imageError ? "pwa-published-error" : undefined}>{imageBroken ? t.files.decodeError : imageError ? errorText(imageError) : t.files.imagePending}</span>
      </>}
    </button> : null}
    <div className="pwa-published-footer">
      <div className="pwa-published-controls">
        {previewable ? <UnstyledButton type="button" className="pwa-published-row" onClick={read} aria-label={t.files.view} title={name} {...trigger}>{row}</UnstyledButton> : <div className="pwa-published-row">{row}</div>}
        {previewable ? <ActionIcon {...iconAction(`${t.files.preview} ${name}`)} onClick={read} {...trigger}><Eye size={20} aria-hidden="true" /></ActionIcon> : null}
        {acquiring ? <ActionIcon {...iconAction(t.common.cancel)} onClick={cancel}><X size={20} aria-hidden="true" /></ActionIcon>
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
