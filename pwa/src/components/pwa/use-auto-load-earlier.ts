import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { TIMELINE_PAGE_SIZE } from "@/lib/pwa/timeline-history-loader";

export const AUTO_LOAD_EARLIER_THRESHOLD_PX = 400;
export const AUTO_LOAD_EARLIER_SCREENS = 2;
const MAX_PAGES = 2;
const MAX_RECORDS = MAX_PAGES * TIMELINE_PAGE_SIZE;
const MAX_FILL_MS = 1_500;
const REVEAL_MS = 450;
const MIN_PROGRESS_PX = 12;
const AT_TOP_PX = 24;

type AutoLoadEarlierOptions = {
  listRef: RefObject<HTMLDivElement | null>;
  enabled: boolean;
  loading: boolean;
  nearTop: boolean;
  cursor?: string;
  source?: string | number;
  reading?: boolean;
  onLoad: () => void;
};

function budget(source?: string | number) {
  return { source, pages: 0, records: 0, started: 0, height: 0, cursor: "", revealed: false, outside: false, waiting: false };
}

/** 一次进入近顶区只消费一份预算。必须滚离后再回来，或点主动入口，才开始新的翻页。 */
export function useAutoLoadEarlier(options: AutoLoadEarlierOptions) {
  const current = useRef(options);
  const state = useRef(budget(options.source));
  const [preparing, updatePreparing] = useState(false);
  // 同一次 layout effect 中先通知入场动效，DOM 属性始终由 React 单独维护。
  const preparingRef = useRef(false);
  const setPreparing = useCallback((active: boolean) => {
    preparingRef.current = active;
    updatePreparing(active);
  }, []);
  const [manual, setManual] = useState(false);
  const check = useCallback(() => {
    const { listRef, source, cursor, enabled, loading, nearTop, reading, onLoad } = current.current;
    const list = listRef.current;
    if (!list) return;
    if (source !== state.current.source) {
      state.current = budget(source);
      setPreparing(false);
      setManual(false);
    }
    const b = state.current;
    if (loading) { b.waiting = true; return; }
    const { scrollHeight, clientHeight, scrollTop } = list;
    const short = scrollHeight <= clientHeight + 1;
    const reveal = () => { b.revealed = true; setPreparing(false); };
    if (!enabled || !cursor || !clientHeight) {
      setManual(false);
      if (b.pages || cursor && !enabled) reveal();
      return;
    }
    const outside = scrollTop > Math.max(AUTO_LOAD_EARLIER_THRESHOLD_PX, clientHeight * AUTO_LOAD_EARLIER_SCREENS);
    if (!short && (!nearTop || outside)) {
      reveal();
      setManual(false);
      // 跟随状态结束首屏补页；之后第一次主动回看有独立预算，即便未离开两屏范围。
      b.outside = true;
      return;
    }
    if (b.outside) {
      b.pages = b.records = b.started = b.height = 0;
      b.outside = false;
    }
    if (b.cursor === cursor) {
      if (b.waiting || b.revealed) { reveal(); setManual(short || scrollTop <= AT_TOP_PX); }
      return;
    }
    const now = performance.now();
    // scrollHeight 在不足一屏时被浏览器钳到 clientHeight；用内容末端判断真实增高。
    const tail = list.querySelector(".pwa-bottom-sentinel");
    const height = tail ? tail.getBoundingClientRect().top - list.getBoundingClientRect().top + scrollTop : scrollHeight;
    if (b.pages && (b.pages >= MAX_PAGES || b.records + TIMELINE_PAGE_SIZE > MAX_RECORDS
      || now - b.started >= MAX_FILL_MS || height - b.height < MIN_PROGRESS_PX)) {
      reveal();
      setManual(short || scrollTop <= AT_TOP_PX);
      return;
    }
    if (!b.pages) b.started = now;
    b.pages++;
    b.records += TIMELINE_PAGE_SIZE;
    b.cursor = cursor;
    b.height = height;
    b.waiting = false;
    setManual(false);
    if (short && !b.revealed && !nearTop && !reading) {
      setPreparing(true);
    } else reveal();
    onLoad();
  }, [setPreparing]);

  useLayoutEffect(() => {
    current.current = options;
    const list = options.listRef.current;
    // 首次短列表在绘制前测量，普通近顶翻页等视口先完成定位。
    if (list && (state.current.source !== options.source || list.scrollHeight <= list.clientHeight + 1 || preparing)) check();
    const frame = requestAnimationFrame(check);
    return () => cancelAnimationFrame(frame);
  });
  useLayoutEffect(() => {
    if (!preparing) return;
    const timeout = window.setTimeout(() => {
      state.current.revealed = true;
      setPreparing(false);
      check();
    }, REVEAL_MS);
    return () => window.clearTimeout(timeout);
  }, [preparing, check, options.source, setPreparing]);
  const load = () => {
    state.current = { ...budget(options.source), revealed: true, cursor: options.cursor ?? "" };
    setManual(false);
    options.onLoad();
  };
  return { check, load, preparing, preparingRef, manual };
}
