import { createRef, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, test, vi } from "vitest";
import { readPwaMotionDuration } from "@/lib/ui/motion-duration";
import { cdp, page, userEvent } from "vitest/browser";
import { renderPwa } from "@/test/browser/render";
import { enableTouch, touchDrag, touchOrigin } from "@/test/browser/swipe";
import { timelineActionHeight } from "@/test/browser/button-height";
import { MessageList } from "./message-list";
import { toolHeaderSummary, toolInlineText } from "./tool-presentation";
import type { TimelineEvent, TimelinePartial } from "@/lib/pi-deck/protocol-v2/schema";
import { ATTACHMENT_MESSAGE_TYPE, ATTACHMENT_METADATA_TYPE, PUBLISHED_FILE_TYPE } from "@pi-deck/protocol/session";
import { TimelineRuntime, type TimelinePending, type TimelineViewItem } from "@/lib/pwa/timeline-runtime";
import { useTimelineViewport } from "@/lib/pwa/use-timeline-viewport";
import { StreamDisplayBuffer } from "@/lib/pwa/stream-display-buffer";
import { ThinkingTextParser } from "@/lib/pwa/thinking-text-parser";
import { ThinkingProcessHeading } from "./thinking-process-row";
import { THINKING_SUMMARY_WINDOW_MS } from "./use-thinking-heading";
import { WORKING_IDLE_MS } from "./use-turn-activity";

type ListProps = Parameters<typeof MessageList>[0];
const toolEvent: Extract<TimelineEvent, { kind: "tool" }> = {
  event_id: "event-1", session_id: "session-1", leaf_id: "history-1", timestamp: 0,
  group_id: "group-1", kind: "tool", tool_call_id: "tool-1", tool: "read", args: {}, truncated: false, status: "complete", result: {},
};
const unknownPending: TimelinePending = {
  kind: "pending", id: "pending-1", clientRequestId: "request-1", requestId: "request-1", text: "Retry me", createdAt: 0, delivery: "unknown_delivery",
};
const assistantEvent: Extract<TimelineEvent, { kind: "assistant" }> = {
  event_id: "answer", session_id: "session-1", leaf_id: "history-1", timestamp: 1, group_id: "group-1",
  kind: "assistant", status: "complete", blocks: [{ type: "thinking", text: "Inspecting the request." }, { type: "text", text: "**The final answer.**" }],
};
const toolPartial: Extract<TimelinePartial, { kind: "tool" }> = {
  protocol_version: 2, type: "timeline_partial", session_id: toolEvent.session_id, leaf_id: toolEvent.leaf_id,
  group_id: toolEvent.group_id, kind: "tool", partial_id: "tool:tool-1", tool_call_id: toolEvent.tool_call_id, tool: "read", args: { path: "README.md" }, status: "running",
  blocks: [{ type: "text", text: "Streaming output" }],
};
function eventItem(event: TimelineEvent): TimelineViewItem { return { kind: "event", event }; }
function runEndItem(): TimelineViewItem {
  return eventItem({ event_id: "run-end", session_id: toolEvent.session_id, leaf_id: toolEvent.leaf_id, group_id: toolEvent.group_id, timestamp: 10, kind: "run_end", status: "complete" });
}
function partialItem(partial: TimelinePartial): TimelineViewItem { return { kind: "partial", createdAt: 0, partial }; }
function toolButton(index = 0): HTMLButtonElement { return document.querySelectorAll<HTMLButtonElement>(".pwa-tool-card .pwa-tool-action")[index]!; }
function groupButton(index = 0): HTMLButtonElement { return document.querySelectorAll<HTMLButtonElement>("button.pwa-process-head")[index]!; }
/** 过程组默认收起；需要操作明细行时先展开。 */
async function expandToolGroups() {
  for (const toggle of document.querySelectorAll<HTMLButtonElement>("button.pwa-process-head[aria-expanded='false']")) await userEvent.click(toggle);
}
async function closeReader(key: "escape" | "history" = "escape") {
  await expect.poll(() => window.history.state?.piDeckToolReader).toBe(true);
  if (key === "history") window.history.back();
  else await userEvent.keyboard("{Escape}");
  await expect.poll(() => document.querySelector(".pwa-tool-reader")).toBeNull();
  await expect.poll(() => window.history.state?.piDeckToolReader === true).toBe(false);
}
/** 按组内顺序读取实际展示的标题；默认收起时只查组头。 */
const rowHeadings = () => [...document.querySelectorAll<HTMLElement>(".pwa-process-group")].flatMap(group => {
  const head = group.querySelector<HTMLElement>(".pwa-process-head .pwa-process-thinking-heading");
  const rows = [...group.querySelectorAll<HTMLElement>(".pwa-thinking-process-row")];
  if (rows.length === 0) return head ? [head] : [];
  return rows.flatMap(row => {
    const heading = row.hasAttribute("data-heading-in-head") ? head : row.querySelector<HTMLElement>(".pwa-process-thinking-heading");
    return heading ? [heading] : [];
  });
});
const rowHeading = (index = 0) => rowHeadings()[index] ?? null;
const listText = () => document.querySelector(".pwa-message-list")?.textContent ?? "";
/** 时间线中除思考尾部预览外的文字：预览只显示单行尾部，其余正文仍只经 Reader 阅读。 */
const listTextOutsidePreview = () => {
  const list = document.querySelector(".pwa-message-list")?.cloneNode(true) as HTMLElement | undefined;
  list?.querySelectorAll(".pwa-thinking-tail").forEach(preview => preview.remove());
  return list?.textContent ?? "";
};
afterEach(async () => {
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await page.viewport(1280, 900);
});

async function liveList(initial: TimelineViewItem[], overrides: Partial<ListProps> = {}) {
  let setItems!: (items: TimelineViewItem[]) => void;
  let setOverrides!: (overrides: Partial<ListProps>) => void;
  function Harness() {
    const [items, update] = useState(initial);
    const [props, updateOverrides] = useState(overrides);
    setOverrides = updateOverrides;
    const listRef = useRef<HTMLDivElement>(null);
    const bottomRef = useRef<HTMLDivElement>(null);
    setItems = update;
    return <main className="pwa-main" style={{ width: "100vw", height: "100vh" }}><MessageList items={items} hasEarlier={false} listRef={listRef} bottomSentinelRef={bottomRef} onScroll={() => {}} {...props} /></main>;
  }
  const screen = await renderPwa(<Harness />);
  return { screen, update: async (items: TimelineViewItem[], nextOverrides?: Partial<ListProps>) => {
    flushSync(() => { setItems(items); if (nextOverrides !== undefined) setOverrides(nextOverrides); });
  } };
}
function renderMessageList(items: ListProps["items"], overrides: Partial<ListProps> = {}) {
  return renderPwa(<MessageList items={items} hasEarlier={false} listRef={createRef<HTMLDivElement>()} bottomSentinelRef={createRef<HTMLDivElement>()} onScroll={() => {}} onRetryFailed={() => {}} onCheckStatus={() => {}} onCancelQueued={() => {}} {...overrides} />);
}

const historyRows = (count: number) => Array.from({ length: count }, (_, index) => eventItem({
  ...assistantEvent, event_id: `body-${index}`, group_id: `body-${index}`, blocks: [{ type: "text", text: `Earlier paragraph ${index}` }],
}));
test.each(["complete", "interrupted", "error"] as const)("交付物仅在 %s 后归集，保留过程组与原轮次，前插历史不重复", async status => {
  const publication = (id: string, group = "group-1") => eventItem({
    kind: "custom", event_id: id, session_id: "session-1", leaf_id: "history-1", group_id: group, timestamp: 2, truncated: false,
    payload: { custom_type: PUBLISHED_FILE_TYPE, data: { file_name: "同名.md", mime_type: "text/markdown", byte_length: 10, tool_call_id: id } },
  });
  const finish = (group: string) => eventItem({ event_id: `end-${group}`, session_id: "session-1", leaf_id: "history-1", group_id: group, timestamp: 3, kind: "run_end", status });
  const tail = [eventItem(toolEvent), publication("file-a"), eventItem({ ...toolEvent, event_id: "tool-b", tool_call_id: "call-b" }), publication("file-b"),
    eventItem({ ...assistantEvent, blocks: [{ type: "text", text: "See [source](file.ts)" }] })];
  const { screen, update } = await liveList(tail, { running: true });
  const rows = () => [...document.querySelectorAll<HTMLElement>(".pwa-message-list > :is([data-publication-id], .pwa-process-group, .pwa-message.assistant, .pwa-turn-meta)")]
    .map(row => row.dataset.publicationId ?? row.dataset.viewportCompletion ?? (row.matches(".pwa-process-group") ? "process" : "answer"));
  const first = document.querySelector('[data-publication-id="file-a"]');
  expect(rows()).toEqual(["process", "file-a", "process", "file-b", "answer"]);
  await userEvent.click(groupButton());
  const ended = [...tail, finish("group-1")];
  const original = ["process", "process", "answer", "file-a", "file-b", "group-1"];
  await update(ended, { running: false });
  expect(rows()).toEqual(original);
  expect(groupButton().getAttribute("aria-expanded")).toBe("true");
  expect(document.querySelector('[data-publication-id="file-a"]')).toBe(first);
  const continued = [...ended, publication("file-c", "next"), finish("next")];
  await update(continued);
  expect(rows()).toEqual([...original, "file-c", "next"]);
  await screen.unmount();
  // 历史首屏只有后半轮，补入更早页，模拟重连重投相同事件集合。
  const history = await liveList(continued.slice(3), { isLive: false, hasEarlier: true });
  expect(rows()).toEqual(["answer", "file-b", "group-1", "file-c", "next"]);
  await history.update(continued, { isLive: false });
  await history.update([...continued], { isLive: true });
  expect(rows()).toEqual([...original, "file-c", "next"]);
});

const foldedTail = [...Array.from({ length: 29 }, (_, index) => eventItem({
  ...toolEvent, event_id: `folded-${index}`, tool_call_id: `folded-${index}`,
})), runEndItem()];

test.each(["wheel", "touch"])("enlarging the viewport auto-fills short history without waiting for %s", async input => {
  await page.viewport(390, 350);
  if (input === "touch") await enableTouch();
  const onLoadEarlier = vi.fn();
  await liveList(historyRows(12), { cachedPreview: true, hasEarlier: true, onLoadEarlier });
  const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
  expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
  expect(onLoadEarlier).not.toHaveBeenCalled();
  await page.viewport(1440, 1200);
  await expect.poll(() => onLoadEarlier.mock.calls.length).toBe(1);
  expect(list.scrollHeight).toBe(list.clientHeight);
  if (input === "touch") await touchDrag(touchOrigin(list), 0, 60);
  else list.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
  for (let frame = 0; frame < 6; frame++) {
    await new Promise(resolve => requestAnimationFrame(resolve));
    expect(list.querySelector(".pwa-earlier button, .pwa-earlier-button")).toBeNull();
  }
});

test("collapsing a process group auto-fills only when the visible body becomes short", async () => {
  await page.viewport(390, 500);
  const onLoadEarlier = vi.fn();
  const { update } = await liveList(foldedTail, { hasEarlier: false });
  const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
  await userEvent.click(groupButton());
  await expect.poll(() => list.querySelector("[data-viewport-row]")!.getBoundingClientRect().height).toBeGreaterThan(list.clientHeight);
  await update(foldedTail, { cachedPreview: true, hasEarlier: true, onLoadEarlier });
  expect(onLoadEarlier).not.toHaveBeenCalled();
  await userEvent.click(groupButton());
  await expect.poll(() => onLoadEarlier.mock.calls.length).toBe(1);
  expect(list.querySelector(".pwa-earlier-button")).toBeNull();
});

test("a scrollable history never exposes a manual fallback at zero after a folded prepend", async () => {
  await page.viewport(390, 600);
  const onLoadEarlier = vi.fn();
  const settings = { hasEarlier: true, onLoadEarlier };
  const items = [...foldedTail, ...historyRows(70)];
  const { update } = await liveList(items, settings);
  const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
  expect(list.scrollHeight).toBeGreaterThan(list.clientHeight * 2);
  list.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
  await expect.poll(() => onLoadEarlier.mock.calls.length).toBe(1);
  await update(items, { ...settings, loadingEarlier: true });
  await update([eventItem(toolEvent), ...items], settings);
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  expect(list.scrollTop).toBe(0);
  expect(list.querySelector(".pwa-earlier-button")).toBeNull();
  await expect.poll(() => onLoadEarlier.mock.calls.length).toBe(2);
});

test.each([100, 750, 1200])("folded history waits for the first screen at %ims", async delay => {
  await page.viewport(390, 600);
  const settings = { hasEarlier: true, onLoadEarlier: vi.fn(), autoLoadEarlier: false };
  const { update } = await liveList(foldedTail, settings);
  const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
  expect(settings.onLoadEarlier).toHaveBeenCalledTimes(1);
  await update(foldedTail, { ...settings, loadingEarlier: true });
  const frames = [];
  const start = performance.now();
  while (performance.now() - start < delay) {
    await new Promise(resolve => requestAnimationFrame(resolve));
    frames.push({ visible: getComputedStyle(groupButton()).visibility === "visible", y: groupButton().getBoundingClientRect().top, skeleton: !!list.querySelector(".pwa-skeleton") });
  }
  await update([...historyRows(70), ...foldedTail], { hasEarlier: false });
  list.scrollTop = list.scrollHeight;
  const y = groupButton().getBoundingClientRect().top;
  for (let index = 0; index < 4; index++) {
    await new Promise(resolve => requestAnimationFrame(resolve));
    expect(groupButton().getBoundingClientRect().top).toBeCloseTo(y, 0);
  }
  expect(getComputedStyle(groupButton()).visibility).toBe("visible");
  expect(frames.find(frame => frame.visible), `final y=${groupButton().getBoundingClientRect().top}`).toBeUndefined();
  expect(frames.some(frame => frame.skeleton)).toBe(delay > 100);
});

test.each([false, true])("first records arrive asynchronously on the same source (cached: %s)", async cachedPreview => {
  const onLoadEarlier = vi.fn();
  const settings = { sourceKey: "open", hasEarlier: false, onLoadEarlier };
  const { update } = await liveList([], settings);
  await new Promise(resolve => requestAnimationFrame(resolve));
  await update([], { ...settings, loading: true, skeletonVisible: true });
  expect(onLoadEarlier).not.toHaveBeenCalled();
  await update(foldedTail, { ...settings, hasEarlier: true, cachedPreview });
  expect(getComputedStyle(groupButton()).visibility).toBe(cachedPreview ? "visible" : "hidden");
  expect(onLoadEarlier).toHaveBeenCalledOnce();
});

test.each([true, false])("existing content remains visible during verification (cached: %s)", async cachedPreview => {
  const onLoadEarlier = vi.fn();
  const settings = { hasEarlier: true, onLoadEarlier, cachedPreview, autoLoadEarlier: true };
  const { update } = await liveList(foldedTail, { ...settings, loadingEarlier: true });
  expect(getComputedStyle(groupButton()).visibility).toBe("visible");
  await update(foldedTail, { ...settings, cachedPreview: false });
  await new Promise(resolve => requestAnimationFrame(resolve));
  expect(getComputedStyle(groupButton()).visibility).toBe("visible");
  expect(onLoadEarlier).toHaveBeenCalledOnce();
});

test("neither position restoration nor downward input pages history", async () => {
  const items = historyRows(70);
  const onLoadEarlier = vi.fn();
  await liveList(items, { hasEarlier: true, onLoadEarlier });
  const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
  expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
  for (const top of [list.scrollHeight, 0, list.scrollHeight]) {
    list.scrollTop = top;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }
  expect(onLoadEarlier).not.toHaveBeenCalled();
  list.dispatchEvent(new WheelEvent("wheel", { deltaY: 120 }));
  list.dispatchEvent(new KeyboardEvent("keydown", { key: "End" }));
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  expect(onLoadEarlier).not.toHaveBeenCalled();
  expect(list.querySelector(".pwa-earlier button")).toBeNull();
});

test("keyboard paging preserves focus during retry and returns it to the list at the start", async () => {
  const items = historyRows(70);
  const onLoadEarlier = vi.fn();
  const settings = { hasEarlier: true, onLoadEarlier };
  const { update } = await liveList(items, settings);
  const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
  const y = list.querySelector("[data-viewport-row]")!.getBoundingClientRect().top;
  list.focus();
  await userEvent.keyboard("{Tab}");
  expect(document.activeElement?.closest(".pwa-earlier")).toBeNull();
  list.focus();
  await userEvent.keyboard("{PageUp}");
  await expect.poll(() => onLoadEarlier.mock.calls.length).toBe(1);
  await update(items, { ...settings, loadingEarlier: true });
  await update(items, { ...settings, loadEarlierFailed: true });
  expect(document.activeElement).toBe(list);
  expect(list.querySelector("[data-viewport-row]")!.getBoundingClientRect().top).toBe(y);
  expect(list.querySelector(".pwa-earlier-button")).toBeNull();
  await expect.poll(() => onLoadEarlier.mock.calls.length).toBe(2);
  await update(items, { hasEarlier: false });
  expect(document.activeElement).toBe(list);
});

