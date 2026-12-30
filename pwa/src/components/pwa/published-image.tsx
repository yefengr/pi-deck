import { useCallback, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { ActionIcon, Button } from "@mantine/core";
import { LoaderCircle, Minus, Plus, RotateCcw } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { doubleTapImage, IMAGE_DOUBLE_TAP_MS, IMAGE_DOUBLE_TAP_RADIUS_PX, IMAGE_MAX_ZOOM, IMAGE_PULL_DISMISS_PX, IMAGE_RESET, IMAGE_TAP_SLOP_PX, imageGesture, pullScale, zoomImage, type ImagePoint, type ImageTransform } from "./published-image-gesture";
import { beginSwipe, finishSwipe, IDLE_SWIPE, moveSwipe, projectedStop, trackedDistance, type SwipeState } from "./swipe-gesture";
import { pwaContentEasing, pwaMotionShiftDisabled, usePwaMotionDuration } from "./use-pwa-motion";
import { publishedImageBounds, usePublishedImageMotion } from "./published-image-motion";
import { beginMediaSwipe, finishMediaSwipe, moveMediaSwipe, type MediaStep, type MediaSwipe, useMediaSwipeSurface } from "./media-swipe";
import "./file-reference-wait.css";

const swipePoint = (event: PointerEvent<HTMLDivElement>) => ({ pointerId: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp });
const imageTransform = (value: ImageTransform) => `translate(${value.x}px, ${value.y}px) scale(${value.scale})`;
// 手动缩放仍用 transform；反向补偿圆角，避免屏幕半径随图片放大。
const imageRadiusFor = (scale: number) => `calc(var(--pwa-radius-lg) / ${scale})`;

export function PublishedImage({ url, name, onRetry, canRetry, source, surface = null, opened, instant = false, allowEnter = false, enterDuration = 0, exitDuration, onDismiss, lightbox, onStep, onDecoded, retryBusy }: {
  lightbox?: boolean;
  url: string; name: string; onRetry: () => void; canRetry: boolean; source?: HTMLButtonElement;
  surface?: HTMLDivElement | null; opened: boolean; instant?: boolean; allowEnter?: boolean; enterDuration?: number; exitDuration: number;
  /** 下拉关闭：与关闭按钮同一入口，可能被上层门禁拒绝。 */
  onDismiss: () => void;
  onStep?: (step: MediaStep) => void;
  onDecoded?: (width: number, height: number) => void;
  retryBusy?: boolean;
}) {
  const { t } = useI18n();
  const [transform, setTransform] = useState<ImageTransform>({ ...IMAGE_RESET });
  // 未缩放时下拉的位移；与缩放平移分开保存，关闭时图片从下拉后的位置回到来源缩略图。
  const [pull, setPull] = useState(0);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const pointers = useRef(new Map<number, ImagePoint>());
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const attach = useCallback((node: HTMLImageElement | null) => {
    setImage(node);
    const thumbnail = source?.querySelector("img") ?? null;
    // 已在屏幕上绘制的同一缩略图可同步交接，保留首帧的几何过渡。
    if (node?.complete && node.naturalWidth > 0 && (typeof node.decode !== "function"
      || thumbnail?.currentSrc === node.currentSrc && publishedImageBounds(thumbnail))) setStatus("ready");
  }, [source]);
  useLayoutEffect(() => {
    if (!image || status !== "loading" || typeof image.decode !== "function") return;
    let current = true;
    void image.decode().then(() => { if (current) setStatus("ready"); }, () => { if (current) setStatus("error"); });
    return () => { current = false; };
  }, [image, status]);
  const ready = status === "ready";
  useLayoutEffect(() => {
    if (ready && image) onDecoded?.(image.naturalWidth, image.naturalHeight);
  }, [ready, image, onDecoded]);
  usePublishedImageMotion({ image: ready ? image : null, source, root: surface, url, opened, instant, zoomed: transform.scale !== 1 || transform.x !== 0 || transform.y !== 0, allowEnter, enterDuration, exitDuration });
  const transformRef = useRef(transform);
  const updateTransform = (value: ImageTransform) => { transformRef.current = value; setTransform(value); };
  const zoomDuration = usePwaMotionDuration("--pwa-duration-image-zoom");
  const overscrollDuration = usePwaMotionDuration("--pwa-duration-overscroll");
  const zoomAnimationRef = useRef<Animation | null>(null);
  // 双击、按钮与越界弹回的缩放过渡中开始新的缩放或拖动：以此刻的绘制位置为新起点，不跳到上一次的终点。
  // 单纯的轻点不打断过渡。
  const freezeZoom = () => {
    const running = zoomAnimationRef.current;
    zoomAnimationRef.current = null;
    if (!running || running.playState !== "running" || !image) return;
    const matrix = new DOMMatrixReadOnly(getComputedStyle(image).transform);
    running.cancel();
    updateTransform({ scale: matrix.a, x: matrix.e, y: matrix.f });
  };
  const glideTo = (next: ImageTransform, duration: number) => {
    freezeZoom();
    const from = transformRef.current;
    updateTransform(next);
    if (!image || typeof image.animate !== "function" || pwaMotionShiftDisabled(image)) return;
    const frame = (value: ImageTransform) => ({ transform: imageTransform(value), borderRadius: imageRadiusFor(value.scale) });
    zoomAnimationRef.current = image.animate([frame(from), frame(next)], { duration, easing: pwaContentEasing(image) });
  };
  const gesture = useRef<{ transform: ImageTransform; points: ImagePoint[] }>({ transform, points: [] });
  const rebase = () => { gesture.current = { transform: transformRef.current, points: [...pointers.current.values()] }; };
  const pullRef = useRef<{ state: SwipeState; follow: boolean; distance: number }>({ state: IDLE_SWIPE, follow: false, distance: 0 });
  const paging = useRef<MediaSwipe | null>(null);
  const pendingPaging = useMediaSwipeSurface(!ready && opened ? onStep : undefined);
  const tapRef = useRef<{ down: (ImagePoint & { time: number; id: number }) | null; last: (ImagePoint & { time: number }) | null }>({ down: null, last: null });
  const openedRef = useRef(opened);
  useLayoutEffect(() => { openedRef.current = opened; }, [opened]);
  const stageHeight = () => image?.parentElement?.clientHeight ?? 0;
  const settlePull = (from: number) => {
    pullRef.current = { state: IDLE_SWIPE, follow: false, distance: 0 };
    setPull(0);
    if (from > 0 && image) image.animate([{ translate: `0 ${from}px`, scale: pullScale(from, stageHeight()) }, { translate: "0 0", scale: 1 }], { duration: exitDuration, easing: pwaContentEasing(image) });
  };
  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (!ready || !opened || event.pointerType === "mouse" && event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.current.size > 1) freezeZoom();
    rebase();
    const single = pointers.current.size === 1;
    tapRef.current.down = single ? { x: event.clientX, y: event.clientY, time: event.timeStamp, id: event.pointerId } : null;
    const current = transformRef.current;
    const fit = single && current.scale === 1 && current.x === 0 && current.y === 0;
    paging.current = fit && onStep && zoomAnimationRef.current?.playState !== "running"
      ? beginMediaSwipe(swipePoint(event), event.pointerType, event.isPrimary, window.innerWidth) : null;
    if (fit) {
      pullRef.current = { state: beginSwipe(IDLE_SWIPE, swipePoint(event), "down", event.pointerType, event.isPrimary), follow: false, distance: 0 };
    } else if (pullRef.current.state.phase !== "idle") settlePull(pullRef.current.distance);
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(event.pointerId)) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const point = swipePoint(event);
    if (paging.current) {
      paging.current = moveMediaSwipe(paging.current, point);
      if (paging.current.swipe.phase === "tracking") {
        if (pullRef.current.state.phase !== "idle") settlePull(pullRef.current.distance);
        return;
      }
    }
    const active = pullRef.current;
    if (active.state.phase !== "idle") {
      const before = active.state.phase;
      active.state = moveSwipe(active.state, point);
      // 减少动态效果时图片不跟手，只在松手时判定。
      if (before === "pending" && active.state.phase === "tracking") active.follow = !!image && !pwaMotionShiftDisabled(image);
      if (active.state.phase === "tracking") {
        active.distance = trackedDistance(active.state, point);
        if (active.follow) setPull(active.distance);
        return;
      }
    }
    if (zoomAnimationRef.current?.playState === "running") {
      // 过渡中开始拖动：先停在当前绘制位置，从这一帧起跟手。
      freezeZoom();
      rebase();
      return;
    }
    updateTransform(imageGesture(gesture.current.transform, gesture.current.points, [...pointers.current.values()]));
  };
  const end = (event: PointerEvent<HTMLDivElement>) => {
    const tracked = pointers.current.delete(event.pointerId);
    // 捏合缩到原始大小以下或放大到上限以上：少于两指即弹回边界。
    const pinched = transformRef.current;
    if (tracked && pointers.current.size < 2 && pinched.scale < 1) glideTo({ ...IMAGE_RESET }, overscrollDuration);
    else if (tracked && pointers.current.size < 2 && pinched.scale > IMAGE_MAX_ZOOM) glideTo({ ...pinched, scale: IMAGE_MAX_ZOOM }, overscrollDuration);
    rebase();
    const released = tracked && event.type === "pointerup";
    const page = paging.current;
    if (page?.start.pointerId === event.pointerId) {
      paging.current = null;
      const result = finishMediaSwipe(page, swipePoint(event));
      if (result.tracked) {
        tapRef.current = { down: null, last: null };
        if (pullRef.current.state.phase !== "idle") settlePull(pullRef.current.distance);
        if (released && result.step) onStep?.(result.step);
        return;
      }
    }
    const active = pullRef.current;
    if (active.state.phase !== "idle" && active.state.pointerId === event.pointerId) {
      const tracking = active.state.phase === "tracking";
      const result = finishSwipe(active.state, swipePoint(event));
      const followed = active.follow ? result.distance : 0;
      if (released && tracking && projectedStop(result.distance, result.velocity) >= IMAGE_PULL_DISMISS_PX) {
        pullRef.current = { state: IDLE_SWIPE, follow: false, distance: followed };
        onDismiss();
        // 关闭被上层门禁拒绝时阅读器仍打开：下一帧回到原位。
        requestAnimationFrame(() => { if (openedRef.current) settlePull(followed); });
      } else settlePull(followed);
      if (tracking) { tapRef.current = { down: null, last: null }; return; }
    }
    const start = tapRef.current.down;
    tapRef.current.down = null;
    if (!released || !start || start.id !== event.pointerId || !ready) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > IMAGE_TAP_SLOP_PX || event.timeStamp - start.time > IMAGE_DOUBLE_TAP_MS) { tapRef.current.last = null; return; }
    const bounds = image?.getBoundingClientRect();
    if (lightbox && bounds && (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom)) {
      onDismiss();
      return;
    }
    const last = tapRef.current.last;
    const tap = { x: event.clientX, y: event.clientY, time: event.timeStamp };
    if (!last || tap.time - last.time > IMAGE_DOUBLE_TAP_MS || Math.hypot(tap.x - last.x, tap.y - last.y) > IMAGE_DOUBLE_TAP_RADIUS_PX) { tapRef.current.last = tap; return; }
    tapRef.current.last = null;
    const box = image?.getBoundingClientRect();
    if (box) glideTo(doubleTapImage(transformRef.current, tap, { x: box.left + box.width / 2, y: box.top + box.height / 2 }), zoomDuration);
  };
  const imageRadius = imageRadiusFor(transform.scale);
  const pulled = pull > 0 ? { translate: `0 ${pull}px`, scale: pullScale(pull, stageHeight()) } : null;
  return <>
    <div className="pwa-file-image-stage" data-swipe-ignore data-image-ready={ready || undefined} data-image-pull={pulled ? "" : undefined}
      {...(ready ? { onPointerDown: down, onPointerMove: move, onPointerUp: end, onPointerCancel: end, onLostPointerCapture: end } : pendingPaging)}>
      <img ref={attach} src={url} alt={name} draggable={false} onError={() => setStatus("error")}
        onLoad={event => { if (typeof event.currentTarget.decode !== "function") setStatus("ready"); }}
        style={{ borderRadius: imageRadius, transform: imageTransform(transform), ...pulled }} />
      {status === "error" ? <div className="pwa-file-image-status"><p className="pwa-published-error" role="alert">{t.files.decodeError}</p>
        {retryBusy && <p role="status">{t.files.mediaBusy}</p>}
        <Button variant="transparent" disabled={!canRetry || retryBusy} onClick={onRetry}>{t.common.retry}</Button></div>
        : !ready ? <div className="pwa-file-feedback pwa-file-image-status" role="status"><span><LoaderCircle className="pwa-spin" size={16} aria-hidden="true" />{t.files.fetching}</span></div> : null}
    </div>
    {status !== "loading" ? <div className="pwa-file-zoom">
      <ActionIcon variant="subtle" disabled={!ready} aria-label={t.files.zoomOut} onClick={() => glideTo(zoomImage(transformRef.current, transformRef.current.scale / 1.5), zoomDuration)}><Minus size={20} /></ActionIcon>
      <Button variant="transparent" disabled={!ready} leftSection={<RotateCcw size={16} />} onClick={() => glideTo({ ...IMAGE_RESET }, zoomDuration)} aria-label={t.files.resetZoom}>{Math.round(transform.scale * 100)}%</Button>
      <ActionIcon variant="subtle" disabled={!ready} aria-label={t.files.zoomIn} onClick={() => glideTo(zoomImage(transformRef.current, transformRef.current.scale * 1.5), zoomDuration)}><Plus size={20} /></ActionIcon>
    </div> : null}
  </>;
}
