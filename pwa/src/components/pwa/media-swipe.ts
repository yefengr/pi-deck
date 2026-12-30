import { useRef, type PointerEvent } from "react";
import { beginSwipe, finishSwipe, IDLE_SWIPE, moveSwipe, SWIPE_DIRECTION_RATIO, SWIPE_SLOP_PX, type SwipePoint, type SwipeState } from "./swipe-gesture";

// 保留系统左右边缘手势，不从这些区域捕获媒体翻页。
export const MEDIA_SWIPE_EDGE_PX = 24;
export type MediaStep = -1 | 1;
export type MediaSwipe = { start: SwipePoint; swipe: SwipeState; rejected: boolean };

export const mediaSwipePoint = (event: PointerEvent<HTMLDivElement>): SwipePoint =>
  ({ pointerId: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp });

export function beginMediaSwipe(point: SwipePoint, pointerType: string, primary: boolean, viewportWidth: number): MediaSwipe | null {
  if (pointerType !== "touch" || !primary || point.x <= MEDIA_SWIPE_EDGE_PX || point.x >= viewportWidth - MEDIA_SWIPE_EDGE_PX) return null;
  return { start: point, swipe: IDLE_SWIPE, rejected: false };
}

export function moveMediaSwipe(state: MediaSwipe, point: SwipePoint): MediaSwipe {
  if (point.pointerId !== state.start.pointerId || state.rejected) return state;
  if (state.swipe.phase !== "idle") return { ...state, swipe: moveSwipe(state.swipe, point) };
  const dx = point.x - state.start.x;
  const dy = point.y - state.start.y;
  if (Math.hypot(dx, dy) <= SWIPE_SLOP_PX) return state;
  if (Math.abs(dx) <= Math.abs(dy) * SWIPE_DIRECTION_RATIO) return { ...state, rejected: true };
  const swipe = beginSwipe(IDLE_SWIPE, state.start, dx < 0 ? "left" : "right", "touch", true);
  return { ...state, swipe: moveSwipe(swipe, point) };
}

export function finishMediaSwipe(state: MediaSwipe, point: SwipePoint): { tracked: boolean; step?: MediaStep } {
  if (point.pointerId !== state.start.pointerId) return { tracked: false };
  const { swipe } = moveMediaSwipe(state, point);
  if (swipe.phase !== "tracking") return { tracked: false };
  return { tracked: true, step: finishSwipe(swipe, point).committed ? swipe.direction === "left" ? 1 : -1 : undefined };
}

/** 封面与反馈共用。触控本身会隐式捕获，不在按钮按下时转移捕获目标。 */
export function useMediaSwipeSurface(onStep: ((step: MediaStep) => void) | undefined) {
  const gesture = useRef<MediaSwipe | null>(null);
  const suppressClick = useRef(false);
  const cancel = (event: PointerEvent<HTMLDivElement>) => {
    if (gesture.current?.start.pointerId === event.pointerId) gesture.current = null;
  };
  return onStep ? {
    onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
      suppressClick.current = false;
      gesture.current = beginMediaSwipe(mediaSwipePoint(event), event.pointerType, event.isPrimary, window.innerWidth);
    },
    onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
      if (gesture.current) gesture.current = moveMediaSwipe(gesture.current, mediaSwipePoint(event));
    },
    onPointerUp: (event: PointerEvent<HTMLDivElement>) => {
      const active = gesture.current;
      if (!active || active.start.pointerId !== event.pointerId) return;
      gesture.current = null;
      const result = finishMediaSwipe(active, mediaSwipePoint(event));
      suppressClick.current = result.tracked;
      if (result.step) onStep(result.step);
    },
    onPointerCancel: cancel,
    onLostPointerCapture: cancel,
    onClickCapture: (event: React.MouseEvent<HTMLDivElement>) => {
      if (!suppressClick.current || event.detail === 0) return;
      suppressClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  } : undefined;
}