test("all message row consumers declare distinct semantic viewport identities", async () => {
  const user: TimelineEvent = {
    event_id: "user", message_id: "user", session_id: "session-1", leaf_id: "history-1", group_id: "user", timestamp: 0,
    kind: "user", origin: "pwa", sender_ref: "self", status: "committed", delivery: "normal", blocks: [{ type: "text", text: "User text" }],
  };
  const summary: TimelineEvent = { event_id: "summary", session_id: "session-1", leaf_id: "history-1", timestamp: 2, kind: "compaction", payload: "Summary", truncated: false };
  const file: TimelineEvent = { event_id: "published", session_id: "session-1", leaf_id: "history-1", group_id: "file", timestamp: 3, kind: "custom", truncated: false,
    payload: { custom_type: PUBLISHED_FILE_TYPE, data: { file_name: "report.txt", mime_type: "text/plain", byte_length: 10, tool_call_id: "publish" } },
  };
  const screen = await renderMessageList([eventItem(user), unknownPending, eventItem(assistantEvent), eventItem(toolEvent), eventItem(summary), eventItem(file)]);
  try {
    const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
    const rows = [...list.children].filter((element): element is HTMLElement => element instanceof HTMLElement && element.hasAttribute("data-viewport-row"));
    expect(rows).toHaveLength(7);
    expect(new Set(rows.map(row => row.dataset.viewportRow)).size).toBe(rows.length);
    for (const selector of [".pwa-user-row", ".pwa-message.assistant", ".pwa-process-group", ".pwa-summary-entry", ".pwa-published-file"]) {
      for (const row of list.querySelectorAll<HTMLElement>(`:scope > ${selector}`)) expect(row.dataset.viewportRow).toBeTruthy();
    }
    expect(list.querySelector(".pwa-bottom-sentinel")?.hasAttribute("data-viewport-row")).toBe(false);
    await expandToolGroups();
    const tool = list.querySelector<HTMLElement>(".pwa-tool-card")!;
    // 组内成员不是独立的顶层消息行，只由所在过程组承担视口身份。
    expect(tool.hasAttribute("data-viewport-row")).toBe(false);
    expect(tool.closest(".pwa-process-group")?.parentElement).toBe(list);
  } finally { await screen.unmount(); }
});

