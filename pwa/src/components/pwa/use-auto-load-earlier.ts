import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { HistoryReadBudget } from "@/lib/pwa/history-read-budget";
import { TIMELINE_GEOMETRY_EVENT } from "@/lib/pwa/timeline-viewport-observers";
import { contentHeight, INPUT_IDLE_MS, nearTop, observeIntent, readableHeight } from "./timeline-autoload";

export { AUTO_LOAD_EARLIER_SCREENS, AUTO_LOAD_EARLIER_THRESHOLD_PX } from "./timeline-autoload";
export const EARLIER_RETRY_INTERVAL_MS = 500;
export const MAX_EARLIER_RETRIES = 3;
const INITIAL_SCREENS = 1.5;
const NEXT_ROUND_DELAY_MS = 16;

type Options = {
  listRef: RefObject<HTMLDivElement | null>;
  enabled: boolean;
  loading: boolean;
  opening: boolean;
  failed?: boolean;
  cursor?: string;
  source?: string | number;
  cachedPreview?: boolean;
  preserve?: boolean;
  earlierLocal?: boolean;
  initialBudget?: HistoryReadBudget;
  earlierAttempt?: number;
  resolvePosition?: (list: HTMLDivElement, canLoad: boolean) => "earlier" | "ready" | undefined;
  onLoad: (budget: HistoryReadBudget) => void;
};
type Request = { cursor?: string; fragments: number; attempt?: number; busy: boolean };
type Round = { budget: HistoryReadBudget; progressed: boolean; request?: Request };
type UpwardIntent = { top: number; expires: number };
type State = {
  initial: boolean;
  revealed: boolean;
  positionPending?: boolean;
  round?: Round;
  intent?: UpwardIntent;
  upward?: boolean;
  failure?: boolean;
  retries: number;
  retryAt?: number;
  settling?: boolean;
};
const freshState = (): State => ({ initial: true, revealed: false, retries: 0 });

