import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { HistoryReadBudget } from "@/lib/pwa/history-read-budget";
import { TIMELINE_GEOMETRY_EVENT } from "@/lib/pwa/timeline-viewport-observers";

export const AUTO_LOAD_EARLIER_THRESHOLD_PX = 400;
export const AUTO_LOAD_EARLIER_SCREENS = 2;
const INITIAL_SCREENS = 1.5;
const INPUT_IDLE_MS = 180;
const TOUCH_THRESHOLD_PX = 4;
const MIN_PREPEND_PROGRESS_PX = 12;

type Direction = "up" | "down";
type Options = {
  listRef: RefObject<HTMLDivElement | null>;
  enabled: boolean;
  loading: boolean;
  opening: boolean;
  cursor?: string;
  source?: string | number;
  cachedPreview?: boolean;
  preserve?: boolean;
  initialBudget?: HistoryReadBudget;
  onLoad: (budget: HistoryReadBudget) => void;
  onLoadLater?: () => void;
};
type Round = {
  budget: HistoryReadBudget;
  request?: { cursor: string | undefined; height: number; busy: boolean };
};
type Intent = { direction: Direction; top: number; expires: number };

const nearTop = (list: HTMLElement) => list.scrollTop <= Math.max(AUTO_LOAD_EARLIER_THRESHOLD_PX, list.clientHeight * AUTO_LOAD_EARLIER_SCREENS);
const nearBottom = (list: HTMLElement) => list.scrollHeight - list.scrollTop - list.clientHeight < list.clientHeight / 2;
const shortList = (list: HTMLElement) => {
  // 手动按钮本身会撑高列表，测量时扣掉它和下方间距，避免反复显隐。
  const entry = list.querySelector<HTMLElement>(":scope > .pwa-earlier[aria-busy]:not([data-floating])");
  const entryHeight = entry ? entry.getBoundingClientRect().height + parseFloat(getComputedStyle(entry).marginBottom) : 0;
  return list.scrollHeight - entryHeight <= list.clientHeight + 1;
};

function contentHeight(list: HTMLElement) {
  const rows = list.querySelectorAll<HTMLElement>(":scope > [data-viewport-row]");
  if (!rows.length) return 0;
  return rows[rows.length - 1]!.getBoundingClientRect().bottom - rows[0]!.getBoundingClientRect().top;
}

function keyDirection(event: KeyboardEvent, list: HTMLElement): Direction | undefined {
  if (event.altKey || event.metaKey || event.ctrlKey || event.defaultPrevented) return;
  if (event.target !== list && event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]")) return;
  if (["ArrowUp", "PageUp", "Home"].includes(event.key)) return "up";
  if (["ArrowDown", "PageDown", "End"].includes(event.key)) return "down";
  if (event.key === " " && event.target === list) return event.shiftKey ? "up" : "down";
}

function observeIntent(list: HTMLElement, note: (direction: Direction, repeat: boolean) => void, clear: () => void) {
  let lastWheel = -Infinity;
  let wheelDirection: Direction | undefined;
  let lastWheelTop = 0;
  let finger: { id: number; y: number; direction?: Direction } | undefined;
  const wheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.defaultPrevented || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    const direction = event.deltaY < 0 ? "up" : "down";
    const now = performance.now();
    // 持续输入可以一路从远处滚到边缘；前插后从新位置再上翻算新的一次。
    const repositioned = direction === "up" ? list.scrollTop > lastWheelTop + 1 : list.scrollTop < lastWheelTop - 1;
    note(direction, now - lastWheel <= INPUT_IDLE_MS && direction === wheelDirection && !repositioned);
    lastWheelTop = list.scrollTop;
    lastWheel = now;
    wheelDirection = direction;
  };
  const key = (event: KeyboardEvent) => {
    const direction = keyDirection(event, list);
    if (direction) note(direction, event.repeat);
  };
  const start = (event: TouchEvent) => {
    const touch = event.touches[0];
    finger = touch && event.touches.length === 1 ? { id: touch.identifier, y: touch.clientY } : undefined;
    clear();
  };
  const move = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (!finger || event.touches.length !== 1 || touch?.identifier !== finger.id) { finger = undefined; clear(); return; }
    const delta = touch.clientY - finger.y;
    if (Math.abs(delta) < TOUCH_THRESHOLD_PX) return;
    const direction = delta > 0 ? "up" : "down";
    if (!finger.direction || finger.direction === direction) note(direction, !!finger.direction);
    else clear();
    finger.direction = direction;
    finger.y = touch.clientY;
  };
  const end = () => { finger = undefined; };
  const cancel = () => { end(); clear(); };
  list.addEventListener("wheel", wheel, { passive: true });
  list.addEventListener("keydown", key);
  list.addEventListener("touchstart", start, { passive: true });
  list.addEventListener("touchmove", move, { passive: true });
  list.addEventListener("touchend", end, { passive: true });
  list.addEventListener("touchcancel", cancel, { passive: true });
  return () => {
    list.removeEventListener("wheel", wheel);
    list.removeEventListener("keydown", key);
    list.removeEventListener("touchstart", start);
    list.removeEventListener("touchmove", move);
    list.removeEventListener("touchend", end);
    list.removeEventListener("touchcancel", cancel);
  };
}