test.each(["body", "tool"])("prepended gaps stay before retained %s and preserve the thinking trace node", async kind => {
  const empty: TimelineEvent = { ...assistantEvent, event_id: "later-empty", blocks: [{ type: "thinking", text: "" }] };
  const middle = kind === "body" ? eventItem({ ...assistantEvent, event_id: "middle-body", blocks: [{ type: "text", text: "Visible body" }] }) : eventItem(toolEvent);
  const { update } = await liveList([middle, eventItem(empty)]);
  // 正文之后的空痕迹单独成静态行；同轮相邻的工具与空痕迹合为同一个过程组。
  const groups = () => [...document.querySelectorAll(".pwa-message-list > .pwa-process-group")];
  const trace = groups().at(-1)!;
  const row = document.querySelector(kind === "body" ? ".pwa-message.assistant" : ".pwa-process-group")!;
  expect(trace.querySelector(".pwa-process-head-static") !== null).toBe(kind === "body");
  await update([eventItem({ ...empty, event_id: "earlier-empty" }), middle, eventItem(empty)], { gapBefore: new Set(["earlier-empty"]) });
  const gap = document.querySelector(".pwa-timeline-gap")!;
  // 补齐更早的空记录不增加痕迹，也不改变已有行的身份与相对位置。
  expect(groups()).toHaveLength(1);
  expect(groups().at(-1)).toBe(trace);
  expect(document.querySelector(kind === "body" ? ".pwa-message.assistant" : ".pwa-process-group")).toBe(row);
  expect(gap.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  if (kind === "body") expect(row.compareDocumentPosition(trace) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  else expect(row).toBe(trace);
});

test("a single gap splits reverse-completed tools without reordering or duplicating notices", async () => {
  const empty: TimelineEvent = { ...assistantEvent, event_id: "later-empty", blocks: [{ type: "thinking", text: "" }] };
  const running = (id: string) => partialItem({ ...toolPartial, partial_id: `tool:${id}`, tool_call_id: id, args: { path: `${id}.ts` } });
  const complete = (id: string, timestamp: number) => eventItem({ ...toolEvent, event_id: `event-${id}`, tool_call_id: id, timestamp, args: { path: `${id}.ts` } });
  const { update } = await liveList([running("a"), running("b"), eventItem(empty)]);
  // 同轮相邻的工具与空痕迹从一开始就在同一个过程组内。
  expect(document.querySelectorAll(".pwa-process-group")).toHaveLength(1);
  await update([eventItem({ ...empty, event_id: "earlier-empty" }), complete("b", 2), complete("a", 3), eventItem(empty)], { gapBefore: new Set(["event-a"]) });
  expect(document.querySelectorAll(".pwa-process-group")).toHaveLength(2);
  expect(document.querySelectorAll(".pwa-timeline-gap")).toHaveLength(1);
  expect([...document.querySelectorAll(".pwa-message-list > .pwa-timeline-gap, .pwa-message-list > .pwa-process-group")].map(row => row.classList.contains("pwa-timeline-gap") ? "gap" : "group")).toEqual(["gap", "group", "group"]);
  // 缺口断开分组但不重复提示，空痕迹仍只保留一份。
  expect(document.querySelectorAll(".pwa-process-head-static")).toHaveLength(0);
  await expandToolGroups();
  expect([...document.querySelectorAll(".pwa-tool-card .pwa-tool-action")].map(row => row.textContent)).toEqual([expect.stringContaining("a.ts"), expect.stringContaining("b.ts")]);
});

test("paced thinking parses only new characters through the real presentation and component chain", async () => {
  const buffer = new StreamDisplayBuffer();
  const thinking: TimelinePartial = { protocol_version: 2, type: "timeline_partial", session_id: "session-1", leaf_id: "history-1", group_id: "group-1", partial_id: "answer:thinking:0", kind: "thinking", status: "delta", delta: "" };
  const original = ThinkingTextParser.prototype.read;
  let scanned = 0;
  const spy = vi.spyOn(ThinkingTextParser.prototype, "read").mockImplementation(function (this: ThinkingTextParser, text, epoch, streaming) {
    const before = this.scannedCharacters;
    const result = original.call(this, text, epoch, streaming);
    scanned += this.scannedCharacters - before;
    return result;
  });
  try {
    const { update } = await liveList(buffer.ingest([partialItem(thinking)]).items, { running: true });
    expect(rowHeading()?.textContent).toBe("Thinking…");
    const prefix = "Opening line.\n";
    const target = `${prefix}${"x".repeat(1024)}\n**Latest title**`;
    for (let length = 4; length < target.length; length += 32) {
      await update(buffer.ingest([partialItem({ ...thinking, delta: target.slice(0, length) })]).items);
      await update(buffer.advance().items);
    }
    await update(buffer.ingest([partialItem({ ...thinking, delta: target })]).items);
    while (buffer.hasPending()) await update(buffer.advance().items);
    expect(scanned).toBe(prefix.length);
    await expect.poll(() => rowHeading()?.getAttribute("title")).toBe("Opening line.");
    // 思考正文只经 Reader 阅读，默认折叠的组头不会铺开正文。
    expect(listTextOutsidePreview()).not.toContain("x".repeat(64));
    await update(buffer.snapshot());
    expect(scanned).toBe(prefix.length);
    await update(buffer.ingest([eventItem({ ...assistantEvent, blocks: [{ type: "thinking", text: target }] })]).items);
    expect(scanned).toBe(prefix.length * 2);
    expect(rowHeading()?.getAttribute("title")).toBe("Opening line.");
    await update(buffer.snapshot());
    expect(scanned).toBe(prefix.length * 2);
  } finally { spy.mockRestore(); }
});

test.each(["assistant", "thinking"] as const)("cumulative %s thinking blocks parse only new characters through the real component chain", async kind => {
  const buffer = new StreamDisplayBuffer();
  const thought: Extract<TimelinePartial, { kind: "thinking" }> = { protocol_version: 2, type: "timeline_partial", session_id: "session-1", leaf_id: "history-1", group_id: "group-1", partial_id: "answer:thinking:0", kind: "thinking", status: "delta", blocks: [{ type: "thinking", text: "" }] };
  const snapshot = (text: string): TimelineViewItem[] => buffer.ingest([partialItem({ ...thought, kind, blocks: [{ type: "thinking", text }] })]).items;
  const original = ThinkingTextParser.prototype.read;
  let scanned = 0;
  const spy = vi.spyOn(ThinkingTextParser.prototype, "read").mockImplementation(function (this: ThinkingTextParser, text, epoch, streaming) {
    const before = this.scannedCharacters;
    const result = original.call(this, text, epoch, streaming);
    scanned += this.scannedCharacters - before;
    return result;
  });
  try {
    const { update } = await liveList(snapshot(""), { running: true });
    const prefix = "**First title**\n";
    const target = `${prefix}${"x".repeat(1024)}\n**Latest title**`;
    for (let length = 4; length < target.length; length += 32) {
      await update(snapshot(target.slice(0, length)));
      await update(buffer.advance().items);
    }
    await update(snapshot(target));
    expect(scanned).toBe(prefix.length);
    await expect.poll(() => rowHeading()?.getAttribute("title")).toBe("First title");
    expect(listTextOutsidePreview()).not.toContain("x".repeat(64));
    await update(buffer.snapshot());
    expect(scanned).toBe(prefix.length);
    const replacementPrefix = "**Other opening**\n";
    const replacement = `${replacementPrefix}${"y".repeat(1024)}\n**Newest title**`;
    await update(snapshot(replacement));
    expect(scanned).toBe(prefix.length + replacementPrefix.length);
    expect(rowHeading()?.getAttribute("title")).toBe("Other opening");
    await update(buffer.ingest([eventItem({ ...assistantEvent, blocks: [{ type: "thinking", text: replacement }] })]).items);
    expect(scanned).toBe(prefix.length + replacementPrefix.length * 2);
    expect(rowHeading()?.getAttribute("title")).toBe("Other opening");
    await update(buffer.snapshot());
    expect(scanned).toBe(prefix.length + replacementPrefix.length * 2);
  } finally { spy.mockRestore(); }
});

test("mixed cumulative blocks keep multiple thinking components incremental and rebuild at boundary replacement", async () => {
  const buffer = new StreamDisplayBuffer();
  const assistant: Extract<TimelinePartial, { kind: "assistant" }> = { protocol_version: 2, type: "timeline_partial", session_id: "session-1", leaf_id: "history-1", group_id: "group-1", partial_id: "answer:assistant:0", kind: "assistant", status: "delta" };
  const snapshot = (blocks: NonNullable<typeof assistant.blocks>): TimelineViewItem[] => buffer.ingest([partialItem({ ...assistant, blocks })]).items;
  const initial: NonNullable<typeof assistant.blocks> = [{ type: "thinking", text: "**First**\n" }, { type: "text", text: "Answer" }, { type: "thinking", text: "**Second**\n" }];
  const original = ThinkingTextParser.prototype.read;
  let scanned = 0;
  const spy = vi.spyOn(ThinkingTextParser.prototype, "read").mockImplementation(function (this: ThinkingTextParser, text, epoch, streaming) {
    const before = this.scannedCharacters;
    const result = original.call(this, text, epoch, streaming);
    scanned += this.scannedCharacters - before;
    return result;
  });
  try {
    const { update } = await liveList(snapshot(initial), { running: true });
    // 后续正文出现的组按规则收起；手动展开后检查每个思考明细的增量解析。
    await expandToolGroups();
    for (let length = 32; length <= 512; length += 32) {
      await update(snapshot(initial.map(block => ({ ...block, text: `${block.text}${"x".repeat(length)}` }))));
    }
    const grown = initial.map(block => ({ ...block, text: `${block.text}${"x".repeat(512)}` }));
    const appended = [...grown, { type: "thinking" as const, text: "**Third**" }];
    await update(snapshot(appended));
    const count = initial[0]!.text.length + initial[2]!.text.length + appended.at(-1)!.text.length;
    expect(scanned).toBe(count);
    expect(rowHeadings().map(element => element.getAttribute("title"))).toEqual(["First", "Second", "Third"]);
    // joined 文本完全相同，但首块边界改变；必须展示新边界并重建保留的解析器。
    const rebounded: NonNullable<typeof assistant.blocks> = [{ type: "thinking", text: `${grown[0]!.text}\n${grown[1]!.text}` }, ...appended.slice(2)];
    await update(snapshot(rebounded));
    const newCount = count + initial[0]!.text.length + initial[2]!.text.length + appended.at(-1)!.text.length;
    expect(scanned).toBe(newCount);
    expect(rowHeadings()).toHaveLength(3);
    expect(document.querySelector(".pwa-message.assistant")).toBeNull();
    await update(buffer.snapshot());
    expect(scanned).toBe(newCount);
  } finally { spy.mockRestore(); }
});

/** 活动区与其中仅在界面静止时淡入的 Working。 */
const activitySlot = () => document.querySelector<HTMLElement>(".pwa-turn-activity");
const workingShown = () => document.querySelector<HTMLElement>(".pwa-turn-activity[data-working]");
/** 等待超过空闲阈值；只覆盖一次判定所需的时长。 */
const pastIdle = () => new Promise(resolve => setTimeout(resolve, WORKING_IDLE_MS + 200));

test.each([1280, 390])("Working appears only after the page stays still and never lives in a group head at %ipx", async width => {
  await page.viewport(width, 844);
  const live = { running: true, isLive: true };
  const question = eventItem({ ...assistantEvent, event_id: "before-output", blocks: [{ type: "text", text: "Before output" }] });
  const thinking: TimelinePartial = {
    protocol_version: 2, type: "timeline_partial", session_id: toolPartial.session_id, leaf_id: toolPartial.leaf_id,
    group_id: toolPartial.group_id, partial_id: "answer:thinking:0", kind: "thinking", status: "delta", delta: "Inspecting the request.",
  };
  const thought = eventItem({ ...assistantEvent, blocks: [{ type: "thinking", text: "Inspecting the request." }] });
  const { screen, update } = await liveList([question], live);
  const headWorking = () => document.querySelector(".pwa-process-working");
  // 活动区立即占位，Working 等界面静止后才淡入。
  expect(activitySlot()).not.toBeNull();
  expect(workingShown()).toBeNull();
  // Working 尚未显示时，槽内旋转图标也必须暂停；显隐与动画控制解耦。
  const hiddenSpinner = activitySlot()!.querySelector<SVGSVGElement>(".pwa-working-icon .pwa-spin")!;
  expect(getComputedStyle(hiddenSpinner).animationPlayState).toBe("paused");
  const slotHeight = Math.round(activitySlot()!.getBoundingClientRect().height);
  await expect.poll(workingShown).not.toBeNull();
  expect(Math.round(activitySlot()!.getBoundingClientRect().height)).toBe(slotHeight);
  await expect.poll(() => getComputedStyle(hiddenSpinner).animationPlayState).toBe("running");
  // 与过程组头同字号、同字重；运行色与图标一致，但保持正体；图标与状态文字取 6px 语义档。
  const workingStyle = getComputedStyle(activitySlot()!);
  expect(workingStyle.fontSize).toBe("16px");
  expect(workingStyle.fontWeight).toBe("600");
  expect(workingStyle.fontStyle).toBe("normal");
  const label = workingShown()!.querySelector<HTMLElement>(".pwa-turn-activity-working")!;
  const icon = label.querySelector<HTMLElement>(".pwa-working-icon")!.getBoundingClientRect();
  const spinner = label.querySelector<SVGSVGElement>(".pwa-spin")!;
  expect(getComputedStyle(spinner).color).toBe(getComputedStyle(label).color);
  const text = label.querySelector<HTMLElement>(".pwa-working-label")!.getBoundingClientRect();
  expect(Math.round(icon.width)).toBe(16);
  expect([getComputedStyle(spinner).width, getComputedStyle(spinner).height]).toEqual(["16px", "16px"]);
  expect(Math.round(text.left - icon.right)).toBe(6);
  // 新内容出现立即隐藏 Working。
  await update([question, partialItem(thinking)]);
  expect(workingShown()).toBeNull();
  await expect.element(screen.getByText("Inspecting the request.")).toBeVisible();
  expect(document.querySelector(".pwa-process-head .pwa-process-status-running")).not.toBeNull();
  // 默认收起时思考只占组头，不挂载预览与明细。
  expect(groupButton().getAttribute("aria-expanded")).toBe("false");
  expect(document.querySelector(".pwa-process-details")).toBeNull();
  // 思考灯泡是静态图标；内容停滞后仍由 Working 兜底，且不挂到组头。
  await expect.poll(workingShown).not.toBeNull();
  expect(headWorking()).toBeNull();
  await update([question, thought, partialItem(toolPartial)]);
  expect(document.querySelectorAll(".pwa-process-group")).toHaveLength(1);
  expect(document.querySelector(".pwa-process-details")).toBeNull();
  expect(groupButton().querySelector(".pwa-process-status-running > .pwa-spin")).not.toBeNull();
  // 默认收起时由组头图标报告可见性，不误触发 Working。
  await pastIdle();
  expect(workingShown()).toBeNull();
  await userEvent.click(groupButton());
  expect(document.querySelector(".pwa-process-details .pwa-tool-spinner")).not.toBeNull();
  await expect.element(screen.getByRole("status", { name: "read: Running" })).toBeVisible();
  await pastIdle();
  expect(workingShown()).toBeNull();
  await userEvent.click(groupButton());
  // 工具结束但 Pi 仍在运行：静止后在末尾活动区兜底，组头不承载。
  await update([question, thought, eventItem({ ...toolEvent, args: toolPartial.args! })]);
  await expect.poll(workingShown).not.toBeNull();
  expect(headWorking()).toBeNull();
  const body: TimelinePartial = { ...thinking, partial_id: "body:assistant:0", kind: "assistant", delta: "Streaming body" };
  await update([question, thought, eventItem(toolEvent), partialItem(body)]);
  await expect.element(screen.getByText("Streaming body")).toBeVisible();
  expect(workingShown()).toBeNull();
  await update([question, runEndItem()]);
  expect(activitySlot()).toBeNull();
});

test.each([1280, 390])("Working stays hidden while a member still runs, even after later body, at %ipx", async width => {
  await page.viewport(width, 844);
  const run = (id: string) => partialItem({ ...toolPartial, partial_id: `tool:${id}`, tool_call_id: id, args: { path: `${id}.ts` } });
  const finish = (id: string) => eventItem({ ...toolEvent, event_id: id, tool_call_id: id, args: { path: `${id}.ts` } });
  const { update } = await liveList([run("a")], { running: true });
  await pastIdle();
  expect(workingShown()).toBeNull();
  await update([finish("a"), run("b")]);
  // 默认收起的组头显示仍有效的成员，不排队补播已完成调用。
  expect(groupButton().getAttribute("aria-expanded")).toBe("false");
  expect(document.querySelector(".pwa-process-details")).toBeNull();
  expect(groupButton().querySelector(".pwa-tool-target")?.textContent).toBe("b.ts");
  const spinner = groupButton().querySelector(".pwa-process-status-running > .pwa-spin");
  expect(spinner).not.toBeNull();
  await update([run("a"), finish("b")]);
  expect(groupButton().querySelector(".pwa-tool-target")?.textContent).toBe("a.ts");
  expect(groupButton().querySelector(".pwa-process-status-running > .pwa-spin")).toBe(spinner);
  const after = eventItem({ ...assistantEvent, event_id: "after-tools", blocks: [{ type: "text", text: "After tools" }] });
  // 即使后续正文已出现，较早工具还在运行时不伪造结束，组头的转动图标继续压住 Working。
  await update([run("a"), finish("b"), after]);
  expect(groupButton().querySelector(".pwa-tool-target")?.textContent).toBe("a.ts");
  await pastIdle();
  expect(workingShown()).toBeNull();
  await update([finish("a"), finish("b"), after]);
  expect(groupButton().querySelector(".pwa-spin")).toBeNull();
  expect(document.querySelector(".pwa-process-working")).toBeNull();
  await expect.poll(() => workingShown()?.textContent).toBe("Working…");
});

test.each([1280, 390])("the activity slot ignores old ended and idle residuals and respects run boundaries at %ipx", async width => {
  await page.viewport(width, 844);
  const thinking: TimelinePartial = {
    protocol_version: 2, type: "timeline_partial", session_id: toolPartial.session_id, leaf_id: toolPartial.leaf_id,
    group_id: toolPartial.group_id, partial_id: "old:thinking:0", kind: "thinking", status: "delta", delta: "Old thought",
  };
  const residuals = [partialItem(thinking), partialItem(toolPartial)];
  const user = (group: string) => eventItem({ ...assistantEvent, event_id: `user-${group}`, message_id: `user-${group}`, group_id: group, kind: "user", blocks: [{ type: "text", text: group }], origin: "pwa", sender_ref: "me", delivery: "normal", status: "committed" });
  const { update } = await liveList([user("group-1"), ...residuals], { running: true });
  expect(activitySlot()).not.toBeNull();
  await update([user("group-1"), user("group-2"), ...residuals]);
  expect(activitySlot()).not.toBeNull();
  await userEvent.click(groupButton());
  expect(activitySlot()).not.toBeNull();
  await update([user("group-1"), runEndItem(), user("group-2"), ...residuals]);
  expect(activitySlot()).not.toBeNull();
  // 本轮结束呈现后立即收起，不等消失宽限。
  await update([user("group-1"), runEndItem(), ...residuals]);
  expect(activitySlot()).toBeNull();
  // 空闲时看到的 partial，在新发送尚未获得 group_id 时仍是残留。
  await update([user("group-1"), ...residuals], { running: false });
  expect(activitySlot()).toBeNull();
  const fresh: TimelinePending = { ...unknownPending, id: "fresh", delivery: "pending" };
  // 刚发送、Pi 尚未报告运行时不提前占位；开始运行后为新一轮保留活动区。
  await update([user("group-1"), fresh, ...residuals], { running: false });
  expect(activitySlot()).toBeNull();
  await update([user("group-1"), fresh, ...residuals], { running: true });
  expect(activitySlot()).not.toBeNull();
  await update([user("group-1"), fresh, ...residuals], { running: true, isLive: false });
  expect(activitySlot()).toBeNull();
});

test("supplements a readonly historical user row when metadata arrives after the message", async () => {
  const user: TimelineEvent = { event_id: "message", message_id: "message", group_id: "group", session_id: "session-1", leaf_id: "user-leaf", timestamp: 2, kind: "user", blocks: [{ type: "text", text: "Server fallback notes.txt" }], sender_ref: "owner", origin: "pwa", delivery: "normal", status: "committed" };
  const metadata: TimelineEvent = { event_id: "metadata", session_id: "session-1", leaf_id: "metadata-leaf", timestamp: 1, kind: "custom", truncated: false, payload: { custom_type: ATTACHMENT_METADATA_TYPE, data: { version: 1, client_request_id: "request", sender_ref: "owner", text: "Original text", attachments: [{ attachment_id: "file", file_name: "notes.txt", mime_type: "text/plain", byte_length: 1024, sha256: "a".repeat(64) }] } } };
  const binding: TimelineEvent = { ...metadata, event_id: "binding", leaf_id: "binding-leaf", payload: { custom_type: ATTACHMENT_MESSAGE_TYPE, data: { version: 1, client_request_id: "request", sender_ref: "owner", message_id: "message" } } };
  const { screen, update } = await liveList([eventItem(user)], { isLive: false });
  await expect.element(screen.getByText("Server fallback notes.txt")).toBeVisible();
  await update([eventItem(metadata), eventItem(binding), eventItem(user)]);
  await expect.element(screen.getByText("Original text")).toBeVisible();
  await expect.element(screen.getByText("notes.txt", { exact: true })).toBeVisible();
  expect(document.querySelector(".pwa-attachment-cards button")).toBeNull();
  await expect.element(screen.getByText("Server fallback notes.txt")).not.toBeInTheDocument();
});

test("a completed thinking group toggles by keyboard and only exposes its Reader entry while the answer stays visible", async () => {
  const screen = await renderMessageList([eventItem(assistantEvent)]);
  await expect.element(screen.getByText("The final answer.")).toBeVisible();
  const toggle = groupButton();
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  toggle.focus();
  await userEvent.keyboard("{Enter}");
  const row = screen.getByRole("button", { name: "Read thinking" });
  await expect.element(row).toBeVisible();
  // 已结束的明细保留首行摘要，不退回占位；正文只在 Reader 中。
  expect(rowHeading()?.textContent).toBe("Inspecting the request.");
  for (const label of [toggle.querySelector(".pwa-process-summary")!, rowHeading()!]) {
    expect(getComputedStyle(label).fontStyle).toBe("italic");
    expect(getComputedStyle(label).fontWeight).toBe("400");
  }
  expect(document.querySelector(".pwa-process-details .pwa-markdown, .pwa-process-details .pwa-tool-code")).toBeNull();
  await expect.element(screen.getByText("The final answer.")).toBeVisible();
  await userEvent.keyboard(" ");
  await expect.element(row).not.toBeInTheDocument();
});

test("a thinking row shows the opening summary instead of later bold lines", async () => {
  const titled: TimelineEvent = { ...assistantEvent, blocks: [{ type: "thinking", text: "**Earlier stage**\n**Checking the group rules**\nInspecting the request." }, { type: "text", text: "The final answer." }] };
  const screen = await renderMessageList([eventItem(titled)]);
  expect(groupButton().getAttribute("title")).toBe("Thinking");
  await userEvent.click(groupButton());
  await expect.element(screen.getByText("Earlier stage")).toBeVisible();
  await expect.element(screen.getByText("Checking the group rules")).not.toBeInTheDocument();
  expect(document.querySelector(".pwa-process-status-running")).toBeNull();
});

test.each([1280, 390])("empty thinking settles into one static historical trace per turn at %ipx", async width => {
  await page.viewport(width, 844);
  const thinking: TimelinePartial = {
    protocol_version: 2, type: "timeline_partial", session_id: "session-1", leaf_id: "history-1",
    group_id: "group-1", partial_id: "answer:thinking:0", kind: "thinking", status: "running", delta: "",
  };
  const empty: TimelineEvent = { ...assistantEvent, blocks: [{ type: "thinking", text: "" }, { type: "thinking", text: " \t\n" }] };
  const later: TimelineEvent = { ...empty, event_id: "later-empty", leaf_id: "history-2", timestamp: 2 };
  const { screen, update } = await liveList([partialItem(thinking)], { running: true, isLive: true });
  expect(rowHeading()?.textContent).toBe("Thinking…");
  await update([eventItem(empty), eventItem(later)], { running: true, isLive: true });
  const trace = document.querySelector<HTMLElement>(".pwa-process-head-static")!;
  await expect.element(page.elementLocator(trace)).toHaveTextContent("Thinking");
  expect(getComputedStyle(trace).fontFamily).toContain("monospace");
  expect(getComputedStyle(trace).fontStyle).toBe("italic");
  expect(getComputedStyle(trace).fontWeight).toBe("400");
  expect(document.querySelectorAll(".pwa-process-head-static")).toHaveLength(1);
  // 静态痕迹只有中性图标，没有入口、折叠或运行状态。
  expect(trace.querySelector("button, .pwa-spin, [role='status'], [aria-expanded], .pwa-collapse")).toBeNull();
  // 历史痕迹不是运行指示，不能压制本轮 Working 兜底。
  await expect.poll(() => workingShown()?.textContent).toBe("Working…");
  const earlier: TimelineEvent = { ...empty, event_id: "earlier-empty", timestamp: 0 };
  await update([eventItem(earlier), eventItem(empty), eventItem(later), runEndItem()], { running: false, isLive: false });
  expect(document.querySelector(".pwa-process-head-static")).toBe(trace);
  expect(document.querySelectorAll(".pwa-process-head-static")).toHaveLength(1);
  expect(document.querySelector(".pwa-turn-activity, .pwa-process-working, .pwa-spin")).toBeNull();
  const readable: TimelineEvent = { ...assistantEvent, event_id: "readable-thinking" };
  await update([eventItem(empty), eventItem(later), eventItem(readable), runEndItem()], { running: false, isLive: false });
  // 可读思考与空痕迹相邻同轮，合入同一过程组；组头收起，展开后才出现阅读入口。
  const readableHead = groupButton();
  expect(readableHead.getAttribute("aria-expanded")).toBe("false");
  await userEvent.click(readableHead);
  await expect.element(screen.getByRole("button", { name: "Read thinking" })).toBeVisible();
  await expect.element(screen.getByText("The final answer.")).toBeVisible();
});

test.each([1280, 390])("streaming thinking keeps its opening beside the live indicator at %ipx", async width => {
  await page.viewport(width, 844);
  const thinking: TimelinePartial = { protocol_version: 2, type: "timeline_partial", session_id: "session-1", leaf_id: "history-1", group_id: "group-1", partial_id: "answer:thinking:0", kind: "thinking", status: "delta", delta: "**First step**\nA." };
  const { screen, update } = await liveList([partialItem(thinking)], { running: true });
  await expect.element(screen.getByText("First step")).toBeVisible();
  await update([partialItem({ ...thinking, delta: `${thinking.delta}\n\n**Second step` })]);
  expect(rowHeading()?.textContent).toBe("First step");
  await update([partialItem({ ...thinking, delta: `${thinking.delta}\n\n**Second step**\nB.\n**Unfinished` })]);
  await expect.element(screen.getByText("First step")).toBeVisible();
  await expect.element(screen.getByText("Second step")).not.toBeInTheDocument();
  const heading = rowHeading()!;
  // 运行中标题位于组头：组头与明细行共用 16px 状态槽＋标题的几何。
  const row = heading.closest<HTMLElement>(".pwa-process-head")!;
  expect(heading.getAttribute("title")).toBe("First step");
  // 固定 16px 状态槽在前，标题紧随其后；运行状态只由图标表达。
  const slot = row.querySelector<HTMLElement>(".pwa-process-status-slot.pwa-process-status-running");
  expect(slot).not.toBeNull();
  if (!slot) throw new Error("Expected the live running status slot");
  expect(Math.round(slot.getBoundingClientRect().width)).toBe(16);
  expect(Math.round(slot.getBoundingClientRect().left)).toBe(Math.round(row.getBoundingClientRect().left));
  expect(slot.querySelector("svg")?.getAttribute("width")).toBe("16");
  expect(getComputedStyle(heading).fontSize).toBe("16px");
  expect(getComputedStyle(heading).fontStyle).toBe("italic");
  // 后续文字与格式不改变组头；单行尾部保留最近文字，包括后续的加粗段落。
  expect(listTextOutsidePreview()).not.toContain("B.");
  expect(document.querySelector(".pwa-thinking-tail")).toBeNull();
  await userEvent.click(groupButton());
  expect(document.querySelector(".pwa-thinking-tail")?.textContent).toContain("B.");
  expect(document.querySelector(".pwa-thinking-tail")?.textContent).toContain("Second step");
  expect(heading.textContent).not.toContain("Thinking…");
});

test("thinking opening summaries show readable text before bold closes and never swap to later lines", async () => {
  const thinking: TimelinePartial = { protocol_version: 2, type: "timeline_partial", session_id: "session-1", leaf_id: "history-1", group_id: "group-1", partial_id: "answer:thinking:0", kind: "thinking", status: "delta", delta: "" };
  const { update } = await liveList([partialItem(thinking)], { running: true });
  const title = () => rowHeading()?.textContent;
  for (const delta of ["*", "**"]) {
    await update([partialItem({ ...thinking, delta })]);
    expect(title()).toBe("Thinking…");
  }
  await update([partialItem({ ...thinking, delta: "**Checking*" })]);
  await expect.poll(title).toBe("Checking");
  for (const delta of ["**Checking**", "**Checking**\nBody\n**Verifying", "**Checking**\nBody\n**Verifying**"]) {
    await update([partialItem({ ...thinking, delta })]);
    expect(title()).toBe("Checking");
  }
  await update([eventItem({ ...assistantEvent, blocks: [{ type: "thinking", text: "**Checking**\nBody\n**Verifying**" }] })]);
  expect(rowHeading()?.getAttribute("title")).toBe("Checking");
  expect(document.querySelector(".pwa-thinking-process-row .pwa-process-status-running, .pwa-thinking-process-row [role='status']")).toBeNull();
});

test.each([
  [true, "：接着说明"], [true, " 接着说明"], [false, "：接着说明"], [false, " 接着说明"],
] as const)("thinking keeps inline bold summaries visible during streamed formatting (trusted epoch: %s, suffix: %s)", async (trusted, suffix) => {
  let update!: (text: string) => void;
  const epoch = trusted ? {} : undefined;
  function Harness() {
    const [text, setText] = useState("");
    update = next => flushSync(() => setText(next));
    return <ThinkingProcessHeading entry={{ kind: "thinking", key: "thinking", groupId: "group", text, streaming: true, thinkingTextEpoch: epoch }} status="running" />;
  }
  await renderPwa(<Harness />);
  const title = () => document.querySelector(".pwa-process-thinking-heading")?.textContent;
  const advance = (ms: number) => flushSync(() => vi.advanceTimersByTime(ms));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    for (const fragment of ["*", "**", "**检查*", "**检查**"]) {
      update(fragment);
      advance(THINKING_SUMMARY_WINDOW_MS);
      expect(title()).toBe(fragment.includes("检查") ? "检查" : "Thinking…");
    }
    const summary = `检查${suffix}`;
    const firstLine = `**检查**${suffix}`;
    update(firstLine);
    expect(title()).toBe("检查");
    advance(THINKING_SUMMARY_WINDOW_MS - 1);
    expect(title()).toBe("检查");
    advance(1);
    expect(title()).toBe(summary);
    const body = `${firstLine}\n${"Long body ".repeat(60)}`;
    update(body);
    advance(THINKING_SUMMARY_WINDOW_MS);
    expect(title()).toBe(summary);
    update(`${body}\n**Current**`);
    expect(title()).toBe(summary);
    update(`${body}\n**Current**\n**Unfinished`);
    advance(THINKING_SUMMARY_WINDOW_MS * 2);
    expect(title()).toBe(summary);
  } finally { vi.useRealTimers(); }
});

test.each([true, false])("thinking updates an opening continued after bold without returning to its placeholder (trusted epoch: %s)", async trusted => {
  let update!: (text: string) => void;
  const epoch = trusted ? {} : undefined;
  function Harness() {
    const [text, setText] = useState("**Title**");
    update = next => flushSync(() => setText(next));
    return <ThinkingProcessHeading entry={{ kind: "thinking", key: "thinking", groupId: "group", text, streaming: true, thinkingTextEpoch: epoch }} status="running" />;
  }
  await renderPwa(<Harness />);
  const title = () => document.querySelector(".pwa-process-thinking-heading")?.textContent;
  expect(title()).toBe("Title");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    // 追加仍在首行，只更新摘要文案，不退回占位。
    update("**Title** continuation");
    expect(title()).toBe("Title");
    flushSync(() => vi.advanceTimersByTime(THINKING_SUMMARY_WINDOW_MS));
    expect(title()).toBe("Title continuation");
    update("**Title** continuation\n**Current**");
    expect(title()).toBe("Title continuation");
    if (trusted) return;
    // 未携带 epoch 的独立消费者也能替换正文，不能锁存上一份摘要。
    update("Fresh summary");
    expect(title()).toBe("Title continuation");
    flushSync(() => vi.advanceTimersByTime(THINKING_SUMMARY_WINDOW_MS));
    expect(title()).toBe("Fresh summary");
  } finally { vi.useRealTimers(); }
});

