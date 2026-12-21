import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { ActionIcon, Progress, UnstyledButton } from "@mantine/core";
import { Download, FileText, Image as ImageIcon, RefreshCw, X } from "lucide-react";
import { FILE_AUTO_IMAGE_BYTES, type PublishedFileDescriptor } from "@pi-deck/protocol/session";
import type { FileSourceDescriptor } from "@/lib/pwa/file-source";
import { useI18n } from "@/lib/i18n";
import { useReaderTrigger } from "./reader-layout";
import { fileSaveName } from "@/lib/pwa/file-preview";
import { usePublishedFilesView } from "./published-files-context";
import "./published-files.css";

const iconAction = (label: string) => ({ className: "pwa-published-icon-action", "aria-label": label, title: label });

export type PublishedFileRead = (file: FileSourceDescriptor, trigger: HTMLButtonElement) => void;
export const IMAGE_MIME = /^image\/(png|jpeg|webp|gif)$/;
export const TEXT_MIME = /^(text\/|application\/(json|xml|javascript))/;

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
  const scope = files?.scopeToken;
  const state = live ? files?.getState(file.publication_id) : undefined;
  const { root, near, visible } = useFileVisibility();
  const attempted = useRef(false);
  const generation = useRef(0);
  const pending = useRef(false);
  const [failure, setFailure] = useState(false);
  const [decodeFailure, setDecodeFailure] = useState<string | null>(null);
  const [acquiring, setAcquiring] = useState(false);
  const [source, setSource] = useState({ id: file.publication_id, scope, live });
  if (source.id !== file.publication_id || source.scope !== scope || source.live !== live) {
    setSource({ id: file.publication_id, scope, live });
    setFailure(false);
    setDecodeFailure(null);
    setAcquiring(false);
  }
  const name = state?.fileName ?? file.file_name;
  const size = state?.byteLength ?? file.byte_length;
  const sizeUnit = size < 1024 ? "B" : size < 1024 * 1024 ? "KiB" : "MiB";
  const displaySize = size < 1024 ? size : Math.round(size / (sizeUnit === "KiB" ? 1024 : 1024 * 1024) * 10) / 10;
  const mime = state?.mimeType ?? file.mime_type;
  const image = state?.preview ? state.preview.kind === "image" : IMAGE_MIME.test(mime);
  const text = state?.preview ? state.preview.kind === "text" : TEXT_MIME.test(mime);
  // 原件下载过程中，即使服务器更新了预览类型，仍保留这次下载的进度与取消入口。
  const previewable = !acquiring && (image || text);
  const ready = state?.phase === "ready";
  const canFetch = live && files?.canFetch === true;
  const canRead = canFetch || ready;
  const imageBroken = decodeFailure !== null && decodeFailure === state?.url;
  const failed = failure || state?.phase === "error" && state.error !== "cancelled";
  const imageUrl = image && ready && !imageBroken ? state.url : undefined;
  const pin = files?.pin;
  const unpin = files?.unpin;

  useLayoutEffect(() => {
    attempted.current = false;
    pending.current = false;
    generation.current += 1;
    return () => { pending.current = false; generation.current += 1; };
  }, [file.publication_id, scope, live]);
  useEffect(() => {
    if (!visible || !ready || !pin || !unpin) return;
    pin(file.publication_id);
    return () => unpin(file.publication_id);
  }, [visible, ready, pin, unpin, file.publication_id]);
  useEffect(() => {
    if (!near || !canFetch || !files || files.active || attempted.current || state && state.phase !== "idle" || !image) return;
    // open(auto) 只依据服务器的当前 preview/大小决定是否拉片，发布时信息不是授权。
    attempted.current = true;
    const request = generation.current;
    void Promise.resolve().then(() => {
      if (request !== generation.current || files.scopeToken !== scope) return;
      if (files.active) { attempted.current = false; return; }
      return files.open(file, "auto");
    }).catch(() => { if (request === generation.current && files.scopeToken === scope) setFailure(true); });
  }, [near, canFetch, files, file, state, image, scope]);

  const read = (event: MouseEvent<HTMLButtonElement>) => {
    // 用户主动查看后，关闭阅读器不再让可见性触发新的自动读取。已经发出的 auto 交给控制器提升意图。
    attempted.current = true;
    generation.current += 1;
    onRead(file, event.currentTarget);
  };
  const download = async () => {
    if (!files || !canFetch || files.active || pending.current) return;
    pending.current = true;
    attempted.current = true;
    const request = ++generation.current;
    const current = () => request === generation.current && files.scopeToken === scope && root.current?.isConnected;
    setAcquiring(true);
    setFailure(false);
    try {
      await files.open(file, "download");
      if (!current()) return;
      const result = files.getState(file.publication_id);
      if (result?.phase !== "ready" || !result.url) return;
      const save = document.createElement("a");
      save.href = result.url;
      save.download = fileSaveName(result.fileName ?? file.file_name);
      save.click();
    } catch { if (current()) setFailure(true); }
    finally {
      if (current()) { pending.current = false; setAcquiring(false); }
    }
  };
  const cancel = () => {
    generation.current += 1;
    pending.current = false;
    attempted.current = true;
    setAcquiring(false);
    try {
      const phase = files?.getState(file.publication_id)?.phase;
      if (phase === "opening" || phase === "reading") files?.cancel();
    } catch { setFailure(true); }
  };
  const errorText = state?.error === "too_large" ? t.files.tooLarge : state?.error === "not_available" || state?.error === "permission_denied" ? t.files.unavailable : t.files.failed;
  const progress = size > 0 ? Math.min(100, Math.round((state?.receivedBytes ?? 0) / size * 100)) : 0;
  const Info = previewable ? "span" : "div";
  const row = <>
    {image ? <ImageIcon size={20} aria-hidden="true" /> : <FileText size={20} aria-hidden="true" />}
    <Info className="pwa-published-info"><span className="pwa-published-name" title={name}>{name}</span>
      {acquiring ? <div className="pwa-published-meta pwa-published-progress"><Progress size="xs" value={progress} aria-label={t.files.fetching} /><span role="status">{`${t.files.fetchProgress} ${progress}%`}</span></div> : !previewable && failed ? <span className="pwa-published-error pwa-published-slot" role="alert" title={errorText}>{errorText}</span> : <span className="pwa-published-meta">{format.number(displaySize)} {sizeUnit}</span>}
      {!canRead && !acquiring && (previewable || !failed) ? <span className="pwa-published-meta">{t.files.offline}</span> : null}
    </Info>
  </>;
  return <article ref={root} className={`pwa-published-file${image ? " is-image" : ""}`} data-publication-id={file.publication_id} data-viewport-row={timelineKey}>
    {image && previewable && canRead ? <button type="button" className={`pwa-published-image${imageUrl ? "" : " pwa-published-placeholder"}`} onClick={read} aria-label={t.files.viewImage} title={name} {...trigger}>
      {imageUrl ? <img src={imageUrl} alt={name} onError={() => setDecodeFailure(imageUrl)} /> : <>
        <ImageIcon size={24} aria-hidden="true" /><span className={imageBroken || failed ? "pwa-published-error" : undefined}>{imageBroken ? t.files.decodeError : failed ? errorText : size > FILE_AUTO_IMAGE_BYTES ? t.files.largeImage : t.files.imagePending}</span>
      </>}
    </button> : null}
    {previewable && canRead ? <UnstyledButton type="button" className="pwa-published-row" onClick={read} aria-label={t.files.view} title={name} {...trigger}>{row}</UnstyledButton> : <div className="pwa-published-row">
      {row}
      {!previewable && (acquiring || (ready && state?.url) || canFetch) ? <div className="pwa-published-actions">
        {acquiring ? <ActionIcon {...iconAction(t.common.cancel)} onClick={cancel}><X size={20} aria-hidden="true" /></ActionIcon>
          : ready && state?.url ? <ActionIcon {...iconAction(t.files.save)} component="a" href={state.url} download={fileSaveName(name)}><Download size={20} aria-hidden="true" /></ActionIcon>
          : <ActionIcon {...iconAction(failed ? t.common.retry : t.files.download)} disabled={files?.active} onClick={() => { void download(); }}>{failed ? <RefreshCw size={20} aria-hidden="true" /> : <Download size={20} aria-hidden="true" />}</ActionIcon>}
      </div> : null}
    </div>}
  </article>;
}
