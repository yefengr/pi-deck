import { FILE_PREVIEW_MAX_BYTES, type AttachmentPreview, type PublishedFileDescriptor } from "@pi-air/protocol/session";
import { videoHint } from "@/lib/pwa/video-preview";
import { VideoCover } from "./video-cover";
import { StreamFeedback, VideoPlayer } from "./video-player";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActionIcon } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { Download, Maximize2 } from "lucide-react";
import { fileKey, isAttachmentFile, type FileSource } from "@/lib/pwa/file-source";
import { useI18n } from "@/lib/i18n";
import { FILE_TEXT_PREVIEW_BYTES, fileSaveName, textFilePreview } from "@/lib/pwa/file-preview";
import { MOBILE_LAYOUT_QUERY } from "@/lib/ui/viewport-queries";
import { ReaderDocument, useReaderDocument } from "./reader-document";
import { attachmentSizeLabel } from "./attachment-cards";
import { usePublishedFilesView, type PublishedFileViewState } from "./published-files-context";
import { IMAGE_MIME } from "./published-file";
import { FileDownloadButton, acceptFileSave, downloadBlocked, fileDownloadError, fileDownloadPending, useFileDownloadStatus, useMediaScope } from "./media-delivery";
import { FileReferenceFeedback } from "./file-reference-feedback";
import { useFileReferenceWait } from "./file-reference-wait";
import { PublishedImage } from "./published-image";
import { usePwaMotionDuration } from "./use-pwa-motion";
import { publishedImageBounds } from "./published-image-motion";
import { readerFocusable, readerHasOverlay, useReaderSelection } from "./reader-shared";
import { ReaderShell } from "./reader-shell";
import { MediaReader } from "./media-reader";
import "./published-files.css";

type PublishedFileReaderProps = {
  file: FileSource; opened: boolean; onClose: () => void; onExitTransitionEnd: () => void;
  source?: HTMLButtonElement; onLightboxChange?: (active: boolean) => void;
  onDismissPending?: () => void;
  closing?: boolean;
  poster?: AttachmentPreview;
  media?: readonly PublishedFileDescriptor[];
  onMediaChange?: (file: PublishedFileDescriptor) => void;
};

type Position = { sha256: string; top: number; left: number; source: boolean };

/** 核验期间不保留旧正文。仅同一阅读项、完整原件摘要相符时接回源码选择和滚动位置。 */
function useDocumentPosition(sha256: string | undefined) {
  const [position, setPosition] = useState<Position>();
  const [scroll, setScroll] = useState<HTMLDivElement | null>(null);
  const attach = useCallback((node: HTMLDivElement | null) => {
    setScroll(node);
    if (!node || !sha256) return;
    return () => {
      setPosition({ sha256, top: node.scrollTop, left: node.scrollLeft, source: !node.querySelector("[data-reader-preview]") });
      setScroll(null);
    };
  }, [sha256]);
  const saved = position?.sha256 === sha256 ? position : undefined;
  useLayoutEffect(() => {
    if (!scroll) return;
    if (saved) scroll.scrollTo(saved.left, saved.top);
    const measure = () => scroll.toggleAttribute("data-swipe-horizontal", scroll.scrollWidth > scroll.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroll);
    const content = scroll.querySelector(".pwa-reader-document");
    if (content) observer.observe(content);
    return () => observer.disconnect();
  }, [scroll, saved]);
  return { attach, scroll, initialSource: saved?.source };
}

export function PublishedFileReader(props: PublishedFileReaderProps) {
  const { file, media } = props;
  const [mediaSession] = useState(() => media?.length && "publication_id" in file ? { file, media } : null);
  if (mediaSession) return <MediaReader {...props} {...mediaSession} />;
  return <OriginalFileReader {...props} />;
}