test("thinking summary uses a bounded window and cancels stale work on replacement, completion and unmount", async () => {
  let update!: (text: string, epoch?: object, streaming?: boolean) => void;
  const epoch = {};
  function Harness() {
    const [state, setState] = useState({ text: "Seed", epoch, streaming: true });
    update = (text, nextEpoch = epoch, streaming = true) => flushSync(() => setState({ text, epoch: nextEpoch, streaming }));
    return <ThinkingProcessHeading entry={{ kind: "thinking", key: "thinking", groupId: "group", text: state.text, streaming: state.streaming, thinkingTextEpoch: state.epoch }} status={state.streaming ? "running" : "neutral"} />;
  }
  const screen = await renderPwa(<Harness />);
  await expect.poll(() => document.querySelector(".pwa-process-thinking-heading")?.textContent).toBe("Seed");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const title = () => document.querySelector(".pwa-process-thinking-heading")?.textContent;
  const advance = (ms: number) => { flushSync(() => vi.advanceTimersByTime(ms)); };
  try {
    update("Seed one");
    expect(title()).toBe("Seed");
    await advance(THINKING_SUMMARY_WINDOW_MS / 3);
    update("Seed one two");
    await advance(THINKING_SUMMARY_WINDOW_MS / 3);
    update("Seed one two three");
    expect(title()).toBe("Seed");
    await advance(THINKING_SUMMARY_WINDOW_MS / 3);
    expect(title()).toBe("Seed one two three");
    update("Seed one two three four");
    update("Seed one two three four\n**Complete**");
    expect(title()).toBe("Seed one two three");
    await advance(THINKING_SUMMARY_WINDOW_MS * 2);
    expect(title()).toBe("Seed one two three four");
    const replacementEpoch = {};
    update("Fresh", replacementEpoch);
    expect(title()).toBe("Fresh");
    update("Fresh pending", replacementEpoch);
    update("**", {});
    expect(title()).toBe("Thinking…");
    await advance(THINKING_SUMMARY_WINDOW_MS * 2);
    expect(title()).toBe("Thinking…");
    update("No heading", replacementEpoch);
    update("No heading pending", replacementEpoch);
    update("No heading pending", replacementEpoch, false);
    // 结束后直接显示完整首行摘要，不退回占位，也不再等待合并窗口。
    expect(title()).toBe("No heading pending");
    await advance(THINKING_SUMMARY_WINDOW_MS * 2);
    expect(title()).toBe("No heading pending");
    const unmountEpoch = {};
    update("Unmount", unmountEpoch);
    update("Unmount pending", unmountEpoch);
    await screen.unmount();
    await advance(THINKING_SUMMARY_WINDOW_MS * 2);
    expect(document.querySelector(".pwa-process-thinking-heading")).toBeNull();
  } finally { vi.useRealTimers(); }
});

test.each([1280, 390])("streaming titles update in place without announcing every increment at %ipx", async width => {
  await page.viewport(width, 844);
  const thinking: TimelinePartial = { protocol_version: 2, type: "timeline_partial", session_id: "session-1", leaf_id: "history-1", group_id: "group-1", partial_id: "answer:thinking:0", kind: "thinking", status: "delta", delta: "" };
  const before = eventItem({ ...assistantEvent, event_id: "before-thinking", blocks: [{ type: "text", text: "Before thinking" }] });
  const { update } = await liveList([before], { running: true });
  await update([before, partialItem(thinking)]);
  const group = document.querySelector<HTMLElement>(".pwa-process-group")!;
  // 组默认收起，组头标题从空占位过渡到原位更新。
  await update([before, partialItem({ ...thinking, delta: "I" })]);
  const heading = rowHeading()!;
  // 标题增量不进入 live region；可访问名称由入口按钮与组头提供。
  expect(heading.closest("[aria-live]:not([aria-live='off']), [role='status']")).toBeNull();
  const updates = [
    { text: "I", title: "I" },
    { text: "Inspect", title: "Inspect" },
    { text: "Inspecting the request.", title: "Inspecting the request." },
    { text: "**First stage**\nBody.\n**Second", title: "First stage" },
    { text: "**First stage**\nBody.\n**Second stage**\nMore reasoning.", title: "First stage" },
  ];
  for (const { text, title } of updates) {
    await update([before, partialItem({ ...thinking, delta: text })]);
    expect(document.querySelector(".pwa-process-group")).toBe(group);
    expect(rowHeading()).toBe(heading);
    await expect.poll(() => heading.textContent).toBe(title);
    expect(heading.closest("[aria-live]:not([aria-live='off']), [role='status']")).toBeNull();
    expect(document.querySelector(".pwa-turn-activity[data-working], .pwa-process-working")).toBeNull();
  }
  const completed = eventItem({ ...assistantEvent, blocks: [{ type: "thinking", text: updates.at(-1)!.text }] });
  await update([before, completed]);
  expect(document.querySelector(".pwa-thinking-process-row .pwa-process-status-running")).toBeNull();
  expect(rowHeading()?.textContent).toBe("First stage");
  await update([]);
  expect(document.querySelector(".pwa-process-group")).toBeNull();
});

test.each([1280, 390])("streaming thinking uses a first-line summary and a running empty label at %ipx", async width => {
  await page.viewport(width, 844);
  const thinking: TimelinePartial = { protocol_version: 2, type: "timeline_partial", session_id: "session-1", leaf_id: "history-1", group_id: "group-1", partial_id: "answer:thinking:0", kind: "thinking", status: "delta", delta: "\n \t\n" };
  const { screen, update } = await liveList([partialItem(thinking)], { running: true });
  const title = page.elementLocator(rowHeading()!);
  await expect.element(title).toBeVisible();
  await expect.element(title).toHaveTextContent("Thinking…");
  // 只有空白时没有可读正文，明细行不提供阅读入口。
  expect(document.querySelector(".pwa-thinking-process-row-action")).toBeNull();
  const text = "\n  检查   工具\t分组  \n后续原文不应显示在标题中。";
  await update([partialItem({ ...thinking, delta: text })]);
  await expect.element(screen.getByText("检查 工具 分组")).toBeVisible();
  expect(rowHeading()?.getAttribute("title")).toBe("检查 工具 分组");
  // 手动展开后，后续正文只出现在对读屏隐藏的单行尾部预览中，不进入标题。
  expect(document.querySelector(".pwa-thinking-tail")).toBeNull();
  await userEvent.click(groupButton());
  expect(listTextOutsidePreview()).not.toContain("后续原文不应显示在标题中。");
  expect(document.querySelector(".pwa-thinking-tail")?.textContent).toContain("后续原文不应显示在标题中。");
  // 摘要在组头时，单行尾部占用原阅读入口。
  expect(document.querySelector(".pwa-thinking-process-row-action")?.getAttribute("aria-label")).toBe("Read thinking");
  expect(document.querySelector(".pwa-thinking-process-row-action")?.getAttribute("aria-haspopup")).toBe("dialog");
});

test.each([1280, 390])("a long live thinking heading fills one line beside a fixed status slot across completion at %ipx", async width => {
  await page.viewport(width, 844);
  const longTitle = "检查工具分组与思考开头摘要 ".repeat(80);
  const longThinking: TimelinePartial = { protocol_version: 2, type: "timeline_partial", session_id: "session-1", leaf_id: "history-1", group_id: "group-1", partial_id: "answer:thinking:0", kind: "thinking", status: "delta", delta: `**${longTitle.trim()}**\nAdditional reasoning.\n**Later bold line**` };
  // 同轮的工具与思考被正文隔开，形成两个过程组；思考仍是当前运行输出。
  const reply = eventItem({ ...assistantEvent, event_id: "between", blocks: [{ type: "text", text: "Between" }] });
  const items = (last: TimelineViewItem) => [eventItem(toolEvent), reply, last];
  const { update } = await liveList(items(partialItem(longThinking)), { running: true });
  const originalTheme = document.documentElement.getAttribute("data-mantine-color-scheme");
  try {
    for (const theme of ["light", "dark"]) {
      document.documentElement.setAttribute("data-mantine-color-scheme", theme);
      await update(items(partialItem(longThinking)));
      // 默认收起的当前组在组头显示思考标题。
      const toggle = groupButton(1);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      const title = toggle.querySelector<HTMLElement>(".pwa-process-thinking-heading")!;
      const firstLine = longTitle.slice(0, 240).trimEnd();
      expect(title.textContent).toBe(firstLine);
      expect(title.title).toBe(firstLine);
      expect(getComputedStyle(title).textOverflow).toBe("ellipsis");
      expect(getComputedStyle(title).overflow).toBe("hidden");
      expect(title.scrollWidth).toBeGreaterThan(title.clientWidth);
      const right = Math.round(groupButton(0).getBoundingClientRect().right);
      expect(Math.round(title.getBoundingClientRect().right)).toBe(right);
      const list = document.querySelector(".pwa-message-list")!;
      expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
      expect(Math.round(toggle.getBoundingClientRect().right)).toBeLessThanOrEqual(width);
      const slot = toggle.querySelector<HTMLElement>(".pwa-process-status-slot")!;
      expect(Math.round(slot.getBoundingClientRect().width)).toBe(16);
      const slotLeft = Math.round(slot.getBoundingClientRect().left);
      // 正式化后组头换成摘要，状态槽与文案右缘保持原位。
      await update(items(eventItem({ ...assistantEvent, blocks: [{ type: "thinking", text: longThinking.delta! }] })));
      expect(groupButton(1)).toBe(toggle);
      expect(toggle.querySelector(".pwa-process-status-slot")).toBe(slot);
      expect(Math.round(slot.getBoundingClientRect().left)).toBe(slotLeft);
      expect(Math.round(slot.getBoundingClientRect().width)).toBe(16);
      expect(toggle.querySelector(".pwa-spin, [role='status']")).toBeNull();
      expect(Math.round(toggle.querySelector(".pwa-process-copy")!.getBoundingClientRect().right)).toBe(right);
    }
  } finally {
    if (originalTheme) document.documentElement.setAttribute("data-mantine-color-scheme", originalTheme);
    else document.documentElement.removeAttribute("data-mantine-color-scheme");
  }
});

test("manually expanded process groups and the reader merge their reading locks until the final reader exit", async () => {
  const reading: boolean[] = [];
  const second = eventItem({ ...toolEvent, event_id: "second", tool_call_id: "second" });
  const { screen, update } = await liveList([eventItem(assistantEvent), eventItem(toolEvent), second, runEndItem()], { onReadingChange: value => reading.push(value) });
  // 思考与工具被正文分开，形成两个已结束、默认收起的过程组。
  expect(document.querySelectorAll(".pwa-process-group")).toHaveLength(2);
  await userEvent.click(groupButton(0));
  await userEvent.click(groupButton(1));
  expect(reading.at(-1)).toBe(true);
  await userEvent.click(toolButton());
  await expect.element(screen.getByRole("dialog")).toBeVisible();
  await closeReader();
  expect(reading.at(-1)).toBe(true);
  // 工具组收起后仍有手动展开的思考组，读锁不能提早释放。
  await userEvent.click(groupButton(1));
  expect(reading.at(-1)).toBe(true);
  await userEvent.click(groupButton(0));
  expect(reading.at(-1)).toBe(false);
  await userEvent.click(groupButton(1));
  await userEvent.click(toolButton());
  // 移除整个工具组，只留思考；Reader 退出完成后才清掉最后一个读锁并回焦列表。
  await update([eventItem(assistantEvent)]);
  await expect.poll(() => document.querySelector(".pwa-tool-reader")).toBeNull();
  await expect.poll(() => reading.at(-1)).toBe(false);
  expect(document.activeElement).toBe(document.querySelector(".pwa-message-list"));
  await update([]);
  expect(reading.at(-1)).toBe(false);
});

