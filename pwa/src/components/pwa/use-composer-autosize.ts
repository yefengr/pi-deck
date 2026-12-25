import { useCallback, useLayoutEffect, type RefObject } from "react";
import { TIMELINE_GEOMETRY_EVENT } from "@/lib/pwa/use-timeline-viewport";
import { ownSendFooterChrome, stageOwnSendInputSize } from "@/lib/pwa/own-send-transition";
import { effectiveFooterHeight } from "@/lib/pwa/chat-footer-space";
import { usePwaTextSize } from "./use-pwa-text-size";
import { measureReference } from './composer-reference';

const MAX_VISUAL_LINES = 6;
const MIN_INPUT_HEIGHT = 44;
const COMPACT_READING_PADDING = 8;
const LAYOUT_EPSILON = 1;
const pixels = (value: string) => Number.parseFloat(value) || 0;

function inputMetrics(input: HTMLTextAreaElement) {
  const style = getComputedStyle(input);
  return {
    padding: pixels(style.paddingTop) + pixels(style.paddingBottom),
    border: pixels(style.borderTopWidth) + pixels(style.borderBottomWidth),
    lineHeight: pixels(style.lineHeight),
  };
}

function availableInputHeight(input: HTMLTextAreaElement, sixLines: number, minimum: number) {
  const main = input.closest<HTMLElement>(".pwa-main");
  const list = main?.querySelector<HTMLElement>(".pwa-message-list");
  const footer = input.closest<HTMLElement>(".pwa-chat-footer");
  if (!main || !list || !footer) return sixLines;

  const listStyle = getComputedStyle(list);
  const bodyLine = pixels(listStyle.getPropertyValue("--pwa-text-body")) * pixels(listStyle.getPropertyValue("--pwa-leading-body"));
  const latest = footer.querySelector<HTMLElement>(".pwa-message-actions");
  const latestHeight = latest?.getBoundingClientRect().height ?? 0;
  // 局部错误浮在列表顶部、不改变列表位置，它占用的顶部留白同样要从阅读空间中扣除。
  const topNotices = pixels(listStyle.getPropertyValue("--pwa-top-notices-space"));
  const compactReadingSpace = Math.ceil(bodyLine + 2 * COMPACT_READING_PADDING + latestHeight + topNotices);
  const normalReadingSpace = bodyLine + pixels(listStyle.getPropertyValue("--pwa-timeline-pad-top")) + pixels(listStyle.getPropertyValue("--pwa-timeline-pad-bottom")) + latestHeight + topNotices;
  // 附件与队列计入固定预算；临时面板只覆盖消息，不挤占草稿可用高度。发送分支已按同一口径扣除面板。
  const footerChrome = ownSendFooterChrome(input) ?? effectiveFooterHeight(footer) - input.getBoundingClientRect().height;
  const space = main.getBoundingClientRect().bottom - list.getBoundingClientRect().top - footerChrome;
  const compact = space - sixLines < normalReadingSpace;
  const available = space - (compact ? compactReadingSpace : normalReadingSpace);
  const budget = available < minimum - LAYOUT_EPSILON ? "conflict" : compact ? "constrained" : null;
  if (budget) main.dataset.composerBudget = budget;
  else delete main.dataset.composerBudget;
  return Math.max(minimum, Math.min(sixLines, available));
}

function contentHeight(input: HTMLTextAreaElement) {
  // 不能把真实 textarea 临时归零：消息区会瞬间变高，浏览器钳制 scrollTop 后会被误判为用户回看。
  const measure = input.cloneNode() as HTMLTextAreaElement;
  measure.removeAttribute("id");
  measure.removeAttribute("name");
  measure.setAttribute("aria-hidden", "true");
  measure.inert = true;
  measure.value = input.value;
  Object.assign(measure.style, {
    position: "absolute", visibility: "hidden", pointerEvents: "none", top: "0", left: "0",
    width: `${input.getBoundingClientRect().width}px`, height: "0", minHeight: "0", maxHeight: "none", overflowY: "hidden",
  });
  input.parentElement!.append(measure);
  const height = measure.scrollHeight;
  measure.remove();
  return height;
}

/** 按实际视觉行增长；读高度不写 scrollTop，由 useTimelineViewport 维持贴底或阅读锚点。 */
export function useComposerAutosize(inputRef: RefObject<HTMLTextAreaElement | null>, value: string, invocation?: string) {
  const { textSize } = usePwaTextSize();
  const resize = useCallback(() => {
    const input = inputRef.current;
    if (!input || input.getBoundingClientRect().width === 0) return;
    measureReference(input);
    const { border, lineHeight, padding } = inputMetrics(input);
    const minimum = Math.max(MIN_INPUT_HEIGHT, lineHeight + padding + border);
    const sixLines = MAX_VISUAL_LINES * lineHeight + padding + border;
    const main = input.closest<HTMLElement>(".pwa-main");
    const hadBudget = main?.hasAttribute("data-composer-budget") ?? false;
    const maximum = availableInputHeight(input, sixLines, minimum);
    const needed = contentHeight(input) + border;
    const height = Math.max(minimum, Math.min(needed, maximum));
    const overflow = needed > height + LAYOUT_EPSILON ? "auto" : "hidden";
    if (!stageOwnSendInputSize(input, { height, maximum, overflow })) {
      input.style.maxHeight = `${maximum}px`;
      input.style.height = `${height}px`;
      input.style.overflowY = overflow;
    }
    // 先提交新尺寸再通知：同步几何回调可能完成过渡，不能让它消费上一轮测量。
    if (hadBudget !== (main?.hasAttribute("data-composer-budget") ?? false)) {
      main?.querySelector(".pwa-message-list")?.dispatchEvent(new Event(TIMELINE_GEOMETRY_EVENT));
    }
  }, [inputRef]);

  // 草稿和字号变化立即测量；附件、队列和外层空间变化由 ResizeObserver 合并处理。
  useLayoutEffect(() => { resize(); }, [resize, value, textSize, invocation]);
  // 系统字体、字号或字形回退会改变长调用名的宽度，但输入框外尺寸可能完全不变。
  useLayoutEffect(() => {
    if (!invocation) return;
    const measure = inputRef.current?.closest('.pwa-draft-editor')?.querySelector('.pwa-draft-measure');
    if (!measure) return;
    const observer = new ResizeObserver(resize);
    observer.observe(measure);
    return () => observer.disconnect();
  }, [inputRef, invocation, resize]);
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    let frame = 0;
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; resize(); });
    };
    const observer = new ResizeObserver(schedule);
    const main = input.closest<HTMLElement>(".pwa-main");
    const footer = input.closest<HTMLElement>(".pwa-chat-footer");
    // 标题区变高只改变工作区剩余高度；局部错误浮在列表上，只改变提示区自身尺寸。两者都不改变主区、footer 与输入区，需一并观察。
    const body = input.closest<HTMLElement>(".pwa-workspace-body");
    const notices = main?.querySelector<HTMLElement>(".pwa-main-notices");
    for (const element of [input, main, footer, body, notices]) if (element) observer.observe(element);
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      if (main) delete main.dataset.composerBudget;
    };
  }, [inputRef, resize]);
}
