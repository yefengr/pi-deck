import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { ActionIcon, Button } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { ChevronLeft, ChevronRight, Maximize2 } from "lucide-react";
import type { AttachmentPreview, PublishedFileDescriptor } from "@pi-air/protocol/session";
import { useI18n } from "@/lib/i18n";
import { MOBILE_LAYOUT_QUERY } from "@/lib/ui/viewport-queries";
import { FileReferenceFeedback } from "./file-reference-feedback";
import { MediaDownload, fileDownloadError, fileDownloadPending, useFileDownloadStatus } from "./media-delivery";
import { usePublishedFilesView } from "./published-files-context";
import { type MediaStep, useMediaSwipeSurface } from "./media-swipe";
import { PublishedImage } from "./published-image";
import { publishedImageBounds } from "./published-image-motion";
import { readerFocusable, readerHasOverlay, useReaderSelection } from "./reader-shared";
import { ReaderShell } from "./reader-shell";
import { mediaVideoUrl, useMediaReader } from "./use-media-reader";
import { usePwaMotionDuration } from "./use-pwa-motion";
import { VideoCover } from "./video-cover";
import { StreamFeedback, VideoPlayer } from "./video-player";
import "./media-reader.css";

type MediaReaderProps = {
  file: PublishedFileDescriptor;
  media: readonly PublishedFileDescriptor[];
  opened: boolean;
  closing?: boolean;
  source?: HTMLButtonElement;
  poster?: AttachmentPreview;
  onClose: () => void;
  onExitTransitionEnd: () => void;
  onLightboxChange?: (active: boolean) => void;
  onMediaChange?: (file: PublishedFileDescriptor) => void;
};
type Reader = ReturnType<typeof useMediaReader>;

function useMediaKeys(surface: HTMLElement | null, secondary: boolean, step: ((direction: MediaStep) => void) | undefined) {
  useLayoutEffect(() => {
    if (!surface || !step) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.target;
      if (!(target instanceof Element) || !surface.contains(document.activeElement) || readerHasOverlay(surface, secondary)) return;
      if (target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox'], video, .pwa-video-player")) return;
      event.preventDefault();
      step(event.key === "ArrowRight" ? 1 : -1);
    };
    surface.addEventListener("keydown", keydown);
    return () => surface.removeEventListener("keydown", keydown);
  }, [surface, secondary, step]);
}

function MediaArrows({ index, total, inactive, step }: { index: number; total: number; inactive?: boolean; step: (direction: MediaStep) => void }) {
  const { t } = useI18n();
  if (index < 0 || total < 2) return null;
  return <div className="pwa-media-reader-navigation">
    <ActionIcon className="pwa-icon-button" aria-label={t.files.previousMedia} title={t.files.previousMedia} aria-disabled={inactive || index === 0} onClick={() => step(-1)}><ChevronLeft size={20} aria-hidden="true" /></ActionIcon>
    <span className="pwa-media-reader-position" aria-live="polite">{t.files.mediaPosition(index + 1, total)}</span>
    <ActionIcon className="pwa-icon-button" aria-label={t.files.nextMedia} title={t.files.nextMedia} aria-disabled={inactive || index + 1 === total} onClick={() => step(1)}><ChevronRight size={20} aria-hidden="true" /></ActionIcon>
  </div>;
}

function MediaFeedback({ reader }: { reader: Reader }) {
  const { t } = useI18n();
  const { state, selection, info, canFetch, busy, retry, scope } = reader;
  const id = selection.file.publication_id;
  const files = usePublishedFilesView();
  const downloadStatus = useFileDownloadStatus();
  const pending = !!files && fileDownloadPending(files, id, state, scope);
  const downloadError = files ? fileDownloadError(files, id, state, scope) : undefined;
  if (selection.activated && state?.stream) return <StreamFeedback stream={state.stream} retry={retry} />;
  if (busy) return <div className="pwa-file-feedback" role="status"><span>{t.files.mediaBusy}</span>
    {info?.kind && <Button variant="transparent" disabled>{t.common.retry}</Button>}
  </div>;
  if (state?.phase === "opening" || state?.phase === "reading" || canFetch && (downloadError || state?.phase === "error")) {
    const feedback = downloadError && state?.phase !== "opening" && state?.phase !== "reading"
      ? { receivedBytes: 0, phase: "error" as const, error: downloadError } : state;
    return <FileReferenceFeedback state={feedback} canFetch={canFetch} downloadBusy={!info && !downloadError}
      downloadStatus={downloadStatus(state, state?.byteLength ?? selection.file.byte_length, pending)}
      onDownload={() => {}} onRetry={() => {
        // 下载失败仍由卡片意图重试，不能把保存视频误当成点播放。
        if (downloadError) {
          if (files) void scope.save(files, selection.file);
        } else retry();
      }} />;
  }
  if (!info || state?.phase === "manual" || state?.phase === "ready") {
    return <div className="pwa-file-feedback" role="status"><span>{t.files.noPreview}</span></div>;
  }
  if (info.kind === "video" && !selection.activated && canFetch) return null;
  return <div className="pwa-file-feedback" role="status"><span>{canFetch ? t.files.reopenMedia : t.files.offline}</span>
    {canFetch && <Button variant="transparent" onClick={() => retry()}>{t.common.retry}</Button>}
  </div>;
}