test.each([1280, 390])("manual process choices survive live updates, the formal answer and run_end at %ipx", async width => {
  await page.viewport(width, 844);
  const reading: boolean[] = [];
  const thinking: TimelinePartial = { protocol_version: 2, type: "timeline_partial", session_id: "session-1", leaf_id: "history-1", group_id: "group-1", partial_id: "answer:thinking:0", kind: "thinking", status: "delta", delta: "**First step**\nInspecting the request." };
  const onReadingChange = (value: boolean) => { reading.push(value); };
  const { screen, update } = await liveList([partialItem(thinking)], { running: true, onReadingChange });
  await expect.element(screen.getByText("First step")).toBeVisible();
  const toggle = groupButton();
  // 运行中默认收起，不挂载明细，也不申请阅读锁。
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(document.querySelector(".pwa-process-details")).toBeNull();
  expect(reading.at(-1) ?? false).toBe(false);
  toggle.focus();
  await userEvent.keyboard("{Enter}");
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(reading.at(-1)).toBe(true);
  const text = `${thinking.delta}\n\n**Second step**\nAdditional live reasoning.`;
  const active = partialItem({ ...thinking, delta: text });
  await update([active]);
  expect(groupButton()).toBe(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(toggle.querySelector(".pwa-process-thinking-heading")?.textContent).toBe("First step");
  // 短暂断线、恢复在线及后续正文都不覆盖手动选择。
  await update([active], { running: false, isLive: false, onReadingChange });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  const completed: TimelineEvent = { ...assistantEvent, blocks: [{ type: "thinking", text }, { type: "text", text: "The final answer." }] };
  await update([eventItem(completed)], { running: true, isLive: true, onReadingChange });
  expect(groupButton()).toBe(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  await expect.element(screen.getByText("The final answer.")).toBeVisible();
  expect(reading.at(-1)).toBe(true);
  await update([eventItem(completed), runEndItem()]);
  expect(groupButton()).toBe(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(rowHeading()?.textContent).toBe("First step");
  expect(document.querySelector(".pwa-thinking-process-row .pwa-process-status-running")).toBeNull();
  expect(reading.at(-1)).toBe(true);
  await userEvent.keyboard(" ");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(reading.at(-1)).toBe(false);
});

test("streaming text keeps its timeline identity and reserved rows when it becomes formal", async () => {
  const partial: TimelinePartial = { protocol_version: 2, type: "timeline_partial", session_id: "session-1", leaf_id: "history-1", group_id: "group-1", partial_id: "answer:assistant:1", kind: "assistant", status: "delta", blocks: [{ type: "text", text: "Still writing" }] };
  const { screen, update } = await liveList([partialItem(partial)]);
  const row = document.querySelector<HTMLElement>("article.pwa-message[data-timeline-key]")!;
  const rowHeight = Math.round(row.getBoundingClientRect().height);
  expect(row.dataset.timelineKey).toContain("answer");
  expect(row.querySelector("time")).toBeNull();
  expect(row.querySelector(".pwa-message-label")).toBeNull();
  await update([eventItem(assistantEvent)]);
  expect(document.querySelector("article.pwa-message[data-timeline-key]")).toBe(row);
  expect(Math.round(row.getBoundingClientRect().height)).toBe(rowHeight);
  await expect.element(screen.getByText("The final answer.")).toBeVisible();
});

test("all tool states show only titles and status, never input, output, images or errors inline", async () => {
  const failed: TimelineEvent = { ...toolEvent, event_id: "failed", tool_call_id: "failed", status: "error", error: "Permission denied" };
  const interrupted: TimelineEvent = { event_id: "interrupted", tool_call_id: "interrupted", session_id: toolEvent.session_id, leaf_id: toolEvent.leaf_id, group_id: toolEvent.group_id, timestamp: 2, kind: "tool", tool: "bash", args: { command: "sleep 10" }, truncated: false, status: "interrupted" };
  const custom: TimelineEvent = { ...toolEvent, event_id: "custom", tool_call_id: "custom", tool: "custom", result: { secretPreview: "not visible" } };
  const image: TimelineEvent = { ...toolEvent, tool_call_id: "image", event_id: "image", tool: "write", args: { path: "file.txt", content: "INPUT_MARKER" }, result: [{ type: "image", mimeType: "image/png", data: "IMAGE_MARKER" }] };
  const { screen } = await liveList([partialItem(toolPartial), eventItem({ ...toolEvent, tool_call_id: "complete", result: "Finished" }), eventItem(failed), eventItem(interrupted), eventItem(custom), eventItem(image)]);
  expect(document.querySelectorAll(".pwa-process-group")).toHaveLength(1);
  await expandToolGroups();
  expect(document.querySelectorAll(".pwa-tool-card")).toHaveLength(6);
  for (const action of document.querySelectorAll(".pwa-tool-card .pwa-tool-action")) {
    expect(action.hasAttribute("aria-expanded")).toBe(false);
    expect(action.hasAttribute("aria-controls")).toBe(false);
    expect(action.getAttribute("aria-haspopup")).toBe("dialog");
    expect(action.querySelector(".pwa-timeline-chevron")).toBeNull();
  }
  const list = document.querySelector(".pwa-message-list")!;
  for (const hidden of ["Streaming output", "Permission denied", "Finished", "Tool execution was interrupted.", "not visible", "INPUT_MARKER", "IMAGE_MARKER"]) expect(list.textContent).not.toContain(hidden);
  expect(list.querySelector("pre, img, .pwa-tool-details, .pwa-tool-preview")).toBeNull();
  await expect.element(screen.getByRole("status", { name: "read: Error" })).toBeVisible();
  await expect.element(screen.getByRole("status", { name: "bash: Interrupted" })).toBeVisible();
});

test("one keyboard action opens live output and partial updates and formalization keep the reader open", async () => {
  const reading: boolean[] = [];
  const { screen, update } = await liveList([partialItem(toolPartial)], { onReadingChange: value => reading.push(value) });
  await update([partialItem({ ...toolPartial, blocks: [{ type: "text", text: "New live output" }] })]);
  await expect.element(screen.getByText("New live output")).not.toBeInTheDocument();
  await expandToolGroups();
  const origin = toolButton();
  expect(origin.getAttribute("aria-label")).toBe("View read tool details: Read README.md");
  origin.focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByRole("dialog")).toBeVisible();
  await expect.element(screen.getByText("New live output")).toBeVisible();
  expect(reading.at(-1)).toBe(true);
  await update([partialItem({ ...toolPartial, blocks: [{ type: "text", text: "Additional live output" }] })]);
  await expect.element(screen.getByText("Additional live output")).toBeVisible();
  const completed: TimelineEvent = { ...toolEvent, args: toolPartial.args!, result: "Final file content" };
  await update([eventItem(completed)]);
  expect(toolButton()).toBe(origin);
  await expect.element(screen.getByRole("dialog")).toBeVisible();
  await expect.element(screen.getByText("Final file content")).toBeVisible();
  expect(document.querySelector(".pwa-tool-card .pwa-tool-status-complete")?.textContent).toBe("");
  await closeReader();
  await expect.poll(() => document.activeElement).toBe(origin);
  expect(reading.at(-1)).toBe(true);
  await update([eventItem({ ...toolEvent, status: "error", error: "Permission denied" })]);
  expect(document.querySelector(".pwa-tool-card .pwa-tool-status-error")?.textContent).toBe("Error");
  await expect.element(screen.getByText("Permission denied")).not.toBeInTheDocument();
  await userEvent.click(toolButton());
  await expect.element(screen.getByText("Permission denied")).toBeVisible();
  expect(document.querySelectorAll(".pwa-tool-card")).toHaveLength(1);
  await closeReader();
});

test("parallel completion preserves timeline order, groups and reader content", async () => {
  const before = { ...assistantEvent, event_id: "before", blocks: [{ type: "text" as const, text: "Before tools" }] };
  const between = { ...assistantEvent, event_id: "between", blocks: [{ type: "text" as const, text: "Between tools" }] };
  const laterTools = Array.from({ length: 6 }, (_, index) => eventItem({ ...toolEvent, event_id: `later-${index}`, tool_call_id: `later-${index}`, tool: "bash", args: { command: `echo ${index}` }, result: `Output ${index}` }));
  const { screen, update } = await liveList([eventItem(before), partialItem(toolPartial), eventItem(between), ...laterTools]);
  const originalOrder = [...document.querySelectorAll(".pwa-message-list > article")];
  // 正文把工具分成两段，各自从第一条起成组。
  expect(document.querySelectorAll(".pwa-process-group")).toHaveLength(2);
  await userEvent.click(groupButton(0));
  const origin = toolButton();
  await userEvent.click(origin);
  await update([eventItem(before), eventItem(between), ...laterTools, eventItem({ ...toolEvent, args: toolPartial.args!, result: "Read completed last" }), runEndItem()]);
  expect([...document.querySelectorAll(".pwa-message-list > article")].slice(0, 3)).toEqual(originalOrder.slice(0, 3));
  expect(groupButton(0).getAttribute("aria-expanded")).toBe("true");
  expect(groupButton(1).getAttribute("aria-expanded")).toBe("false");
  expect(origin.isConnected).toBe(true);
  await expect.element(screen.getByText("Read completed last")).toBeVisible();
  await closeReader();
  await expect.poll(() => document.activeElement).toBe(origin);
  await userEvent.click(groupButton(1));
  await expect.poll(() => document.querySelectorAll(".pwa-process-group .pwa-tool-card").length).toBe(7);
  expect(document.querySelectorAll(".pwa-process-group .pwa-tool-action[aria-haspopup='dialog']")).toHaveLength(7);
  expect(document.querySelector(".pwa-process-group .pwa-tool-preview")).toBeNull();
});

test.each(["history-replacement", "empty"])("tool removal closes the reader and releases its reading lock (%s)", async removal => {
  const runtime = new TimelineRuntime();
  runtime.setScope({ deviceId: "device", endpointId: "endpoint", runtimeInstanceId: "runtime", sessionId: toolEvent.session_id, leafId: toolEvent.leaf_id, selfSenderRef: "self", channelId: "channel" });
  let updateItems!: (items: TimelineViewItem[]) => void;
  let viewport!: ReturnType<typeof useTimelineViewport>;
  const reading: boolean[] = [];
  const initial = runtime.commit(toolEvent).items;
  function Harness() {
    const [items, setItems] = useState(initial);
    updateItems = setItems;
    viewport = useTimelineViewport();
    return <MessageList items={items} hasEarlier={false} listRef={viewport.messageListRef} bottomSentinelRef={viewport.bottomSentinelRef} onScroll={viewport.handleScroll} onReadingChange={value => { viewport.setReadingDetails(value); reading.push(value); }} />;
  }
  const screen = await renderPwa(<Harness />);
  await expandToolGroups();
  await userEvent.click(toolButton());
  await expect.element(screen.getByRole("dialog")).toBeVisible();
  expect(reading.at(-1)).toBe(true);
  expect(viewport.followingOutput).toBe(true);
  await expect.poll(() => window.history.state?.piDeckToolReader).toBe(true);
  const change = runtime.replaceHistory(removal === "empty" ? [] : [assistantEvent]);
  flushSync(() => updateItems(change.items));
  await expect.poll(() => document.querySelector(".pwa-tool-reader")).toBeNull();
  await expect.poll(() => reading.at(-1)).toBe(false);
  await expect.poll(() => window.history.state?.piDeckToolReader === true).toBe(false);
  if (removal !== "empty") expect(document.activeElement).toBe(document.querySelector(".pwa-message-list"));
  const list = viewport.messageListRef.current!;
  Object.defineProperties(list, { scrollHeight: { configurable: true, value: 1000 }, clientHeight: { configurable: true, value: 400 }, scrollTop: { configurable: true, writable: true, value: 600 } });
  flushSync(() => list.dispatchEvent(new Event("scroll", { bubbles: true })));
  flushSync(() => viewport.receiveRealtimeOutput("after-history"));
  expect(viewport.unreadOutput).toBe(0);
});

test("an offline partial has an unknown status and hides its content until opened", async () => {
  const screen = await renderMessageList([partialItem(toolPartial)], { isLive: false });
  // 状态未知的 partial 不作为组头当前工具，也没有旋转图标。
  expect(document.querySelector(".pwa-process-group .pwa-spin")).toBeNull();
  await expandToolGroups();
  await expect.element(screen.getByRole("status", { name: "read: Status unknown" })).toBeVisible();
  await expect.element(screen.getByText("Streaming output")).not.toBeInTheDocument();
  expect(toolButton().getAttribute("aria-label")).toBe("View read tool details: Read README.md");
});

test("a repeated tool id in another session cannot inherit the old reader", async () => {
  const reading: boolean[] = [];
  const { screen, update } = await liveList([eventItem({ ...toolEvent, result: "Old session output" })], { onReadingChange: value => reading.push(value) });
  await expandToolGroups();
  await userEvent.click(toolButton());
  await expect.element(screen.getByText("Old session output")).toBeVisible();
  await update([eventItem({ ...toolEvent, session_id: "other-session", result: "New session output" })]);
  await expect.poll(() => document.querySelector(".pwa-tool-reader")).toBeNull();
  await expect.poll(() => reading.at(-1)).toBe(false);
  expect(document.activeElement).toBe(document.querySelector(".pwa-message-list"));
  expect(document.querySelector(".pwa-message-list")?.textContent).not.toContain("New session output");
  // 新会话的同名工具是另一个组，不继承旧组的展开选择。
  expect(groupButton().getAttribute("aria-expanded")).toBe("false");
});

test("images and structured output appear only in the direct reader without raw-data tabs", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
  const screen = await renderMessageList([eventItem({ ...toolEvent, args: { path: "image.png" }, result: [{ type: "text", text: "Image result" }, { type: "image", mimeType: "image/png", data: png }] })]);
  expect(document.querySelector(".pwa-message-list img")).toBeNull();
  await expandToolGroups();
  await userEvent.click(toolButton());
  await expect.element(screen.getByRole("dialog").getByRole("img", { name: "Tool output image 2" })).toBeVisible();
  expect(document.querySelectorAll('[role="tab"]')).toHaveLength(0);
  expect(document.querySelector(".pwa-message-list")?.textContent).not.toContain(png);
  await closeReader();
  await screen.unmount();
  const fallback = await renderMessageList([eventItem({ ...toolEvent, tool: "custom", result: { files: 3, ok: true } })]);
  await expandToolGroups();
  await userEvent.click(toolButton());
  // 过程 Reader 先收起挂载、下一帧再打开；等真实正文出现，不依赖 rAF 与点击返回的先后。
  await expect.poll(() => document.querySelector(".pwa-tool-reader-scroll")?.textContent).toContain('"files": 3');
  expect(document.body.textContent).not.toContain("Raw data");
  await expect.element(fallback.getByRole("button", { name: /^View all/ })).not.toBeInTheDocument();
  await closeReader();
});

test.each([1280, 390])("one click opens short output or complete long write input and restores layout, scroll and focus at %ipx", async width => {
  await page.viewport(width, 844);
  const calls: TimelineEvent[] = [
    { ...toolEvent, args: { path: ".pi/tmp/logs/check.exit" }, result: "SHORT_EXIT_OUTPUT" },
    { ...toolEvent, tool: "write", args: { path: `src/${"directory/".repeat(30)}file.ts`, content: `${"long-input\n".repeat(120)}FINAL_WRITE_LINE` }, result: "Wrote file" },
  ];
  const { screen, update } = await liveList([eventItem(calls[0])]);
  const list = document.querySelector<HTMLDivElement>(".pwa-message-list")!;
  await expandToolGroups();
  for (let index = 0; index < calls.length; index += 1) {
    await update([eventItem(calls[index])]);
    const origin = toolButton();
    origin.focus();
    const scrollTop = list.scrollTop;
    expect(list.querySelector(".pwa-tool-preview")).toBeNull();
    await userEvent.click(origin);
    await expect.element(screen.getByRole("dialog")).toBeVisible();
    const reader = document.querySelector<HTMLElement>(".pwa-tool-reader")!;
    const readerWidth = width >= 768 ? 720 : width;
    await expect.poll(() => Math.round(reader.getBoundingClientRect().right)).toBe(width);
    expect(Math.round(reader.getBoundingClientRect().left)).toBe(width - readerWidth);
    expect(Math.round(reader.getBoundingClientRect().width)).toBe(readerWidth);
    expect(Math.round(reader.getBoundingClientRect().height)).toBe(844);
    expect(document.querySelector(".pwa-root")?.contains(reader)).toBe(true);
    const detailScroll = reader.querySelector<HTMLElement>(".pwa-tool-reader-scroll")!;
    // 外壳到位后，正文还要等入场结束回调才挂载。
    await expect.poll(() => detailScroll.textContent).toContain(index === 0 ? "SHORT_EXIT_OUTPUT" : "FINAL_WRITE_LINE");
    if (index === 1) {
      detailScroll.scrollTop = detailScroll.scrollHeight;
      expect(detailScroll.scrollTop).toBeGreaterThan(0);
      expect(Math.round(detailScroll.scrollTop + detailScroll.clientHeight)).toBe(Math.round(detailScroll.scrollHeight));
    }
    await closeReader(index === 0 ? "escape" : "history");
    await expect.poll(() => document.activeElement).toBe(origin);
    expect(list.scrollTop).toBe(scrollTop);
    expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
    expect(origin.hasAttribute("aria-expanded")).toBe(false);
  }
});

test.each([1280, 390])("reply and process groups align without inline details in both themes at %ipx", async width => {
  await page.viewport(width, 844);
  const originalTheme = document.documentElement.getAttribute("data-mantine-color-scheme");
  const { screen } = await liveList([
    eventItem({ ...assistantEvent, blocks: [{ type: "text", text: "我会检查 `timeline`，每次工具调用独立显示。\n\n> 真正的引用保留竖线。" }, { type: "thinking", text: "先核对路径，再检查输出。" }] }),
    eventItem({ ...toolEvent, args: { path: `src/${"directory/".repeat(30)}file.ts`, offset: 200, limit: 60 } }),
    partialItem({ ...toolPartial, tool: "bash", tool_call_id: "running", partial_id: "tool:running", args: { command: `pnpm build\n${"long-argument ".repeat(50)}` } }),
    eventItem({ ...toolEvent, tool: "edit", tool_call_id: "failed", event_id: "failed", args: { path: "src/component.tsx" }, status: "error", error: "Hidden error details" }),
  ]);
  // 正文之后同轮相邻的思考与工具合为一个过程组。
  expect(document.querySelectorAll(".pwa-process-group")).toHaveLength(1);
  await expandToolGroups();
  try {
    for (const theme of ["light", "dark"]) {
      document.documentElement.setAttribute("data-mantine-color-scheme", theme);
      const reply = document.querySelector<HTMLElement>(".pwa-message.assistant .pwa-markdown")!;
      const replyLeft = Math.round(reply.getBoundingClientRect().left);
      expect(getComputedStyle(reply).fontSize).toBe("16px");
      const quote = reply.querySelector("blockquote")!;
      expect(getComputedStyle(quote).borderLeftWidth).toBe("2px");
      expect(getComputedStyle(quote).paddingLeft).toBe("12px");
      // 组头与 Pi 回复左缘对齐，不使用引用式缩进；明细只给标题入口。
      const group = groupButton();
      expect(group.getBoundingClientRect().height).toBeCloseTo(parseFloat(getComputedStyle(reply).lineHeight), 1);
      expect(Math.round(group.getBoundingClientRect().left)).toBe(replyLeft);
      expect(Math.round(group.getBoundingClientRect().right)).toBeLessThanOrEqual(width);
      expect(group.querySelector(".pwa-timeline-chevron, .lucide-chevron-right")).toBeNull();
      const entries = [...document.querySelectorAll<HTMLElement>(".pwa-thinking-process-row-action, .pwa-tool-card .pwa-tool-action")];
      expect(entries).toHaveLength(4);
      for (const action of entries) {
        const rect = action.getBoundingClientRect();
        expect(rect.height).toBeCloseTo(timelineActionHeight(), 1);
        expect(Math.round(rect.left)).toBe(replyLeft);
        expect(Math.round(rect.right)).toBeLessThanOrEqual(width);
        expect(action.hasAttribute("aria-expanded")).toBe(false);
        expect(action.getAttribute("aria-haspopup")).toBe("dialog");
        expect(action.querySelector(".pwa-timeline-chevron")).toBeNull();
      }
      expect(getComputedStyle(rowHeading()!).fontStyle).toBe("italic");
      for (const card of document.querySelectorAll(".pwa-tool-card")) {
        expect(getComputedStyle(card).borderTopWidth).toBe("0px");
        expect(getComputedStyle(card).backgroundColor).toBe("rgba(0, 0, 0, 0)");
      }
      const list = document.querySelector(".pwa-message-list")!;
      expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
      expect(listText()).not.toContain("先核对路径，再检查输出。".repeat(2));
      await expect.element(screen.getByText("Hidden error details")).not.toBeInTheDocument();
    }
    expect(groupButton().getAttribute("aria-expanded")).toBe("true");
  } finally {
    if (originalTheme) document.documentElement.setAttribute("data-mantine-color-scheme", originalTheme);
    else document.documentElement.removeAttribute("data-mantine-color-scheme");
  }
});

const PROCESS_FOCUS_OUTSET = 2;
test.each([{ width: 1280, touch: false }, { width: 390, touch: true }])("process details leave room for full keyboard focus outlines at $width px", async ({ width, touch }) => {
  await page.viewport(width, 844);
  if (touch) await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  try {
    const earlier: TimelineEvent = { ...assistantEvent, event_id: "earlier-thinking", blocks: [{ type: "thinking", text: "**Earlier thought**\nDetails." }] };
    const thinking: TimelinePartial = { protocol_version: 2, type: "timeline_partial", session_id: "session-1", leaf_id: "history-1", group_id: "group-1", partial_id: "answer:thinking:0", kind: "thinking", status: "delta", delta: "**Current thought**\nLatest details." };
    await liveList([eventItem(earlier), eventItem(toolEvent), partialItem(thinking)], { running: true, isLive: true });
    const head = groupButton();
    const group = head.closest(".pwa-process-group")!;
    const closedHeight = group.getBoundingClientRect().height;
    head.focus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => group.querySelector(".pwa-process-details[data-open]")).not.toBeNull();
    await Promise.allSettled(group.getAnimations({ subtree: true }).filter(animation =>
      Number.isFinite(animation.effect?.getComputedTiming().endTime ?? Infinity)).map(animation => animation.finished));
    const clip = group.querySelector(".pwa-process-details > .pwa-collapse-inner")!;
    expect(getComputedStyle(clip).overflow).toBe("hidden");
    const actions = [...clip.querySelectorAll("button")];
    const selectors = [".pwa-thinking-process-row-action", ".pwa-tool-action", ".pwa-thinking-process-row-action"];
    expect(actions).toHaveLength(selectors.length);
    for (const [index, action] of actions.entries()) {
      expect(action.matches(selectors[index]!)).toBe(true);
      await userEvent.tab();
      expect(document.activeElement).toBe(action);
      expect(action.matches(":focus-visible")).toBe(true);
      const style = getComputedStyle(action);
      expect(style.outlineStyle).toBe("solid");
      expect(style.outlineWidth).toBe(`${PROCESS_FOCUS_OUTSET}px`);
      expect(style.outlineOffset).toBe("0px");
      const bounds = action.getBoundingClientRect();
      const clipping = clip.getBoundingClientRect();
      const heading = head.getBoundingClientRect();
      expect(bounds.left).toBe(heading.left);
      expect(bounds.right).toBe(heading.right);
      for (const clearance of [bounds.left - clipping.left, clipping.right - bounds.right, bounds.top - clipping.top, clipping.bottom - bounds.bottom]) {
        expect(clearance).toBeGreaterThanOrEqual(PROCESS_FOCUS_OUTSET);
      }
    }
    head.focus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => group.querySelector(".pwa-process-details")).toBeNull();
    expect(group.getBoundingClientRect().height).toBe(closedHeight);
    expect(document.activeElement).toBe(head);
  } finally {
    if (touch) await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
  }
});

