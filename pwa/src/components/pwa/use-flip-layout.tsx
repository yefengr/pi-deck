import { Component, useCallback, useLayoutEffect, useRef, type ReactElement, type RefObject } from "react";
import { pwaContentEasing, pwaMotionShiftDisabled, usePwaMotionDuration } from "./use-pwa-motion";

/** 参与补位的元素标记；值为条目标识。脱离布局的离开项（data-detached）不参与。 */
export const FLIP_KEY_ATTRIBUTE = "data-flip-key";
const FLIP_ITEMS = `[${FLIP_KEY_ATTRIBUTE}]`;
/** 小于半像素的差异是亚像素取整，不播放。 */
const FLIP_MIN_DELTA_PX = 0.5;

type Point = { x: number; y: number };
type Snapshot = { keys: string; boxes: Map<string, Point>; fades: Map<string, { node: HTMLElement; rect: DOMRect; opacity: string }>; top: number };

const flipItems = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(FLIP_ITEMS)].filter((item) => item.dataset.detached === undefined);
const flipKeys = (items: HTMLElement[]) => items.map((item) => item.getAttribute(FLIP_KEY_ATTRIBUTE)).join("\n");

/**
 * 在 React 改动 DOM 之前取旧位置。函数组件没有变更前的入口，只有类组件的 getSnapshotBeforeUpdate 在同一次提交的
 * 全部 DOM 变更之前执行；它随所在列表组件的每次渲染更新，本身不渲染任何内容。
 */
class FlipCapture extends Component<{ capture: () => void }> {
  getSnapshotBeforeUpdate() {
    this.props.capture();
    return null;
  }
  // React 要求与 getSnapshotBeforeUpdate 成对定义。
  componentDidUpdate() {}
  render() { return null; }
}

/**
 * 短列表增删时其余项平滑补位（DESIGN「输入区内的增减」）：每次提交在 DOM 变更前记下带 data-flip-key 的元素此刻的
 * 视口位置，变更后条目集合有变化时以位移动画从旧位置滑到新位置（reorder、内容曲线）。旧位置取自变更前的那一刻，
 * 列表被周围布局带着移动（展开动画、键盘、滚动）也不会过期；在途的补位按当前绘制位置接续。条目不变的提交不播放，
 * 避免折叠展开、流式重渲染等其他布局变化被当成补位。edge 用于贴着下沿向上长的面板（排队抽屉）：
 * 上沿随之过渡，收缩时以上内边距、增长时以裁切从旧上沿走到新上沿。减少动态效果时一次到位。
 * 返回值须渲染在列表组件的输出中（位置不限），否则取不到旧位置、不播放。
 */