/** 首屏与主动续读是两个阶段：只有首屏可隐藏正文，定位滚动不能开启新的读取轮。 */
export function useAutoLoadEarlier(options: Options) {
  const current = useRef(options);
  const state = useRef<{ initial: boolean; round?: Round; intent?: Intent }>({ initial: true });
  const [preparing, updatePreparing] = useState(false);
  const preparingRef = useRef(false);
  const setPreparing = useCallback((active: boolean) => {
    preparingRef.current = active;
    updatePreparing(active);
  }, []);
  const [manual, setManual] = useState(false);
  const [stalled, setStalled] = useState(false);
  const stalledRef = useRef(false);

  const check = useCallback((initialOnly = false) => {
    const { listRef, enabled, opening, loading, cursor, preserve, initialBudget, onLoad, onLoadLater } = current.current;
    const list = listRef.current;
    if (!list?.clientHeight) return;
    const s = state.current;
    const finish = (fallback = true) => {
      s.initial = false;
      s.round = undefined;
      setPreparing(false);
      setManual(fallback && enabled && shortList(list));
    };
    // 空列表先挂载，同一来源随后才会进入 loading 并交付首批。没有正文时保留首次测量机会。
    if (s.initial && opening && !enabled && !s.round) return;
    if (s.initial && (preserve || !enabled || contentHeight(list) >= list.clientHeight * INITIAL_SCREENS)) {
      finish(!!preserve);
    }
    if (initialOnly && !s.initial) {
      if (s.round?.request && loading) s.round.request.busy = true;
      return;
    }

    if (s.intent && performance.now() > s.intent.expires) s.intent = undefined;
    const intent = s.intent;
    if (!s.initial && !loading && intent) {
      if (intent.direction === "down" && nearBottom(list)) {
        s.intent = undefined;
        s.round = undefined;
        onLoadLater?.();
      } else if (intent.direction === "up" && enabled && !stalledRef.current && nearTop(list) && !shortList(list)) {
        s.intent = undefined;
        s.round ??= { budget: new HistoryReadBudget() };
      }
    }
    if (!s.initial && !s.round) {
      setManual(enabled && !loading && !stalledRef.current && shortList(list));
      return;
    }
    if (!enabled || stalledRef.current) { finish(); return; }
    const round: Round = s.round ??= { budget: initialBudget ?? new HistoryReadBudget() };
    const height = contentHeight(list);
    if (round.budget.remainingTime <= 0) { finish(); return; }
    if (s.initial) setPreparing(true);
    if (loading) {
      if (round.request) round.request.busy = true;
      return;
    }
    if (round.budget.exhausted || !s.initial && !nearTop(list)) { finish(); return; }
    const previous = round.request;
    if (previous && cursor === previous.cursor) {
      if (previous.busy) {
        stalledRef.current = true;
        setStalled(true);
        s.intent = undefined;
        finish(false);
      }
      return;
    }
    if (previous && !s.initial && height - previous.height < MIN_PREPEND_PROGRESS_PX) { finish(); return; }
    round.request = { cursor, height, busy: false };
    setManual(false);
    onLoad(round.budget);
  }, [setPreparing]);

  useLayoutEffect(() => {
    const switched = current.current.source !== options.source;
    const previewChanged = !!current.current.cachedPreview !== !!options.cachedPreview;
    if (!switched && !previewChanged && current.current.initialBudget === options.initialBudget) return;
    // 缓存预览与已核实的历史共享首屏预算，但接管后的定位滚动不能续用旧手势和翻页轮。
    state.current = { initial: switched || state.current.initial };
    stalledRef.current = false;
    setStalled(false);
    setPreparing(false);
    setManual(false);
  }, [options.source, options.cachedPreview, options.initialBudget, setPreparing]);
  useLayoutEffect(() => {
    current.current = options;
    // 首次绘制前必须按已挂载列表的真实高度决定是否暂缓展示。
    check(true);
    const frame = requestAnimationFrame(() => check());
    return () => cancelAnimationFrame(frame);
  });
  useLayoutEffect(() => {
    const list = options.listRef.current;
    if (!list) return;
    let frame = 0;
    const clear = () => { state.current.intent = undefined; };
    const cleanup = observeIntent(list, (direction, repeat) => {
      // 同一串输入只延长还未到达边缘的意图，不能为已消费的意图重新分配预算。
      if (repeat && state.current.intent?.direction !== direction) return;
      if (state.current.initial || current.current.loading) return;
      // 重连准备期间上层可能不受理翻页。只有新手势才能重开未进入忙态、游标也未推进的轮次。
      const request = state.current.round?.request;
      if (!repeat && direction === "up" && request && !request.busy && request.cursor === current.current.cursor) {
        state.current.round = undefined;
      }
      state.current.intent = { direction, top: list.scrollTop, expires: performance.now() + INPUT_IDLE_MS };
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => check());
    }, clear);
    const scroll = () => {
      const intent = state.current.intent;
      if (!intent) return;
      const delta = list.scrollTop - intent.top;
      if (intent.direction === "up" ? delta < 0 : delta > 0) check();
    };
    // 视口变化只需重算短列表的继续入口。首屏按每次提交后的实际高度判断。
    const resize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => check());
    };
    const observer = new ResizeObserver(resize);
    // 输入区观察器会同步写回列表底部留白；与视口协调器一样只观察外框，避免同轮内容框再次变化。
    observer.observe(list, { box: "border-box" });
    // 过程组展开、折叠时只有内容行改变高度，滚动容器的尺寸可能不变。
    const observeRow = (node: Node) => {
      if (node instanceof HTMLElement && node.hasAttribute("data-viewport-row")) observer.observe(node);
    };
    list.childNodes.forEach(observeRow);
    const mutation = new MutationObserver(changes => {
      for (const change of changes) {
        change.removedNodes.forEach(node => { if (node instanceof HTMLElement) observer.unobserve(node); });
        change.addedNodes.forEach(observeRow);
      }
      resize();
    });
    // 外框不变时，底部留白由列表行内样式同步，顶部通知和密度变化由视口几何事件报告。
    mutation.observe(list, { childList: true, attributeFilter: ["style"] });
    list.addEventListener(TIMELINE_GEOMETRY_EVENT, resize);
    window.addEventListener("resize", resize);
    list.addEventListener("scroll", scroll, { passive: true });
    return () => {
      cleanup();
      observer.disconnect();
      mutation.disconnect();
      list.removeEventListener(TIMELINE_GEOMETRY_EVENT, resize);
      list.removeEventListener("scroll", scroll);
      window.removeEventListener("resize", resize);
      cancelAnimationFrame(frame);
    };
  }, [check, options.listRef, options.source]);
  useLayoutEffect(() => {
    const round = state.current.round;
    if (!round) return;
    const timeout = window.setTimeout(() => check(), Math.max(0, Math.ceil(round.budget.remainingTime)));
    return () => window.clearTimeout(timeout);
  });

  const load = () => {
    if (current.current.loading) return;
    const budget = new HistoryReadBudget();
    const list = options.listRef.current;
    state.current = { initial: false, intent: undefined, round: { budget, request: { cursor: options.cursor, height: list ? contentHeight(list) : 0, busy: false } } };
    stalledRef.current = false;
    setStalled(false);
    setPreparing(false);
    setManual(false);
    options.onLoad(budget);
  };
  return { load, preparing, preparingRef, manual, stalled };
}