function MediaStage({ reader, name, poster, opened, closing, lightbox, videoUrl, target, source, surface, allowEnter, onDismiss, onStep }: {
  reader: Reader; name: string; poster?: AttachmentPreview; opened: boolean; closing: boolean; lightbox: boolean; videoUrl?: string;
  target: (node: HTMLDivElement | null) => void; source?: HTMLButtonElement; surface: HTMLDivElement | null;
  allowEnter?: boolean; onDismiss: () => void; onStep?: (direction: MediaStep) => void;
}) {
  const { t } = useI18n();
  const imageIn = usePwaMotionDuration("--pwa-duration-image-in");
  const imageOut = usePwaMotionDuration("--pwa-duration-image-out");
  const { selection, state, info, canFetch, busy, retry, scope, play } = reader;
  const id = selection.file.publication_id;
  const video = info?.kind === "video";
  const imageUrl = info?.kind === "image" && state?.phase === "ready" ? state.url : undefined;
  const canPlay = opened && !closing && !busy && (state?.phase === "ready" ? !!mediaVideoUrl(state)
    : canFetch && !selection.activated && state?.phase !== "manual");
  const surfacePaging = useMediaSwipeSurface(!videoUrl ? onStep : undefined);
  const decoded = useCallback((width: number, height: number) => scope.decoded(id, width, height), [scope, id]);
  if (imageUrl) return <PublishedImage key={imageUrl} url={imageUrl} name={name} opened={opened} lightbox={lightbox}
    canRetry={canFetch && !busy} retryBusy={reader.retryBusy} onRetry={() => retry(true)} source={source} surface={surface} onDecoded={decoded}
    allowEnter={allowEnter} enterDuration={imageIn} exitDuration={imageOut} onDismiss={onDismiss} onStep={onStep} />;
  if (videoUrl) return <div ref={target} className="pwa-video-stage" />;
  const feedback = !video || state?.phase !== "ready" || !canPlay;
  return <div className="pwa-media-reader-stage" data-swipe-ignore {...surfacePaging}>
    {video && <VideoCover poster={poster} playable={canPlay && !selection.activated} button={canPlay && !selection.activated
      ? { "aria-label": `${t.files.playVideo} ${name}`, onClick: play } : undefined} />}
    {!closing && feedback && <MediaFeedback reader={reader} />}
  </div>;
}

function matchingSource(source: HTMLButtonElement | undefined, id: string) {
  return source?.isConnected && source.closest("[data-publication-id]")?.getAttribute("data-publication-id") === id ? source : undefined;
}