export function useFlipLayout(rootRef: RefObject<HTMLElement | null>, { edge = false, shouldCapture, reset, lift }: { edge?: boolean; shouldCapture?: () => boolean; reset?: boolean; lift?: (key: string) => boolean } = {}): ReactElement {
  const duration = usePwaMotionDuration("--pwa-duration-reorder");
  const beforeRef = useRef<Snapshot | null>(null);
  const runningRef = useRef(new Map<Element, Animation>());
  const edgeRef = useRef<Animation | null>(null);
  const ghosts = useRef(new Map<string, { node: HTMLElement; animation: Animation }>());

  const cancel = useCallback(() => {
    runningRef.current.forEach((animation) => animation.cancel());
    runningRef.current.clear();
    edgeRef.current?.cancel();
    for (const { node, animation } of ghosts.current.values()) { animation.cancel(); node.remove(); }
    ghosts.current.clear();
  }, []);
  const capture = useCallback(() => {
    if (reset) cancel();
    const root = rootRef.current;
    if (!root || shouldCapture?.() === false) { beforeRef.current = null; return; }
    const items = flipItems(root);
    const boxes = new Map<string, Point>();
    const fades: Snapshot["fades"] = new Map();
    for (const item of items) {
      const rect = item.getBoundingClientRect();
      const key = item.getAttribute(FLIP_KEY_ATTRIBUTE) ?? "";
      boxes.set(key, { x: rect.left, y: rect.top });
      if (item.hasAttribute("data-flip-fade")) fades.set(key, { node: item.cloneNode(true) as HTMLElement, rect, opacity: getComputedStyle(item).opacity });
    }
    beforeRef.current = { keys: flipKeys(items), boxes, fades, top: root.getBoundingClientRect().top };
  }, [rootRef, shouldCapture, reset, cancel]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    const before = beforeRef.current;
    beforeRef.current = null;
    if (!root || !before || typeof root.animate !== "function") return;
    const items = flipItems(root);
    if (before.keys === flipKeys(items)) return;
    const noShift = pwaMotionShiftDisabled(root);
    const running = runningRef.current;
    const easing = pwaContentEasing(root);
    const visible = new Set(items.map(item => item.getAttribute(FLIP_KEY_ATTRIBUTE)));
    const fadingOut = ghosts.current;
    const rootRect = root.getBoundingClientRect();
    for (const [key, { node, rect, opacity }] of before.fades) {
      if (visible.has(key) || rect.bottom < rootRect.top || rect.top >= rootRect.bottom) continue;
      // 只有视觉组头留在原位淡出；没有 id、交互、读屏内容或布局占位。
      node.removeAttribute(FLIP_KEY_ATTRIBUTE);
      node.removeAttribute("id");
      node.setAttribute("data-flip-ghost", "");
      node.setAttribute("aria-hidden", "true");
      node.setAttribute("inert", "");
      Object.assign(node.style, { left: `${rect.left - rootRect.left + root.scrollLeft - root.clientLeft}px`,
        top: `${rect.top - rootRect.top + root.scrollTop - root.clientTop}px`, width: `${rect.width}px` });
      root.append(node);
      const animation = node.animate([{ opacity }, { opacity: 0 }], { duration, easing });
      if (reset !== undefined) {
        const previous = fadingOut.get(key);
        previous?.animation.cancel();
        previous?.node.remove();
      }
      fadingOut.set(key, { node, animation });
      animation.onfinish = () => { node.remove(); if (fadingOut.get(key)?.node === node) fadingOut.delete(key); };
    }
    if (noShift && !before.fades.size && !items.some(item => item.hasAttribute("data-flip-fade"))) return;
    // 旧位置已含在途补位的位移；先撤销旧动画，再统一量新布局，避免逐项读写交错。
    items.forEach((item) => { running.get(item)?.cancel(); running.delete(item); });
    edgeRef.current?.cancel();
    edgeRef.current = null;
    const rects = items.map((item) => item.getBoundingClientRect());
    const top = root.getBoundingClientRect().top;
    items.forEach((item, index) => {
      const key = item.getAttribute(FLIP_KEY_ATTRIBUTE) ?? "";
      const start = before.boxes.get(key);
      let frames: Keyframe[];
      if (!start) {
        if (!item.hasAttribute("data-flip-fade")) return;
        const ghost = fadingOut.get(key);
        const opacity = ghost ? getComputedStyle(ghost.node).opacity : 0;
        ghost?.animation.cancel();
        ghost?.node.remove();
        fadingOut.delete(key);
        frames = [{ opacity }, { opacity: 1 }];
      } else {
        if (noShift) return;
        const dx = start.x - rects[index].left;
        const dy = start.y - rects[index].top;
        if (Math.abs(dx) < FLIP_MIN_DELTA_PX && Math.abs(dy) < FLIP_MIN_DELTA_PX) return;
        // 主动跨组的行经过其他行和标题时必须遮住底下的文字；结束和中断均由 WAAPI 一起撤销。
        const cover = lift?.(key) ? { position: "relative", zIndex: 1, backgroundColor: "var(--pwa-panel)" } : {};
        frames = [{ ...cover, transform: `translate(${dx}px, ${dy}px)` }, { ...cover, transform: "none" }];
      }
      const animation = item.animate(frames, { duration, easing });
      running.set(item, animation);
      animation.onfinish = () => { if (running.get(item) === animation) running.delete(item); };
    });
    const shift = top - before.top;
    if (!noShift && edge && Math.abs(shift) >= FLIP_MIN_DELTA_PX) {
      const style = getComputedStyle(root);
      // 贴下沿的面板：加回上内边距让上沿停在原处、内容不动，再收回；增长时裁掉新露出的部分再展开。
      edgeRef.current = shift > 0
        ? root.animate([{ paddingTop: `calc(${style.paddingTop} + ${shift}px)` }, { paddingTop: style.paddingTop }], { duration, easing })
        : root.animate([{ clipPath: `inset(${-shift}px 0 0 0 round ${style.borderTopLeftRadius})` }, { clipPath: `inset(0 0 0 0 round ${style.borderTopLeftRadius})` }], { duration, easing });
    }
  });

  useLayoutEffect(() => cancel, [cancel]);

  return <FlipCapture capture={capture} />;
}