test.each([1280, 390])("completed process groups have full-width summaries and clickable title-only children in both themes at %ipx", async width => {
  await page.viewport(width, 844);
  const calls: Extract<TimelineEvent, { kind: "tool" }>[] = [
    { ...toolEvent, args: { path: ".pi/tmp/logs/check.exit" }, result: "0\n" },
    { ...toolEvent, event_id: "source", tool_call_id: "source", args: { path: "src/status.ts" }, result: "const status = 'ready';" },
    { ...toolEvent, event_id: "command", tool_call_id: "command", tool: "bash", args: { command: "pnpm test" }, result: "Tests passed: 12\nAll checks passed." },
    { ...toolEvent, event_id: "write", tool_call_id: "write", tool: "write", args: { path: "src/settings.ts", content: "export const enabled = true;" }, result: "Wrote file" },
    { ...toolEvent, event_id: "edit", tool_call_id: "edit", tool: "edit", args: { path: "src/settings.ts", oldText: "enabled = false", newText: "enabled = true" }, result: "Successfully replaced 1 block(s) in src/settings.ts." },
  ];
  const { screen } = await liveList([...calls.map(eventItem), runEndItem()]);
  const originalTheme = document.documentElement.getAttribute("data-mantine-color-scheme");
  const group = groupButton();
  expect(group.textContent).toBe("Read 2 files · Ran 1 command · Wrote 1 file · Edited 1 file");
  // 正式结束后左侧状态槽与真实结果相符；组头不复用子行的状态文字。
  expect(group.querySelector(".pwa-process-status-slot.pwa-process-status-complete")).not.toBeNull();
  expect(group.querySelector(".pwa-tool-status")).toBeNull();
  expect(group.getAttribute("aria-expanded")).toBe("false");
  expect(getComputedStyle(group.querySelector(".pwa-process-summary")!).fontSize).toBe("16px");
  group.focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => document.querySelectorAll(".pwa-process-group .pwa-tool-card").length).toBe(calls.length);
  // 裁切壳只外扩焦点框的宽度；下方仍检查按钮无额外缩进，且不使用引用竖线。
  const detailsInner = document.querySelector<HTMLElement>(".pwa-process-details > .pwa-collapse-inner")!;
  expect(getComputedStyle(detailsInner).borderLeftWidth).toBe("0px");
  expect(getComputedStyle(detailsInner).paddingLeft).toBe("0px");
  expect(detailsInner.getBoundingClientRect().left).toBe(group.getBoundingClientRect().left - PROCESS_FOCUS_OUTSET);
  try {
    for (const theme of ["light", "dark"]) {
      document.documentElement.setAttribute("data-mantine-color-scheme", theme);
      expect(group.getAttribute("aria-expanded")).toBe("true");
      expect(group.querySelector(".pwa-timeline-chevron, .lucide-chevron-right")).toBeNull();
      const summaryLabel = group.querySelector(".pwa-process-summary")!;
      const summary = summaryLabel.getBoundingClientRect();
      expect(getComputedStyle(summaryLabel).fontSize).toBe("16px");
      expect(Math.round(summary.right)).toBe(Math.round(group.getBoundingClientRect().right));
      expect(group.querySelector("[role='status']")).toBeNull();
      expect(document.querySelectorAll(".pwa-process-group .pwa-tool-status-complete")).toHaveLength(calls.length);
      const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
      expect(list.querySelector(".pwa-tool-content, .pwa-tool-preview, .pwa-tool-details")).toBeNull();
      expect(list.textContent).not.toContain("Requested changes");
      expect(list.textContent).not.toContain("Tests passed: 12");
      for (const action of document.querySelectorAll<HTMLElement>(".pwa-tool-card .pwa-tool-action")) {
        expect(action.getBoundingClientRect().height).toBeCloseTo(timelineActionHeight(), 1);
        expect(Math.round(action.getBoundingClientRect().left)).toBe(Math.round(group.getBoundingClientRect().left));
        // 子项与组头同用正文字号，层级靠状态槽与短竖线区分。
        expect(getComputedStyle(action.querySelector("strong")!).fontSize).toBe("16px");
        expect(action.hasAttribute("aria-expanded")).toBe(false);
      }
      expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
      await userEvent.click(toolButton(4));
      await expect.element(screen.getByText("No diff was returned for this operation")).toBeVisible();
      expect(document.querySelector(".pwa-tool-reader-command, .pwa-tool-reader-arg-name")).toBeNull();
      const readerBody = document.querySelector(".pwa-tool-reader-scroll")!;
      expect(readerBody.textContent).not.toContain("Successfully replaced");
      expect(readerBody.textContent).not.toContain("enabled = false");
      expect(readerBody.querySelector(".pwa-reader-file-path")?.textContent).toBe("src/settings.ts");
      expect(document.querySelector(".pwa-tool-reader-scroll")!.textContent).not.toContain("Requested changes");
      expect(document.querySelector(".pwa-tool-reader-scroll .hljs")).toBeNull();
      await closeReader();
      expect(document.activeElement).toBe(toolButton(4));
      expect(group.getAttribute("aria-expanded")).toBe("true");
    }
  } finally {
    if (originalTheme) document.documentElement.setAttribute("data-mantine-color-scheme", originalTheme);
    else document.documentElement.removeAttribute("data-mantine-color-scheme");
  }
});

test("tools join a live group from the first call and an open reader keeps its group and origin while the turn finishes", async () => {
  const first = { ...toolEvent, args: { path: "a.ts" }, result: "First output" };
  const second = { ...toolEvent, event_id: "second", tool_call_id: "second", args: { path: "b.ts" }, result: "Second output" };
  const running = { ...toolPartial, partial_id: "tool:third", tool_call_id: "third", args: { path: "c.ts" } };
  const reading: boolean[] = [];
  const { screen, update } = await liveList([eventItem(first)], { running: true, onReadingChange: value => reading.push(value) });
  const group = document.querySelector(".pwa-process-group")!;
  // 运行中的组从第一条起即默认收起，不申请阅读锁。
  expect(groupButton().getAttribute("aria-expanded")).toBe("false");
  expect(reading.at(-1) ?? false).toBe(false);
  await update([eventItem(first), eventItem(second), partialItem(running)]);
  expect(document.querySelector(".pwa-process-group")).toBe(group);
  expect(group.querySelector(".pwa-process-details")).toBeNull();
  await userEvent.click(groupButton());
  expect(document.querySelectorAll(".pwa-process-group .pwa-tool-card")).toHaveLength(3);
  expect(groupButton().getAttribute("aria-label")).toBe("Collapse Read 3 files");
  const origin = toolButton();
  await userEvent.click(origin);
  await expect.element(screen.getByText("First output")).toBeVisible();
  expect(reading.at(-1)).toBe(true);
  // 阅读器打开期间收到 run_end：手动展开仍生效，原入口保持有效。
  await update([eventItem(first), eventItem(second), eventItem({ ...toolEvent, event_id: "third", tool_call_id: "third", args: { path: "c.ts" }, result: "Third output" }), runEndItem()]);
  expect(document.querySelector(".pwa-process-group")).toBe(group);
  expect(groupButton().getAttribute("aria-expanded")).toBe("true");
  expect(origin.isConnected).toBe(true);
  await expect.element(screen.getByText("First output")).toBeVisible();
  expect(reading.at(-1)).toBe(true);
  await closeReader("history");
  // 焦点回到明细入口；即便焦点离开，手动展开仍保留阅读锁。
  await expect.poll(() => document.activeElement).toBe(origin);
  groupButton().focus();
  expect(groupButton().getAttribute("aria-expanded")).toBe("true");
  expect(reading.at(-1)).toBe(true);
  await userEvent.click(groupButton());
  expect(groupButton().getAttribute("aria-expanded")).toBe("false");
  expect(reading.at(-1)).toBe(false);
});

test.each([390, 1280].flatMap(width => ["light", "dark"].map(scheme => ({ width, scheme }))))("process group text stays neutral while the left status slot carries the real state at $width in $scheme", async ({ width, scheme }) => {
  await page.viewport(width, 844);
  const originalScheme = document.documentElement.getAttribute("data-mantine-color-scheme");
  const command = `pnpm test --filter ${"long-parameter-".repeat(80)}`;
  const running = { ...toolPartial, tool: "bash", args: { command } };
  const finished = { ...toolEvent, tool: "bash", args: { command }, result: "ok" };
  const earlierFailure: Extract<TimelineEvent, { kind: "tool" }> = { ...toolEvent, event_id: "earlier-failure", tool_call_id: "earlier-failure", tool: "bash", args: { command: "pnpm lint" }, status: "error", error: "failed" };
  const reply = eventItem({ ...assistantEvent, blocks: [{ type: "text", text: "The final answer." }] });
  const { update } = await liveList([reply], { running: true });
  try {
    document.documentElement.setAttribute("data-mantine-color-scheme", scheme);
    await update([reply, eventItem(earlierFailure), partialItem(running)]);
    const group = groupButton();
    // 默认收起的组头显示当前调用。
    expect(group.getAttribute("aria-expanded")).toBe("false");
    const tokenColor = (token: string) => {
      const probe = document.createElement("span");
      probe.style.color = `var(${token})`;
      document.querySelector(".pwa-root")!.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    };
    const slot = () => group.querySelector<HTMLElement>(".pwa-process-status-slot")!;
    const assertLayout = () => {
      const copy = group.querySelector<HTMLElement>(".pwa-process-copy")!;
      const alert = group.querySelector(".pwa-process-alert");
      expect(Math.round(slot().getBoundingClientRect().width)).toBe(16);
      expect(Math.round(slot().getBoundingClientRect().right)).toBeLessThanOrEqual(Math.round(copy.getBoundingClientRect().left));
      if (alert) expect(copy.getBoundingClientRect().right).toBeLessThan(alert.getBoundingClientRect().left);
      expect(Math.round((alert ?? copy).getBoundingClientRect().right)).toBe(Math.round(group.getBoundingClientRect().right));
      const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
      expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
    };
    assertLayout();
    const detail = group.querySelector<HTMLElement>(".pwa-tool-target")!;
    expect(detail.textContent).toBe(toolInlineText(toolHeaderSummary(running)));
    expect(getComputedStyle(detail).textOverflow).toBe("ellipsis");
    expect(detail.scrollWidth).toBeGreaterThan(detail.clientWidth);
    // 运行中的调用文字保持中性色，运行状态只由左侧图标表达；较早失败保留独立提示。
    const runningColor = tokenColor("--pwa-running");
    expect(getComputedStyle(group.querySelector(".pwa-process-copy strong")!).color).not.toBe(runningColor);
    expect(getComputedStyle(detail).color).not.toBe(runningColor);
    expect(getComputedStyle(slot()).color).toBe(runningColor);
    expect(group.querySelector(".pwa-process-alert-error")).not.toBeNull();
    await userEvent.click(group);
    await expect.poll(() => group.getAttribute("aria-expanded")).toBe("true");
    for (const [status, token] of [["complete", "--pwa-secondary"], ["error", "--pwa-error"], ["interrupted", "--pwa-secondary"]] as const) {
      const ended: Extract<TimelineEvent, { kind: "tool" }> = status === "error" ? { ...finished, status, error: "failed" }
        : status === "interrupted" ? { ...finished, status, result: undefined } : finished;
      await update([reply, eventItem(earlierFailure), eventItem(ended), runEndItem()]);
      assertLayout();
      expect(group.querySelector(".pwa-process-status-running")).toBeNull();
      for (const node of group.querySelectorAll<HTMLElement>(".pwa-process-copy *")) expect(getComputedStyle(node).color).not.toBe(runningColor);
      // 组状态不反写成员：较早失败始终让组头显示错误，成员各自保留真实状态（成功为中性类型图标）；状态槽已表达失败时不重复右侧图标。
      expect(getComputedStyle(slot()).color).toBe(tokenColor("--pwa-error"));
      expect(group.querySelector(".pwa-process-alert")).toBeNull();
      const member = document.querySelectorAll<HTMLElement>(".pwa-process-group .pwa-tool-card .pwa-tool-status")[1]!;
      expect(member.classList.contains(`pwa-tool-status-${status}`)).toBe(true);
      expect(getComputedStyle(member).color).toBe(tokenColor(token));
    }
  } finally {
    if (originalScheme) document.documentElement.setAttribute("data-mantine-color-scheme", originalScheme);
    else document.documentElement.removeAttribute("data-mantine-color-scheme");
  }
});

test("earlier history keeps an expanded group expanded with the same identity", async () => {
  const read = (id: string): TimelineViewItem => eventItem({ ...toolEvent, event_id: id, tool_call_id: id, args: { path: `${id}.ts` }, result: id });
  const { update } = await liveList([read("b"), read("c")]);
  const group = document.querySelector(".pwa-process-group")!;
  await userEvent.click(groupButton());
  await update([read("a"), read("b"), read("c")]);
  expect(document.querySelector(".pwa-process-group")).toBe(group);
  expect(groupButton().getAttribute("aria-label")).toBe("Collapse Read 3 files");
  expect(groupButton().getAttribute("aria-expanded")).toBe("true");
  expect(document.querySelectorAll(".pwa-process-group .pwa-tool-card")).toHaveLength(3);
});

