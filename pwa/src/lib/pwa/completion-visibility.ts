import type { CompletionRecord } from "@pi-air/protocol/control";
import type { TimelineEvent } from "@/lib/pi-air/protocol-v2/schema";
import { chatFooterOf } from "./chat-footer-space";
import { projectTimeline } from "./timeline-presentation";

type RunEnd = Extract<TimelineEvent, { kind: "run_end" }>;
type RunRecord = Extract<CompletionRecord, { kind: "run" }>;

function hasVisibleStyle(row: HTMLElement): boolean {
  if (getComputedStyle(row).visibility !== "visible") return false;
  if (typeof row.checkVisibility === "function") return row.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  // 较早的 iOS 没有 checkVisibility；透明的祖先也会让命中测试仍然可命中却看不到结果。
  for (let node: HTMLElement | null = row; node; node = node.parentElement) {
    if (getComputedStyle(node).opacity === "0") return false;
  }
  return true;
}

export function visibleCompletionElement(row: HTMLElement, list: HTMLDivElement | null): boolean {
  if (!row.isConnected || row.closest("[hidden], [aria-hidden='true'], [inert], [data-preparing]") || !hasVisibleStyle(row)) return false;
  const withinList = list?.contains(row) ? list : null;
  const listBounds = withinList?.getBoundingClientRect();
  const view = window.visualViewport;
  const box = row.getBoundingClientRect();
  const top = Math.max(listBounds?.top ?? box.top, box.top, view?.offsetTop ?? 0);
  const bottom = Math.min(listBounds?.bottom ?? box.bottom, box.bottom, (view?.offsetTop ?? 0) + (view?.height ?? window.innerHeight));
  const left = Math.max(listBounds?.left ?? box.left, box.left, view?.offsetLeft ?? 0);
  const right = Math.min(listBounds?.right ?? box.right, box.right, (view?.offsetLeft ?? 0) + (view?.width ?? window.innerWidth));
  if (top >= bottom || left >= right) return false;
  const x = (left + right) / 2;
  const footer = withinList && chatFooterOf(withinList)?.getBoundingClientRect();
  const visibleBottom = footer && x >= footer.left && x < footer.right && top < footer.bottom ? Math.min(bottom, footer.top) : bottom;
  if (top >= visibleBottom) return false;
  // 浮层可能盖住阅读区但不改变它的滚动几何；交叉区必须确实命中正文或标记。
  return row.contains(document.elementFromPoint(x, (top + visibleBottom) / 2));
}

export function usesStandaloneCompletionMarker(record: CompletionRecord): boolean {
  return record.kind === "fault" || record.empty && record.status === "complete";
}

export function matchingCompletionEnd(events: readonly TimelineEvent[], record: RunRecord): RunEnd | undefined {
  // 过程结束标记按组投影到 DOM；同组出现更新的结束时不能用它证明旧终态。
  const end = events.findLast((event): event is RunEnd => event.kind === "run_end"
    && event.group_id === record.group_id && event.session_id === record.session_id);
  return end?.event_id === record.result_id && end.status === record.status ? end : undefined;
}

export function replySelectors(events: readonly TimelineEvent[], end: RunEnd): string[] {
  const turn = CSS.escape(end.group_id);
  const completionSelector = `[data-viewport-completion=${turn}]`;
  const endIndex = events.indexOf(end);
  // 即使失败行在缺口另一侧，也不能把这轮中断当成一般正文结束。
  const interruptedAfterFailure = end.status === "interrupted" && events.some((event, index) =>
    index < endIndex && event.kind === "provider_error" && event.group_id === end.group_id);
  let nextSeq = end.event_seq;
  let hasProcess = false;
  for (let i = endIndex - 1; i >= 0; i--) {
    const event = events[i]!;
    if (nextSeq !== undefined && event.event_seq !== nextSeq - 1) return [];
    nextSeq = event.event_seq;
    if (event.kind === "run_end") break;
    if (event.group_id !== end.group_id) continue;
    if (event.kind === "provider_error") {
      // 失败必须能从正式结束连续回溯到对应尝试，不以早先正文或错误代替。
      if (end.status === "error") return end.event_seq === undefined ? [] : [`.pwa-message.provider_error[data-viewport-row=${CSS.escape(event.event_id)}]`];
      if (end.status === "interrupted") return end.event_seq === undefined ? [] : [completionSelector];
      break;
    }
    if (event.kind === "tool") hasProcess = true;
    if (event.kind !== "assistant") continue;
    if (end.status === "error") return [];
    if (interruptedAfterFailure) continue;
    const projected = projectTimeline([{ kind: "event", event }]).entries;
    const reply = projected.flatMap(entry => entry.kind === "text"
      ? [`.pwa-message.assistant:not(.partial)[data-viewport-turn=${turn}][data-viewport-row=${CSS.escape(entry.key)}]`] : []);
    if (reply.length) return reply;
    if (projected.length) hasProcess = true;
  }
  // 只有过程，没有正文时才用现有渲染的轮次结束标记。
  return hasProcess && end.status !== "error" && !interruptedAfterFailure ? [completionSelector] : [];
}