/** 有进展才串行续轮；失败的重试额度不因预算轮次变化而重置。 */
export function useAutoLoadEarlier(options: Options) {
  const current = useRef(options);
  const state = useRef<State>(freshState());
  const timer = useRef<number | undefined>(undefined);
  const runCheck = useRef<() => void>(() => {});
  const [preparing, updatePreparing] = useState(false);
  const preparingRef = useRef(false);
  const [failed, setFailed] = useState(false);
  const setPreparing = useCallback((active: boolean) => {
    preparingRef.current = active;
    updatePreparing(active);
  }, []);
  const cancel = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
  }, []);
  const schedule = useCallback((delay: number) => {
    cancel();
    timer.current = window.setTimeout(() => { timer.current = undefined; runCheck.current(); }, Math.max(1, delay));
  }, [cancel]);

  const check = useCallback(() => {
    const o = current.current;
    const list = o.listRef.current;
    if (!list?.clientHeight) return;
    const s = state.current;
    const height = contentHeight(list);
    const viewport = readableHeight(list);
    if (s.settling || !viewport || s.initial && o.opening && height === 0) return;
    const reveal = () => {
      s.initial = false;
      if (height > 0) s.revealed = true;
      setPreparing(false);
    };
    const fail = () => {
      s.failure = true;
      s.round = undefined;
      s.retryAt = performance.now() + EARLIER_RETRY_INTERVAL_MS;
      const stopped = s.retries >= MAX_EARLIER_RETRIES;
      setFailed(stopped);
      // 首屏重试期间不先露出未定位的摘要；已在读的正文始终可见。
      if (stopped) reveal();
    };
    let round = s.round;
    if (o.loading) {
      if (round?.request) round.request.busy = true;
      return;
    }
    const request = round?.request;
    if (round && request) {
      const continuedFragment = round.budget.fragmentProgress > request.fragments && round.budget.exhausted;
      const progressed = o.cursor !== request.cursor || continuedFragment;
      const completed = progressed || o.earlierAttempt !== request.attempt || request.busy;
      if (!completed) {
        if (round.budget.remainingTime > 0) { schedule(round.budget.remainingTime); return; }
        fail();
      } else if (!continuedFragment && (o.failed || !progressed && o.enabled)) {
        fail();
      } else {
        round.request = undefined;
        round.progressed ||= progressed;
        s.failure = false;
        s.retries = 0;
        s.retryAt = undefined;
        setFailed(false);
        // 视口在父组件提交时才恢复前插锚点，不能拿写回前的 scrollTop 决定是否继续请求。
        if (s.upward && progressed && o.enabled && !s.initial && !s.positionPending) {
          s.settling = true;
          requestAnimationFrame(() => {
            if (s !== state.current) return;
            s.settling = false;
            runCheck.current();
          });
          return;
        }
      }
    }
    if (!o.enabled) {
      if (height || !o.opening) o.resolvePosition?.(list, false);
      cancel();
      s.round = undefined;
      // 离线仍可显示可信正文；重连后保留上翻需求并从已核实进度继续。
      reveal();
      return;
    }
    if (s.failure) {
      if (s.retries >= MAX_EARLIER_RETRIES) { cancel(); return; }
      const wait = (s.retryAt ?? 0) - performance.now();
      if (wait > 0) { schedule(wait); return; }
      if (s.retryAt !== undefined) s.retries += 1;
      s.failure = false;
      s.retryAt = undefined;
      s.round = undefined;
    }
    // 必须在正文已挂载且不处于忙态或失败等待时测量，不能用占位高度提前判定位置。
    s.positionPending = o.resolvePosition?.(list, true) === "earlier";
    if (s.intent && performance.now() > s.intent.expires) s.intent = undefined;
    if (s.intent && nearTop(list)) {
      s.upward = true;
      s.intent = undefined;
    }
    if (s.upward && !nearTop(list)) s.upward = false;
    if (s.initial && !s.positionPending && (o.preserve || height >= viewport * INITIAL_SCREENS)) reveal();
    const needed = s.positionPending || s.initial || height < viewport || s.upward;
    if (!needed) {
      cancel();
      s.round = undefined;
      reveal();
      return;
    }
    setPreparing(!s.revealed && (s.initial || !!s.positionPending));
    round = s.round;
    if (!round) {
      const budget = s.initial && !s.retries && o.initialBudget ? o.initialBudget : new HistoryReadBudget();
      round = s.round = { budget, progressed: s.initial && (height > 0 || budget.fragmentProgress > 0) };
    }
    const exhausted = o.earlierLocal ? round.budget.controlAdjacentExhausted : round.budget.exhausted;
    if (exhausted) {
      if (!round.progressed) { fail(); schedule(EARLIER_RETRY_INTERVAL_MS); return; }
      s.round = { budget: new HistoryReadBudget(), progressed: false };
      schedule(NEXT_ROUND_DELAY_MS);
      return;
    }
    cancel();
    round.request = { cursor: o.cursor, fragments: round.budget.fragmentProgress, attempt: o.earlierAttempt, busy: false };
    o.onLoad(round.budget);
    // 同步错误也会靠 earlierAttempt 的变化收口；未受理的请求则等新手势或本轮截止。
    schedule(round.budget.remainingTime);
  }, [cancel, schedule, setPreparing]);

  useLayoutEffect(() => {
    const previous = current.current;
    const switched = previous.source !== options.source;
    const takeover = !!previous.cachedPreview !== !!options.cachedPreview || previous.initialBudget !== options.initialBudget;
    if (switched || takeover || !previous.enabled && options.enabled) {
      cancel();
      state.current = switched ? freshState() : {
        ...state.current, initial: !state.current.revealed, settling: false, round: undefined, intent: undefined, retries: 0, failure: false, retryAt: undefined,
        // 核验后接管同一份可见正文时，保留断线打断的上翻；替换旧预览时不继承它的请求。
        upward: (!takeover || options.cachedPreview) && state.current.upward,
      };
      setFailed(false);
      setPreparing(false);
    }
    current.current = options;
    // 首次绘制前按真实正文决定是否暂缓；已展示的缓存、正文不退回骨架。
    check();
    const frame = requestAnimationFrame(check);
    return () => cancelAnimationFrame(frame);
  }, [options, check, cancel, setPreparing]);
  useLayoutEffect(() => {
    runCheck.current = check;
    return () => { runCheck.current = () => {}; cancel(); };
  }, [check, cancel]);
  useLayoutEffect(() => {
    const list = options.listRef.current;
    if (!list) return;
    let frame = 0;
    const clear = () => { state.current.intent = undefined; };
    const cleanup = observeIntent(list, (direction, repeat) => {
      const s = state.current;
      // 反向阅读立即撤销预读需求，即使本页还在路上或尚未恢复前插锚点。
      if (direction === "down") { s.upward = false; clear(); return; }
      if (current.current.loading || (repeat && !s.intent)) return;
      if (!repeat) {
        // 真正的新输入可重试失败或未受理的读取；惯性、回弹和重复键不会开新轮。
        const request = s.round?.request;
        if (s.failure || request && !request.busy && request.cursor === current.current.cursor
          && request.attempt === current.current.earlierAttempt) {
          cancel();
          s.round = undefined;
          s.failure = false;
          s.retries = 0;
          s.retryAt = undefined;
          setFailed(false);
        }
      }
      s.intent = { top: list.scrollTop, expires: performance.now() + INPUT_IDLE_MS };
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(check);
    }, clear);
    const scroll = () => {
      const intent = state.current.intent;
      if (intent && list.scrollTop < intent.top) check();
    };
    const resize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(check);
    };
    const observer = new ResizeObserver(resize);
    // 只观察外框，避免输入区同步留白时在同一轮 ResizeObserver 内循环。
    observer.observe(list, { box: "border-box" });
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
    mutation.observe(list, { childList: true, attributeFilter: ["style"] });
    list.addEventListener(TIMELINE_GEOMETRY_EVENT, resize);
    window.addEventListener("resize", resize);
    list.addEventListener("scroll", scroll, { passive: true });
    return () => {
      cleanup(); observer.disconnect(); mutation.disconnect();
      list.removeEventListener(TIMELINE_GEOMETRY_EVENT, resize);
      list.removeEventListener("scroll", scroll);
      window.removeEventListener("resize", resize);
      cancelAnimationFrame(frame);
    };
  }, [cancel, check, options.listRef, options.source]);
  return { preparing, preparingRef, failed };
}