test("reduced motion keeps the running indicator and uses a short reader fade", async () => {
  await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  try {
    const { screen } = await liveList([partialItem(toolPartial)], { running: true });
    expect(getComputedStyle(groupButton().querySelector(".pwa-process-status-running > svg")!).animationName).not.toBe("none");
    await expandToolGroups();
    expect(getComputedStyle(document.querySelector(".pwa-tool-status-running > svg")!).animationName).not.toBe("none");
    await expect.element(screen.getByRole("status", { name: "read: Running" })).toBeVisible();
    await userEvent.click(toolButton());
    await expect.element(screen.getByRole("dialog")).toBeVisible();
    const reader = document.querySelector<HTMLElement>(".pwa-tool-reader")!;
    expect(getComputedStyle(reader).transitionProperty).not.toContain("transform");
    expect(parseFloat(getComputedStyle(reader).transitionDuration)).toBeLessThanOrEqual(0.12);
    await closeReader();
    expect(document.activeElement).toBe(toolButton());
  } finally {
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});

test("reports the bottom with one-pixel rounding tolerance without treating bottom overscroll as review", async () => {
  const positions: boolean[] = [];
  const screen = await renderMessageList([], { onScroll: nearBottom => positions.push(nearBottom) });
  try {
    const list = document.querySelector<HTMLDivElement>(".pwa-message-list")!;
    Object.defineProperties(list, { scrollHeight: { configurable: true, value: 1000 }, clientHeight: { configurable: true, value: 400 }, scrollTop: { configurable: true, writable: true, value: 560 } });
    for (const position of [560, 568, 598, 599, 599.5, 600, 604, -4]) {
      list.scrollTop = position;
      list.dispatchEvent(new Event("scroll", { bubbles: true }));
    }
    expect(positions).toEqual([false, false, false, true, true, true, true, false]);
  } finally { await screen.unmount(); }
});

test("checking an unknown delivery and retrying a failure target only their own messages", async () => {
  const failed: TimelinePending = { ...unknownPending, id: "failed", requestId: "failed", clientRequestId: "second", text: "Second message",
    delivery: "failed", deliveryFailure: { code: "transport_unavailable", retryable: true } };
  const onCheckStatus = vi.fn();
  const onRetryFailed = vi.fn();
  const { screen, update } = await liveList([unknownPending, failed], { onCheckStatus, onRetryFailed });
  const check = screen.getByRole("button", { name: "Check status" });
  const retry = screen.getByRole("button", { name: "Retry send" });
  await check.click();
  expect(onCheckStatus).toHaveBeenCalledExactlyOnceWith(unknownPending.clientRequestId);
  expect(onRetryFailed).not.toHaveBeenCalled();
  const sending = { ...unknownPending, delivery: "pending" } as const;
  await update([sending, failed]);
  await expect.element(check).not.toBeInTheDocument();
  await retry.click();
  expect(onRetryFailed).toHaveBeenCalledExactlyOnceWith(failed.clientRequestId);
  await update([sending, { ...failed, delivery: "pending", deliveryFailure: undefined }]);
  await expect.element(retry).not.toBeInTheDocument();
});

test("message list keeps a body-height group head and other 44px touch targets", async () => {
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  expect(matchMedia("(any-pointer: coarse)").matches).toBe(true);
  const screen = await renderMessageList([eventItem(toolEvent), eventItem(assistantEvent), unknownPending, { ...unknownPending, id: "pending-2", delivery: "failed", deliveryFailure: { code: "transport_unavailable", retryable: true } }, { ...unknownPending, id: "pending-3", delivery: "accepted", cancelable: true }]);
  // 同轮相邻的工具与思考合为一个过程组，组头是唯一的折叠控件。
  expect(document.querySelectorAll("button.pwa-process-head")).toHaveLength(1);
  const bodyLineHeight = parseFloat(getComputedStyle(document.querySelector(".pwa-message.assistant")!).lineHeight);
  expect(groupButton().getBoundingClientRect().height).toBeCloseTo(bodyLineHeight, 1);
  for (const element of ["Check status", "Retry send", "Cancel queued message"].map(name => screen.getByRole("button", { name }).element())) {
    const rect = element.getBoundingClientRect();
    expect(Math.round(rect.width)).toBeGreaterThanOrEqual(44);
    expect(Math.round(rect.height)).toBeGreaterThanOrEqual(44);
  }
});

test.each([390, 767, 768, 1280].flatMap(width => ["light", "dark"].map(scheme => ({ width, scheme }))))("keeps enlarged message, code and metadata typography readable at $width in $scheme", async ({ width, scheme }) => {
  await page.viewport(width, 844);
  const originalScheme = document.documentElement.getAttribute("data-mantine-color-scheme");
  const answer: Extract<TimelineEvent, { kind: "assistant" }> = { ...assistantEvent, blocks: [{ type: "text", text: "## 阅读标题 Reading title\n\n正文更易阅读。Run `pnpm test`.\n\n```ts\nconst readable = true;\n```" }] };
  const screen = await renderMessageList([eventItem(answer), runEndItem()]);
  try {
    document.documentElement.setAttribute("data-mantine-color-scheme", scheme);
    await expect.element(screen.getByRole("heading", { name: "阅读标题 Reading title" })).toBeVisible();
    expect(getComputedStyle(document.querySelector(".pwa-markdown h2")!).textWrapStyle).toBe("auto");
    for (const [selector, size, lineHeight] of [[".pwa-markdown h2", "18px", "22.5px"], [".pwa-markdown p", "16px", "26.4px"], [".pwa-markdown p code", "14px", "21.7px"], [".pwa-code-block pre", "14px", "21.7px"], [".pwa-code-language", "13px", "18.2px"], [".pwa-turn-meta", "13px", "26.4px"]]) {
      const element = document.querySelector(selector)!;
      expect(element, selector).not.toBeNull();
      expect(getComputedStyle(element).fontSize, selector).toBe(size);
      expect(getComputedStyle(element).lineHeight, selector).toBe(lineHeight);
    }
    const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
    expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
  } finally {
    if (originalScheme === null) document.documentElement.removeAttribute("data-mantine-color-scheme");
    else document.documentElement.setAttribute("data-mantine-color-scheme", originalScheme);
    await screen.unmount();
  }
});

test("code blocks keep the copy button in a header so long lines stay readable on phones", async () => {
  await page.viewport(390, 844);
  const longLine = "shell.style.height = `${viewport.height}px`; shell.style.top = `${viewport.offsetTop}px`;";
  const answer: Extract<TimelineEvent, { kind: "assistant" }> = { ...assistantEvent, event_id: "code-answer", blocks: [{ type: "text", text: `Result:\n\n\`\`\`ts\n${longLine}\nconst done = true;\n\`\`\`` }] };
  const screen = await renderMessageList([eventItem(answer)]);
  try {
    await expect.element(screen.getByText("Result:")).toBeVisible();
    const block = document.querySelector<HTMLElement>(".pwa-code-block")!;
    const language = block.querySelector<HTMLElement>(".pwa-code-head .pwa-code-language")!;
    const copy = block.querySelector<HTMLElement>(".pwa-code-head .pwa-code-copy")!;
    const pre = block.querySelector<HTMLElement>("pre")!;
    const code = pre.querySelector<HTMLElement>("code")!;
    expect(language.textContent).toBe("ts");
    expect(pre.scrollWidth).toBeGreaterThan(pre.clientWidth);
    expect(Math.round(copy.getBoundingClientRect().bottom)).toBeLessThanOrEqual(Math.round(code.getBoundingClientRect().top) + 1);
    expect(Math.round(copy.getBoundingClientRect().width)).toBeGreaterThanOrEqual(44);
    expect(Math.round(copy.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
    expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
  } finally { await screen.unmount(); }
});

test("keeps inline code and tool names in neutral text while links keep the accent", async () => {
  const answer: Extract<TimelineEvent, { kind: "assistant" }> = { ...assistantEvent, event_id: "inline-answer", blocks: [{ type: "text", text: "Run `pnpm test` or read [the guide](https://example.com/guide)." }] };
  const screen = await renderMessageList([eventItem(toolEvent), eventItem(answer)]);
  try {
    await expect.element(screen.getByText("pnpm test")).toBeVisible();
    await expandToolGroups();
    const probe = document.createElement("span");
    probe.style.cssText = "color: var(--pwa-soft-ink); border-top: 1px solid var(--pwa-ink); background: var(--pwa-accent)";
    document.querySelector(".pwa-root")!.append(probe);
    const [softInk, ink, accent] = [getComputedStyle(probe).color, getComputedStyle(probe).borderTopColor, getComputedStyle(probe).backgroundColor];
    probe.remove();
    expect(getComputedStyle(document.querySelector(".pwa-markdown p code")!).color).toBe(softInk);
    expect(getComputedStyle(document.querySelector(".pwa-markdown a")!).color).toBe(accent);
    expect(getComputedStyle(document.querySelector(".pwa-tool-action-copy strong")!).color).toBe(ink);
  } finally { await screen.unmount(); }
});

test("collapsed process heads distinguish mixed tools from edits and expansion keeps the diff counts", async () => {
  const edit = (id: string) => eventItem({ ...toolEvent, tool: "edit", tool_call_id: id, event_id: id, args: { path: "notes.md" },
    result: { details: { patch: "--- a/notes.md\n+++ b/notes.md\n@@ -1 +1,2 @@\n-old\n+new\n+added" } } });
  await renderMessageList([eventItem(toolEvent), edit("first"), eventItem({ ...assistantEvent, blocks: [{ type: "text", text: "Next" }] }), edit("second"), edit("third"), runEndItem()]);
  expect(groupButton().querySelector(".pwa-process-status-slot svg")).toHaveClass("lucide-list-tree");
  expect(groupButton(1).querySelector(".pwa-process-status-slot svg")).toHaveClass("lucide-file-diff");
  await userEvent.click(groupButton());
  await expect.poll(() => document.querySelector(".pwa-tool-diff")?.textContent).toBe("+2−1");
});

test("groups adjacent tools of one turn including failures, and marks the failure on the group", async () => {
  const read = (id: string, path: string): Extract<TimelineEvent, { kind: "tool" }> => ({ ...toolEvent, event_id: id, tool_call_id: id, args: { path }, result: "ok" });
  const failed: Extract<TimelineEvent, { kind: "tool" }> = { ...toolEvent, event_id: "failed", tool_call_id: "failed", tool: "bash", args: { command: "pnpm lint" }, status: "error", error: "Lint failed" };
  const otherTurn: Extract<TimelineEvent, { kind: "tool" }> = { ...read("other-turn", "d.ts"), group_id: "group-2" };
  const reading: boolean[] = [];
  await liveList([...([read("a", "a.ts"), read("b", "b.ts"), failed, read("c", "c.ts"), read("d", "a.ts"), otherTurn].map(eventItem)), runEndItem()], { onReadingChange: value => reading.push(value) });
  const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
  // 另一轮的工具单独成组，不与本轮合并。
  expect(list.querySelectorAll(":scope > .pwa-process-group")).toHaveLength(2);
  expect(list.querySelectorAll(":scope > .pwa-tool-card")).toHaveLength(0);
  expect(groupButton().textContent).toBe("Read 3 files · Ran 1 command · 1 failed");
  expect(groupButton().querySelector(".pwa-process-status-slot.pwa-process-status-error")).not.toBeNull();
  expect(groupButton().querySelector(".pwa-process-alert")).toBeNull();
  expect(groupButton().getAttribute("aria-label")).toBe("Expand Read 3 files · Ran 1 command · 1 failed");
  await userEvent.click(groupButton());
  expect(groupButton().getAttribute("aria-label")).toBe("Collapse Read 3 files · Ran 1 command · 1 failed");
  expect(document.querySelectorAll(".pwa-process-group .pwa-tool-card")).toHaveLength(5);
  expect(document.querySelector(".pwa-process-group .pwa-tool-status-error")?.textContent).toBe("Error");
  expect(reading.at(-1)).toBe(true);
  await userEvent.click(groupButton());
  expect(reading.at(-1)).toBe(false);
});

test("a group without failures shows no failure marker", async () => {
  const read = (id: string, path: string): Extract<TimelineEvent, { kind: "tool" }> => ({ ...toolEvent, event_id: id, tool_call_id: id, args: { path }, result: "ok" });
  await liveList([read("a", "a.ts"), read("b", "b.ts")].map(eventItem).concat(runEndItem()));
  expect(groupButton().textContent).toBe("Read 2 files");
  expect(groupButton().querySelector(".pwa-process-alert")).toBeNull();
});

test("fades in content that arrives in a loading list, without replaying for updates or a first message", async () => {
  const animate = vi.spyOn(HTMLElement.prototype, "animate");
  let setState!: (state: { items: TimelineViewItem[]; loading: boolean }) => void;
  function Harness() {
    const [state, update] = useState<{ items: TimelineViewItem[]; loading: boolean }>({ items: [], loading: true });
    const listRef = useRef<HTMLDivElement>(null);
    const bottomRef = useRef<HTMLDivElement>(null);
    setState = update;
    return <MessageList items={state.items} loading={state.loading} hasEarlier listRef={listRef} bottomSentinelRef={bottomRef} onScroll={() => {}} />;
  }
  const screen = await renderPwa(<Harness />);
  const fades = () => animate.mock.contexts.filter((element) => (element as Element).classList.contains("pwa-message-list")).length;
  const first = eventItem({ ...assistantEvent, event_id: "first" });
  const second = eventItem({ ...assistantEvent, event_id: "second", timestamp: 2 });
  try {
    // 加载中的空列表只显示骨架，不叠加「加载更多」。
    expect(document.querySelector(".pwa-earlier-button")).toBeNull();
    flushSync(() => setState({ items: [first], loading: false }));
    expect(fades()).toBe(1);
    // 内容淡入取 --pwa-duration-content，比通用淡化长，肉眼能看到渐入过程。
    const fadeIndex = animate.mock.contexts.findIndex((element) => (element as Element).classList.contains("pwa-message-list"));
    expect(animate.mock.calls[fadeIndex]![1]).toMatchObject({ duration: readPwaMotionDuration("--pwa-duration-content") });
    // 骨架与内容在同一帧交接，淡入从约 1/3 可见度起始，不留全空帧。
    expect(animate.mock.calls[fadeIndex]![0]).toEqual([{ opacity: 0.32 }, { opacity: 1 }]);
    expect(document.querySelector(".pwa-earlier-button")).toBeNull();
    flushSync(() => setState({ items: [first, second], loading: false }));
    expect(fades()).toBe(1);
    flushSync(() => setState({ items: [], loading: false }));
    flushSync(() => setState({ items: [first], loading: false }));
    expect(fades()).toBe(1);
  } finally {
    animate.mockRestore();
    await screen.unmount();
  }
});

/** 本地压缩提示必须停在发生时的记录之后，不随新消息漂到列表末尾。 */
test("compaction notices stay anchored behind the record they followed", async () => {
  const first = { ...assistantEvent, event_id: "notice-first", event_seq: 1, blocks: [{ type: "text" as const, text: "Before notice" }] };
  const later = { ...assistantEvent, event_id: "notice-later", event_seq: 2, blocks: [{ type: "text" as const, text: "After notice" }] };
  const notice = { id: "notice-1", sessionId: "session-1", afterSeq: 1, kind: "failed" as const };
  const { update } = await liveList([eventItem(first)], { notices: [notice] });
  const noticeRow = () => document.querySelector<HTMLElement>(".pwa-compaction-notice")!;
  const messageWith = (text: string) => [...document.querySelectorAll<HTMLElement>(".pwa-message")].find(row => row.textContent?.includes(text))!;
  expect(noticeRow().textContent).toBe("Could not compact context.");
  expect(noticeRow().classList.contains("is-error")).toBe(true);
  expect(messageWith("Before notice").compareDocumentPosition(noticeRow()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  await update([eventItem(first), eventItem(later)]);
  expect(noticeRow()).not.toBeNull();
  expect(messageWith("Before notice").compareDocumentPosition(noticeRow()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(noticeRow().compareDocumentPosition(messageWith("After notice")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("running compaction row follows the last record", async () => {
  const screen = await renderMessageList([eventItem({ ...assistantEvent, event_id: "compaction-body", event_seq: 1, blocks: [{ type: "text" as const, text: "Ready" }] })], { compacting: true });
  try {
    const row = document.querySelector<HTMLElement>(".pwa-compaction-status")!;
    const message = [...document.querySelectorAll<HTMLElement>(".pwa-message")].find(item => item.textContent?.includes("Ready"))!;
    expect(row.textContent).toContain("Compacting context…");
    expect(message.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  } finally { await screen.unmount(); }
});

test.each([false, true])("compaction crossfades in its slot without a stale status (reduced motion: %s)", async reduce => {
  if (reduce) await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  const first = eventItem({ ...assistantEvent, event_seq: 1 });
  const { update, screen } = await liveList([first], { compacting: true });
  try {
    const before = document.querySelector(".pwa-compaction-status")!.getBoundingClientRect();
    const notice = { id: "compact-failed", sessionId: "session-1", afterSeq: 1, kind: "failed" as const };
    await update([first], { notices: [notice] });
    const row = document.querySelector<HTMLElement>(".pwa-compaction-notice")!;
    const exit = row.querySelector<HTMLElement>(".pwa-activity-retiring")!;
    expect(exit.inert).toBe(true);
    expect(exit.getAttribute("aria-hidden")).toBe("true");
    expect(exit.querySelector(".pwa-spin")).toBeNull();
    expect(exit.getAnimations()[0]?.effect?.getTiming().duration).toBe(readPwaMotionDuration("--pwa-duration-fade"));
    expect(row.querySelector(".pwa-compaction-result")?.textContent).toBe("Could not compact context.");
    expect(document.querySelector(".pwa-compaction-status")).toBeNull();
    expect(row.getBoundingClientRect().top).toBe(before.top);
    expect(row.getBoundingClientRect().height).toBe(before.height);
    // 新一轮压缩不排队播放上一次的旧旋转图标，真实终态仍锚在原记录之后。
    await update([first], { notices: [notice], compacting: true });
    expect(row.querySelector(".pwa-activity-retiring")).toBeNull();
    expect(row.querySelector(".pwa-compaction-result")?.getAnimations()).toHaveLength(0);
  } finally {
    await screen.unmount();
    if (reduce) await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});

test.each([true, false])("a visible Working only hands off in place (completion has copy: %s)", async withCopy => {
  const output = withCopy ? eventItem({ ...assistantEvent, blocks: [{ type: "text", text: "Done" }] }) : eventItem(toolEvent);
  const { update, screen } = await liveList([output], { running: true });
  try {
    const visual = () => workingShown()?.querySelector<HTMLElement>(".pwa-turn-activity-working");
    await expect.poll(() => visual() && getComputedStyle(visual()!).opacity).toBe("1");
    const replyRect = () => document.querySelector(".pwa-message.assistant")!.getBoundingClientRect();
    const workingRect = workingShown()!.getBoundingClientRect();
    const before = withCopy ? { reply: replyRect(), workingTop: workingRect.top } : null;
    await update([output, runEndItem()], { running: false });
    expect(activitySlot()).toBeNull();
    const meta = document.querySelector(".pwa-turn-meta")!;
    expect(meta.querySelector("time")).not.toBeNull();
    const retiring = () => meta.querySelector(".pwa-activity-retiring[inert][aria-hidden='true']");
    if (before) {
      const after = replyRect();
      expect(after.top).toBeCloseTo(before.reply.top, 1);
      expect(after.bottom).toBeCloseTo(before.reply.bottom, 1);
      const metaTop = meta.getBoundingClientRect().top;
      expect(before.workingTop - before.reply.bottom).toBeCloseTo(8, 1);
      expect(metaTop - after.bottom).toBeCloseTo(8, 1);
      expect(metaTop).toBeCloseTo(before.workingTop, 1);
    }
    expect(meta.getBoundingClientRect().top).toBeCloseTo(workingRect.top, 1);
    expect(meta.getBoundingClientRect().height).toBeCloseTo(workingRect.height, 1);
    expect(retiring()?.textContent).toBe("Working…");
    expect(retiring()?.getAnimations()[0]?.effect?.getTiming().duration).toBe(readPwaMotionDuration("--pwa-duration-fade"));
    await expect.poll(retiring).toBeNull();
  } finally { await screen.unmount(); }
});

test("holds the scrollbar while earlier records load and releases it afterwards", async () => {
  const loading = await renderMessageList([eventItem(assistantEvent)], { hasEarlier: true, loadingEarlier: true, onLoadEarlier: () => {} });
  try {
    // 加载更早记录会改变内容高度，滚动条长度瞬变；期间抑制显示，避免看到滑块突然变短。
    expect(document.querySelector(".pwa-message-list")!.hasAttribute("data-scroll-hold")).toBe(true);
  } finally { await loading.unmount(); }

  const idle = await renderMessageList([eventItem(assistantEvent)], { hasEarlier: true, loadingEarlier: false, onLoadEarlier: () => {} });
  try {
    expect(document.querySelector(".pwa-message-list")!.hasAttribute("data-scroll-hold")).toBe(false);
  } finally { await idle.unmount(); }
});

test("shows the delayed earlier-records loader with a spinner matching its status text", async () => {
  const screen = await renderMessageList([eventItem(assistantEvent)], { hasEarlier: true, loadingEarlier: true, onLoadEarlier: () => {} });
  try {
    // 300ms 内完成不显示；出现后图标与状态文字同号，实际线宽保持 1.5px。
    await expect.poll(() => document.querySelector(".pwa-earlier-loading svg"), { timeout: 3000 }).not.toBeNull();
    const icon = document.querySelector(".pwa-earlier-loading svg")!;
    const fontSize = Math.round(Number.parseFloat(getComputedStyle(document.querySelector(".pwa-earlier-loading")!).fontSize));
    expect(Math.round(Number.parseFloat(getComputedStyle(icon).width))).toBe(fontSize);
    expect(Math.round(Number.parseFloat(getComputedStyle(icon).height))).toBe(fontSize);
    expect(getComputedStyle(icon.firstElementChild!).vectorEffect).toBe("non-scaling-stroke");
    expect(Number.parseFloat(getComputedStyle(icon.firstElementChild!).strokeWidth)).toBe(1.5);
    const status = icon.parentElement!;
    expect(getComputedStyle(status).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(getComputedStyle(icon).color).toBe(getComputedStyle(status).color);
    const row = document.querySelector("[data-viewport-row]")!;
    const y = row.getBoundingClientRect().top;
    const transforms = new Set<string>();
    for (let frame = 0; frame < 6; frame++) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      transforms.add(getComputedStyle(icon).transform);
      expect(status.getBoundingClientRect().bottom).toBeLessThanOrEqual(y);
      expect(row.getBoundingClientRect().top).toBe(y);
    }
    expect(transforms.size).toBeGreaterThan(1);
  } finally { await screen.unmount(); }
});

test("streaming reply fades in only newly shown text and keeps each fade's start through re-renders", async () => {
  const streaming: TimelinePartial = { protocol_version: 2, type: "timeline_partial", session_id: "session-1", leaf_id: "history-1", group_id: "group-1", partial_id: "answer:assistant:0", kind: "assistant", status: "delta", delta: "First paragraph." };
  const { screen, update } = await liveList([partialItem(streaming)]);
  try {
    const row = () => document.querySelector<HTMLElement>(".pwa-message.assistant")!;
    await expect.element(page.elementLocator(row())).toBeVisible();
    // 首次挂载的已有正文不重播淡入。
    expect(row().querySelector(".pwa-stream-reveal")).toBeNull();
    await update([partialItem({ ...streaming, delta: "First paragraph. More" })]);
    const first = row().querySelector<HTMLElement>(".pwa-stream-reveal")!;
    expect(first.textContent).toBe(" More");
    const start = first.getAnimations()[0]?.startTime;
    expect(start).not.toBeNull();
    await update([partialItem({ ...streaming, delta: "First paragraph. More text\n\nSecond" })]);
    const spans = [...row().querySelectorAll<HTMLElement>(".pwa-stream-reveal")];
    expect(spans.map(span => span.textContent)).toEqual([" More", " text", "Second"]);
    expect(spans[0].getAnimations()[0]?.startTime).toBe(start);
    expect([...row().querySelectorAll(".pwa-markdown > p")].map(node => node.textContent)).toEqual(["First paragraph. More text", "Second"]);
    const formal: TimelineEvent = { ...assistantEvent, blocks: [{ type: "text", text: "First paragraph. More text\n\nSecond" }] };
    await update([eventItem(formal)]);
    await expect.poll(() => document.querySelector(".pwa-message.assistant.partial")).toBeNull();
    expect([...row().querySelectorAll(".pwa-markdown > p")].map(node => node.textContent)).toEqual(["First paragraph. More text", "Second"]);
  } finally { await screen.unmount(); }
});

test.each([1280, 390])("only a completion followed immediately by the next question gets extra space at %ipx", async width => {
  await page.viewport(width, 844);
  const turn = (index: number) => {
    const id = `turn-${index}`;
    const start = index * 10;
    const shared = { session_id: "session-1", leaf_id: "history-1", group_id: id, timestamp: start };
    const user = eventItem({ ...shared, event_id: `user-${id}`, event_seq: start, message_id: `user-${id}`, kind: "user",
      origin: "pwa", sender_ref: "self", status: "committed", delivery: "normal", blocks: [{ type: "text", text: `Question ${index}` }] });
    const reply = eventItem({ ...shared, event_id: `reply-${id}`, event_seq: start + 2, kind: "assistant", status: "complete", blocks: [{ type: "text", text: `Reply ${index}` }] });
    const end = eventItem({ ...shared, event_id: `end-${id}`, event_seq: start + 3, kind: "run_end", status: "complete" });
    return { user, reply, end };
  };
  const [first, second, third] = [turn(1), turn(2), turn(3)];
  const call = eventItem({ ...toolEvent, group_id: "turn-1", event_seq: 11, args: { path: "src/check.ts" } });
  const beforeNextTurn = [first.user, call, first.reply, first.end, second.user, second.reply];
  const items = [...beforeNextTurn, third.user, third.reply];
  const { screen, update } = await liveList(items, { running: true });
  try {
    const list = document.querySelector(".pwa-message-list")!;
    const rows = (selector: string) => [...list.querySelectorAll(`:scope > ${selector}`)];
    const metas = () => rows(".pwa-turn-meta");
    const [user1, user2, user3] = rows(".pwa-user-row");
    const [reply1, reply2, reply3] = rows(".pwa-message.assistant");
    for (const paragraph of [user1!.querySelector("p")!, reply1!.querySelector(".pwa-markdown p")!]) {
      expect(getComputedStyle(paragraph).fontFamily).toContain("sans-serif");
    }
    const gap = (before: Element, after: Element) => Math.round(after.getBoundingClientRect().top - before.getBoundingClientRect().bottom);
    const head = groupButton();
    const group = head.closest(".pwa-process-group")!;
    const turnGap = 16;
    const regularGap = 12;
    const compactGap = 8;
    const firstMeta = metas()[0]!;
    expect(metas()).toHaveLength(1);
    expect(firstMeta.nextElementSibling).toBe(user2);
    expect(gap(firstMeta, user2!)).toBe(turnGap);
    expect(gap(user2!, reply2!)).toBe(regularGap);
    expect(gap(reply2!, user3!)).toBe(regularGap);
    expect(gap(user3!, reply3!)).toBe(regularGap);
    const activity = rows(".pwa-turn-activity")[0]!;
    expect(gap(reply3!, activity)).toBe(compactGap);

    const closedHeight = group.getBoundingClientRect().height;
    expect(gap(user1!, group)).toBe(regularGap);
    expect(gap(group, reply1!)).toBe(compactGap);
    await userEvent.click(head);
    await expect.poll(() => group.querySelector(".pwa-process-details[data-open]")).not.toBeNull();
    const details = group.querySelector(".pwa-process-details")!;
    await Promise.allSettled(group.getAnimations({ subtree: true }).filter(animation =>
      Number.isFinite(animation.effect?.getComputedTiming().endTime ?? Infinity)).map(animation => animation.finished));
    expect(group.getBoundingClientRect().height).toBeGreaterThan(closedHeight);
    expect(gap(user1!, group)).toBe(regularGap);
    expect(gap(details, reply1!)).toBe(compactGap);
    await userEvent.click(head);
    await expect.poll(() => group.querySelector(".pwa-process-details")).toBeNull();
    expect(group.getBoundingClientRect().height).toBe(closedHeight);
    expect(gap(user1!, group)).toBe(regularGap);
    expect(gap(group, reply1!)).toBe(compactGap);

    const ended = [...beforeNextTurn, second.end, third.user, third.reply];
    const notice = { id: "between-turns", sessionId: "session-1", afterSeq: 23, kind: "failed" as const };
    await update(ended, { running: true, notices: [notice] });
    expect(metas()).toHaveLength(2);
    const secondMeta = metas()[1]!;
    const noticeRow = rows(".pwa-compaction-notice")[0]!;
    expect(secondMeta.nextElementSibling).toBe(noticeRow);
    expect(gap(secondMeta, noticeRow)).toBe(regularGap);
    expect(gap(noticeRow, user3!)).toBe(regularGap);
    await update(ended, { running: true });
    expect(secondMeta.nextElementSibling).toBe(user3);
    expect(gap(secondMeta, user3!)).toBe(turnGap);
    expect(gap(reply3!, activity)).toBe(compactGap);
  } finally { await screen.unmount(); }
});

test.each([1280, 390])("only directly adjacent same-turn reply and process edges stay compact through expansion and exit at %ipx", async width => {
  await page.viewport(width, 844);
  const reply = (id: string, seq: number, groupId = toolEvent.group_id) => eventItem({
    ...assistantEvent, event_id: id, event_seq: seq, group_id: groupId, blocks: [{ type: "text", text: id }],
  });
  const tool = (id: string, seq: number) => eventItem({ ...toolEvent, event_id: id, event_seq: seq, tool_call_id: id });
  const emptyThinking = eventItem({ ...assistantEvent, event_id: "trace", event_seq: 17, group_id: "trace-turn",
    blocks: [{ type: "thinking", text: "" }] });
  const items = [reply("Earlier reply", 10, "earlier-turn"), tool("first", 11), tool("second", 12), reply("Middle reply", 13),
    tool("third", 14), reply("Later reply", 15, "later-turn"), reply("Before trace", 16, "trace-turn"), emptyThinking, reply("After trace", 18, "trace-turn")];
  const { screen, update } = await liveList(items);
  try {
    const list = document.querySelector(".pwa-message-list")!;
    const [earlier, middle, later, beforeTrace, afterTrace] = list.querySelectorAll(":scope > .pwa-message.assistant");
    const heads = [groupButton(0), groupButton(1)];
    const [before, after] = heads.map(head => head.closest(".pwa-process-group")!);
    const trace = list.querySelector(".pwa-process-head-static")!.closest(".pwa-process-group")!;
    const gap = (left: Element, right: Element) => Math.round(right.getBoundingClientRect().top - left.getBoundingClientRect().bottom);
    const middleGaps = () => [gap(before!, middle!), gap(middle!, after!)];
    const regularGap = 12;
    const compactGaps = [8, 8];

    // 跨轮即使缺少完成行、DOM 直接相邻，也保留常规间距。
    expect(earlier!.nextElementSibling).toBe(before);
    expect(after!.nextElementSibling).toBe(later);
    expect([gap(earlier!, before!), gap(after!, later!)]).toEqual([regularGap, regularGap]);
    expect([gap(beforeTrace!, trace), gap(trace, afterTrace!)]).toEqual([regularGap, regularGap]);
    expect(middleGaps()).toEqual(compactGaps);
    const bodyLineHeight = parseFloat(getComputedStyle(middle!).lineHeight);
    for (const head of heads) expect(head.getBoundingClientRect().height).toBeCloseTo(bodyLineHeight, 1);
    expect(trace.getBoundingClientRect().height).toBeCloseTo(bodyLineHeight, 1);
    expect(middle!.getBoundingClientRect().height).toBe(earlier!.getBoundingClientRect().height);

    for (const head of heads) {
      const group = head.closest(".pwa-process-group")!;
      await userEvent.click(head);
      await expect.poll(() => group.querySelector(".pwa-process-details[data-open]")).not.toBeNull();
      expect(middleGaps()).toEqual(compactGaps);
      await Promise.allSettled(group.getAnimations({ subtree: true }).filter(animation =>
        Number.isFinite(animation.effect?.getComputedTiming().endTime ?? Infinity)).map(animation => animation.finished));
      flushSync(() => head.click());
      expect(group.querySelector(".pwa-process-details[inert]")).not.toBeNull();
      expect(middleGaps()).toEqual(compactGaps);
      await expect.poll(() => group.querySelector(".pwa-process-details")).toBeNull();
      expect(middleGaps()).toEqual(compactGaps);
    }

    // 投影相邻不等于实际相邻：两侧插入本地提示或记录缺口后，正文恢复常规外边距。
    await update(items, { notices: [{ id: "before-reply", sessionId: toolEvent.session_id, afterSeq: 12, kind: "failed" }], gapBefore: new Set(["third"]) });
    const notice = list.querySelector(".pwa-compaction-notice")!;
    const gapRow = list.querySelector(".pwa-timeline-gap")!;
    expect(notice.nextElementSibling).toBe(middle);
    expect(gapRow.previousElementSibling).toBe(middle);
    expect(gap(notice, middle!)).toBe(regularGap);
    expect(getComputedStyle(middle!).marginBottom).toBe(`${regularGap}px`);
  } finally { await screen.unmount(); }
});

test("completion times stay one per turn without stale rows while earlier turns split by compaction are prepended", async () => {
  const at = (n: number, step: number) => n * 10 + step;
  const event = (fields: Record<string, unknown>): TimelineViewItem => eventItem({ session_id: "session-1", leaf_id: "history-1", ...fields } as TimelineEvent);
  /** 一轮：提问、回复、中途压缩（不带轮次）、续跑回复、出错结束。 */
  const turn = (n: number): TimelineViewItem[] => [
    event({ event_id: `u${n}`, event_seq: at(n, 1), timestamp: at(n, 1), group_id: `g${n}`, kind: "user", message_id: `u${n}`, blocks: [{ type: "text", text: `Question ${n}` }], origin: "pwa", sender_ref: "me", delivery: "normal", status: "committed" }),
    event({ event_id: `a${n}`, event_seq: at(n, 2), timestamp: at(n, 2), group_id: `g${n}`, kind: "assistant", status: "complete", blocks: [{ type: "text", text: `Answer ${n}` }] }),
    event({ event_id: `c${n}`, event_seq: at(n, 3), timestamp: at(n, 3), kind: "compaction", payload: "Summary", truncated: false }),
    event({ event_id: `b${n}`, event_seq: at(n, 4), timestamp: at(n, 4), group_id: `g${n}`, kind: "assistant", status: "complete", blocks: [{ type: "text", text: `Retry ${n}` }] }),
    event({ event_id: `e${n}`, event_seq: at(n, 5), timestamp: at(n, 5), group_id: `g${n}`, kind: "run_end", status: "error" }),
  ];
  const turns = (from: number) => Array.from({ length: 7 - from }, (_, index) => turn(from + index)).flat();
  const duplicateKeys = vi.spyOn(console, "error").mockImplementation(() => {});
  const { screen, update } = await liveList(turns(5));
  try {
    const metas = () => [...document.querySelectorAll(".pwa-turn-meta")].map(meta => meta.getAttribute("data-viewport-completion"));
    expect(metas()).toEqual(["g5", "g6"]);
    // 每次前插都是一次列表更新；重复 key 会让 React 留下旧节点，时间点越积越多。
    for (let from = 4; from >= 1; from -= 1) {
      await update(turns(from));
      expect(metas()).toEqual(Array.from({ length: 7 - from }, (_, index) => `g${from + index}`));
    }
    expect(duplicateKeys.mock.calls.filter(call => String(call[0]).includes("same key"))).toHaveLength(0);
  } finally {
    duplicateKeys.mockRestore();
    await screen.unmount();
  }
});