/** 普通文件、附件和正文引用仍由原阅读流程持有。 */
function OriginalFileReader({ file, opened, closing = false, poster, onClose, onExitTransitionEnd, source, onLightboxChange, onDismissPending }: PublishedFileReaderProps) {
  const { t, locale } = useI18n();
  const files = usePublishedFilesView();
  const key = fileKey(file);
  const scope = useMediaScope();
  const downloadStatus = useFileDownloadStatus();
  const token = files?.scopeToken;
  const pin = files?.pin;
  const unpin = files?.unpin;
  const [download, setDownload] = useState(false);
  const [exitState, setExitState] = useState<PublishedFileViewState>();
  const state = exitState ?? files?.getState(key);
  const [label, setLabel] = useState(() => "reference" in file ? source?.textContent?.trim() : undefined);
  const name = state?.fileName ?? ("file_name" in file ? file.file_name : label || t.files.preview);
  const close = () => {
    // 取消会同步发布错误状态，退出期间仍保留关闭前的画面。
    setExitState(state);
    onClose();
  };
  const downloadBusy = !!files && downloadBlocked(files, key);
  const acquire = (intent: "view" | "download") => {
    if (!opened || !files?.canFetch || (intent === "download" && downloadBlocked(files, key))) return;
    setLabel(name);
    setDownload(intent === "download");
    if (intent === "download") void scope.save(files, file);
    else if ("reference" in file) void files.refreshReference?.(file, "view");
    else void (files.retry?.(file, "view") ?? files.open(file, "view")).catch(() => undefined);
  };
  const [entered, setEntered] = useState(opened);
  const ready = state?.phase === "ready" && !download;
  const size = state?.byteLength ?? ("byte_length" in file ? file.byte_length : undefined);
  const allowPreview = size === undefined || size <= FILE_PREVIEW_MAX_BYTES;
  const text = ready && allowPreview ? state.text : undefined;
  const preview = useMemo(() => {
    if (!entered || text === undefined) return null;
    const bytes = new TextEncoder().encode(text.slice(0, FILE_TEXT_PREVIEW_BYTES + 1));
    const result = textFilePreview(bytes);
    return result && { ...result, truncated: result.truncated || (size ?? 0) > bytes.byteLength };
  }, [entered, text, size]);
  const mime = state?.mimeType ?? ("mime_type" in file ? file.mime_type : undefined);
  const markdown = mime === "text/markdown" || mime === "text/plain" && /\.(md|markdown)$/i.test(name);
  const { attach, scroll, initialSource } = useDocumentPosition("reference" in file ? state?.sha256 : undefined);
  const reader = useReaderDocument(key, scroll);
  const mobile = useMediaQuery(MOBILE_LAYOUT_QUERY, undefined, { getInitialValueInEffect: false });
  const image = allowPreview && (state?.preview ? state.preview.kind === "image" : mime ? IMAGE_MIME.test(mime) : undefined);
  const reference = "reference" in file;
  const [lastVideo, setLastVideo] = useState(() => reference && source?.dataset.referenceVideoHint === "true");
  const video = state?.preview ? state.preview.kind === "video" && mime === "video/mp4"
    : reference ? lastVideo : videoHint(file.file_name, file.mime_type);
  if (reference && lastVideo !== video) setLastVideo(video);
  const stream = !closing && opened ? state?.stream : undefined;
  const videoUrl = stream ? stream.playback?.url : ready && video && state.preview?.kind === "video" && !closing ? state.url : undefined;
  const [primary, setPrimary] = useState<HTMLDivElement | null>(null);
  const [secondary, setSecondary] = useState<HTMLDivElement | null>(null);
  const [overlaySurface, setOverlaySurface] = useState<HTMLDivElement | null>(null);
  // 直接换项时布局清理先于下一项的异步内存申请。视频真正退出时由封面承接退场。
  const hold = !(closing && video);
  useLayoutEffect(() => {
    if (!hold) return;
    pin?.(key);
    return () => unpin?.(key);
  }, [pin, unpin, key, hold]);
  const imageUrl = ready && image ? state.url : undefined;
  const fullscreen = useReaderSelection<HTMLButtonElement>();
  const expanded = fullscreen.state;
  const [lastImage, setLastImage] = useState(() => reference && source?.dataset.referenceImageHint === "true");
  if (reference && image !== undefined && lastImage !== image) setLastImage(image);
  // 后缀只决定未分类时的外观。已经打开的灯箱重试不改回普通抽屉。
  const lightbox = mobile && (video || (image ?? (reference && lastImage)));
  const initialPending = image === undefined && !state?.fileName && state?.phase !== "error" && state?.phase !== "manual" && state?.phase !== "ready";
  const { shellMounted, shellOpened, layer } = useFileReferenceWait({ mobile: mobile && reference,
    showShell: lightbox || !initialPending, opened, source, onDismissPending });
  const [surface, setSurface] = useState<HTMLDivElement | null>(null);
  const fullscreenTrigger = useRef<HTMLButtonElement | null>(null);
  const { reset: resetFullscreen } = fullscreen;
  useLayoutEffect(() => {
    if (expanded) {
      fullscreenTrigger.current = expanded.selection;
      // 缩到手机宽度时只保留主阅读器这一层，撤回桌面专用的灯箱记录。
      if (mobile || !(imageUrl || videoUrl)) resetFullscreen();
      return;
    }
    const trigger = fullscreenTrigger.current;
    if (!trigger || !surface) return;
    fullscreenTrigger.current = null;
    // 预览解除 inert 后再交还焦点。手机布局没有全屏入口，改交给灯箱关闭按钮。
    if (!opened || document.activeElement !== document.body) return;
    const target = mobile ? surface.querySelector(".pwa-tool-reader-close") : trigger;
    if (readerFocusable(target)) target.focus({ preventScroll: true });
  }, [expanded, imageUrl, videoUrl, mobile, opened, resetFullscreen, surface]);
  const [allowImageEnter] = useState(() => !video && !!source && publishedImageBounds(source.querySelector("img")) !== null);
  const imageIn = usePwaMotionDuration("--pwa-duration-image-in");
  const imageOut = usePwaMotionDuration("--pwa-duration-image-out");
  const imageProps = { name, canRetry: files?.canFetch === true, onRetry: () => acquire("view"), exitDuration: imageOut };
  const overlay = !!expanded;
  useLayoutEffect(() => {
    if (!overlay) return;
    onLightboxChange?.(true);
    return () => onLightboxChange?.(false);
  }, [overlay, onLightboxChange]);
  const documentVisible = !entered && text !== undefined || preview && size !== undefined;
  const feedbackSave = state?.phase === "ready" && state.fileName && !imageUrl && !videoUrl && !documentVisible;
  const url = ready && !feedbackSave ? state.url : undefined;
  const save = stream && files ? <FileDownloadButton files={files} file={file} name={name} pending={fileDownloadPending(files, key, state, scope)}
    canFetch={files.canFetch} error={fileDownloadError(files, key, state, scope)} /> : url ? <ActionIcon component="a" className="pwa-icon-button" href={url} download={fileSaveName(name)} aria-label={t.files.save} title={t.files.save}
    onClick={event => acceptFileSave(event, files, token, key, url)}><Download size={20} aria-hidden="true" /></ActionIcon> : null;
  const pending = !!files && fileDownloadPending(files, key, state, scope);
  const failedDownload = !!files && !!fileDownloadError(files, key, state, scope);
  const feedback = stream ? <StreamFeedback stream={stream} retry={() => acquire('view')} /> : <FileReferenceFeedback state={state} canFetch={files?.canFetch === true}
    downloadBusy={downloadBusy && (download || state?.phase === "manual")}
    downloadStatus={downloadStatus(state, size, pending)}
    onDownload={() => acquire("download")} onRetry={() => acquire(download || failedDownload ? "download" : "view")}
    onCancel={files?.download && pending ? () => { if (token === files.scopeToken) files.cancel(key, "card"); } : undefined}
    onSave={(event, current) => acceptFileSave(event, files, token, key, current)} />;
  const cover = state?.poster ?? poster;
  const fullscreenLabel = video ? t.files.fullscreenVideo : t.files.fullscreen;
  return <>
    {layer}
    {videoUrl && shellOpened && <VideoPlayer key={videoUrl} id={key} file={file} playback={stream?.playback} name={name} url={videoUrl} sha256={state?.sha256}
      target={expanded && !expanded.closing && !mobile && overlaySurface && secondary || surface && primary} poster={cover} />}
    {shellMounted ? <ReaderShell opened={shellOpened} onClose={close} onExitTransitionEnd={onExitTransitionEnd} onEnterTransitionEnd={() => setEntered(true)} title={name}
      closeLabel={t.files.closeReader} historyKey="piAirFileReader" className="pwa-file-reader" onSurface={setSurface}
      publicationId={"publication_id" in file ? file.publication_id : undefined} attachmentId={isAttachmentFile(file) ? file.attachment_id : undefined}
      lightbox={lightbox} covered={overlay} imageEnter={allowImageEnter} actions={<>
        {reader.actions}
        {(imageUrl || videoUrl) && !mobile ? <ActionIcon className="pwa-icon-button" aria-haspopup="dialog" aria-label={fullscreenLabel} title={fullscreenLabel} onClick={event => fullscreen.open(event.currentTarget)}><Maximize2 size={20} /></ActionIcon> : null}
        {lightbox ? <div className="pwa-file-reader-save-slot">{save}</div> : save}
      </>}>
      {stream || video && !download && (closing || state?.phase !== "error") ? <div ref={setPrimary} className="pwa-video-stage">
        {(!videoUrl || !opened) && <VideoCover poster={cover} />}
        {!videoUrl && !closing && feedback}
      </div> : imageUrl ? <PublishedImage key={imageUrl} {...imageProps} url={imageUrl} opened={shellOpened} lightbox={lightbox} source={lightbox ? source : undefined}
        surface={surface} allowEnter={allowImageEnter && !entered} enterDuration={imageIn} onDismiss={() => { if (!readerHasOverlay(surface)) close(); }} />
      : !entered && text !== undefined ? <div className="pwa-file-reader-scroll" aria-busy="true" /> : preview && size !== undefined ? <div ref={attach} className="pwa-file-reader-scroll">
        <ReaderDocument key={key} {...reader.props} text={preview.text} markdown={markdown} initialSource={initialSource} fileInfo={`${markdown ? t.files.markdown : t.files.plainText} · ${attachmentSizeLabel(size, locale)}${preview.truncated ? ` · ${t.files.partialPreview}` : ""}`} partial={preview.truncated} />
        {preview.truncated ? <p className="pwa-published-meta" role="status">{t.files.truncated}</p> : null}
      </div> : feedback}
    </ReaderShell> : null}
    {expanded && (imageUrl || videoUrl) ? <ReaderShell lightbox secondary onSurface={setOverlaySurface} opened={expanded.opened} title={name} closeLabel={t.files.closeFullscreen}
      onClose={() => fullscreen.close(expanded.token)} onExitTransitionEnd={() => fullscreen.finish(expanded.token)} className="pwa-file-reader" historyKey="piAirLightbox" actions={<div className="pwa-file-reader-save-slot">{save}</div>}>
      {imageUrl ? <PublishedImage key={imageUrl} {...imageProps} lightbox url={imageUrl} opened={expanded.opened} onDismiss={() => fullscreen.close(expanded.token)} />
        : <div ref={setSecondary} className="pwa-video-stage" />}
    </ReaderShell> : null}
  </>;
}