export function MediaReader({ file, media, opened, closing = false, source, poster, onClose, onExitTransitionEnd, onLightboxChange, onMediaChange }: MediaReaderProps) {
  const { t } = useI18n();
  const mobile = useMediaQuery(MOBILE_LAYOUT_QUERY, undefined, { getInitialValueInEffect: false });
  const reader = useMediaReader(file, media, opened, closing, onMediaChange);
  const { selection, state, info, index, total, valid, dismissed } = reader;
  const id = selection.file.publication_id;
  const name = state?.fileName ?? selection.file.file_name;
  const cover = state?.poster ?? selection.file.poster ?? (id === file.publication_id ? poster : undefined);
  const imageUrl = info?.kind === "image" && state?.phase === "ready" ? state.url : undefined;
  const videoUrl = info?.kind === "video" && selection.activated && opened && !closing && !dismissed ? mediaVideoUrl(state) : undefined;
  const thumbnail = matchingSource(source, id);
  const [allowEnter] = useState(() => info?.kind === "image" && publishedImageBounds(thumbnail?.querySelector("img") ?? null) !== null);
  const [entered, setEntered] = useState(false);
  const [surface, setSurface] = useState<HTMLDivElement | null>(null);
  const [overlaySurface, setOverlaySurface] = useState<HTMLDivElement | null>(null);
  const [primary, setPrimary] = useState<HTMLDivElement | null>(null);
  const [secondary, setSecondary] = useState<HTMLDivElement | null>(null);
  const fullscreen = useReaderSelection<HTMLButtonElement>();
  const expanded = fullscreen.state;
  const { reset: resetFullscreen } = fullscreen;
  const fullscreenTrigger = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (expanded) {
      fullscreenTrigger.current = expanded.selection;
      if (mobile) resetFullscreen();
      return;
    }
    const trigger = fullscreenTrigger.current;
    if (!trigger || !surface) return;
    fullscreenTrigger.current = null;
    if (!opened || document.activeElement !== document.body) return;
    const target = readerFocusable(trigger) ? trigger : surface.querySelector(".pwa-tool-reader-close");
    if (readerFocusable(target)) target.focus({ preventScroll: true });
  }, [expanded, mobile, opened, resetFullscreen, surface]);
  const overlay = !!expanded;
  useLayoutEffect(() => {
    if (!overlay) return;
    onLightboxChange?.(true);
    return () => onLightboxChange?.(false);
  }, [overlay, onLightboxChange]);
  const close = () => { reader.dismiss(); onClose(); };
  const closeExpanded = () => { if (expanded) fullscreen.close(expanded.token); };
  const enabled = valid && opened && !closing && !dismissed;
  const step = (direction: MediaStep) => {
    const top = overlay ? overlaySurface : surface;
    if (enabled && top && !readerHasOverlay(top, overlay)) reader.step(direction);
  };
  useMediaKeys(surface, false, enabled && !mobile && !overlay && total > 1 ? step : undefined);
  useMediaKeys(overlaySurface, true, enabled && !mobile && expanded?.opened && total > 1 ? step : undefined);
  if (!valid) return null;
  const fullscreenLabel = videoUrl ? t.files.fullscreenVideo : t.files.fullscreen;
  const actions = <><MediaArrows index={index} total={total} inactive={!enabled} step={step} />
    <div className="pwa-file-reader-save-slot"><MediaDownload file={selection.file} reader /></div>
  </>;
  const stage = { reader, name, poster: cover, closing: closing || dismissed };
  return <>
    {videoUrl && <VideoPlayer key={`${id}:${videoUrl}`} id={id} file={selection.file} playback={state?.stream?.playback} name={name} url={videoUrl} sha256={state?.sha256} poster={cover}
      target={expanded?.opened && !mobile && overlaySurface && secondary || surface && primary} />}
    <ReaderShell opened={opened} onClose={close} onExitTransitionEnd={onExitTransitionEnd} onEnterTransitionEnd={() => setEntered(true)}
      title={name} closeLabel={t.files.closeReader} historyKey="piAirFileReader" className="pwa-file-reader" onSurface={setSurface}
      publicationId={id} lightbox={mobile} covered={overlay} imageEnter={allowEnter} actions={<>
        {(imageUrl || videoUrl) && !mobile ? <ActionIcon className="pwa-icon-button" aria-haspopup="dialog" aria-label={fullscreenLabel} title={fullscreenLabel} onClick={event => fullscreen.open(event.currentTarget)}><Maximize2 size={20} /></ActionIcon> : null}
        {actions}
      </>}>
      <MediaStage key={id} {...stage} opened={opened} lightbox={mobile} videoUrl={videoUrl} target={setPrimary}
        source={mobile ? thumbnail : undefined} surface={surface} allowEnter={allowEnter && !entered && selection.first}
        onDismiss={() => { if (!readerHasOverlay(surface)) close(); }} onStep={enabled && mobile && total > 1 ? step : undefined} />
    </ReaderShell>
    {expanded && <ReaderShell lightbox secondary opened={expanded.opened} onSurface={setOverlaySurface} title={name} publicationId={id}
      closeLabel={t.files.closeFullscreen} onClose={closeExpanded} onExitTransitionEnd={() => fullscreen.finish(expanded.token)}
      className="pwa-file-reader" historyKey="piAirLightbox" actions={actions}>
      <MediaStage key={id} {...stage} opened={expanded.opened} lightbox videoUrl={expanded.opened ? videoUrl : undefined}
        target={setSecondary} surface={overlaySurface} onDismiss={() => { if (!readerHasOverlay(overlaySurface, true)) closeExpanded(); }} />
    </ReaderShell>}
  </>;
}
