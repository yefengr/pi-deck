import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { beforeEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { renderPwa } from "@/test/browser/render";
import type { TimelineEvent, TimelinePartial } from "@/lib/pi-deck/protocol-v2/schema";
import type { TimelinePending, TimelineViewItem } from "@/lib/pwa/timeline-runtime";
import { timelineToolKey } from "@/lib/pwa/timeline-presentation";
import { MessageList } from "./message-list";

const protection = vi.hoisted(() => ({ readerEntryKey: undefined as string | undefined }));
vi.mock("./use-process-presentation", async importOriginal => {
  const actual = await importOriginal<typeof import("./use-process-presentation")>();
  return { ...actual, useProcessPresentation: (options: Parameters<typeof actual.useProcessPresentation>[0]) => {
    // 注入非手动的 Reader 保护输入；保留真实状态推导与组件动画。
    return actual.useProcessPresentation({ ...options, readerEntryKey: protection.readerEntryKey ?? options.readerEntryKey });
  } };
});

type ListProps = Parameters<typeof MessageList>[0];
const base = { session_id: "session-1", leaf_id: "leaf-1", group_id: "group-1" };
const toolRunning: TimelineViewItem = { kind: "partial", createdAt: 0, partial: {
  protocol_version: 2, type: "timeline_partial", ...base, kind: "tool", partial_id: "tool:tool-1", tool_call_id: "tool-1", tool: "read", args: { path: "README.md" }, status: "running",
} satisfies TimelinePartial };
const toolDone: TimelineViewItem = { kind: "event", event: { ...base, event_id: "tool-event", timestamp: 1, kind: "tool", tool_call_id: "tool-1", tool: "read", args: { path: "README.md" }, truncated: false, status: "complete", result: {} } satisfies TimelineEvent };
const reply = (id: string, text: string): TimelineViewItem => ({ kind: "event", event: { ...base, event_id: id, timestamp: 2, kind: "assistant", status: "complete", blocks: [{ type: "text", text }] } });
const runEnd: TimelineViewItem = { kind: "event", event: { ...base, event_id: "run-end", timestamp: 10, kind: "run_end", status: "complete" } };
const pending = (id: string): TimelinePending => ({ kind: "pending", id, clientRequestId: id, requestId: id, text: `Message ${id}`, createdAt: 1, delivery: "pending" });

/** 列表内容坐标中的位置：跟随滚动会整体移动内容，按内容坐标比较才能判断元素本身是否移动。 */
function contentTop(element: Element): number {
  const list = element.closest(".pwa-message-list")!;
  return Math.round(element.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop);
}

beforeEach(async () => {
  protection.readerEntryKey = undefined;
  await page.viewport(1280, 900);
});

async function liveList(initial: TimelineViewItem[], overrides: Partial<ListProps> = {}) {
  let setItems!: (items: TimelineViewItem[]) => void;
  let setProps!: (props: Partial<ListProps>) => void;
  function Harness() {
    const [items, update] = useState(initial);
    const [props, updateProps] = useState(overrides);
    setItems = update;
    setProps = updateProps;
    const listRef = useRef<HTMLDivElement>(null);
    const bottomRef = useRef<HTMLDivElement>(null);
    return <main className="pwa-main" style={{ width: "100vw", height: "100vh" }}><MessageList items={items} hasEarlier={false} isLive listRef={listRef} bottomSentinelRef={bottomRef} onScroll={() => {}} onRetryFailed={() => {}} onCheckStatus={() => {}} onCancelQueued={() => {}} {...props} /></main>;
  }
  const screen = await renderPwa(<Harness />);
  return { screen, update: (items: TimelineViewItem[], props?: Partial<ListProps>) => flushSync(() => { setItems(items); if (props) setProps(props); }) };
}

test.each([1280, 390])("S1: empty hint stays in place; bubble and Working enter together at %ipx", async width => {
  await page.viewport(width, 900);
  const { screen, update } = await liveList([], { topNotice: "Pi switched to a new session" });
  const hint = document.querySelector<HTMLElement>(".pwa-chat-new-content")!;
  const settledTop = contentTop(hint);
  const animate = vi.spyOn(Element.prototype, "animate");
  try {
    const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
    const slot = list.querySelector<HTMLElement>(".pwa-chat-empty-slot")!;
    const notice = list.querySelector<HTMLElement>(".pwa-timeline-notice")!;
    const listRect = list.getBoundingClientRect();
    const slotRect = slot.getBoundingClientRect();
    const noticeRect = notice.getBoundingClientRect();
    const hintRect = hint.getBoundingClientRect();
    expect(list.scrollHeight).toBe(list.clientHeight);
    expect(noticeRect.top).toBeGreaterThanOrEqual(listRect.top);
    expect(noticeRect.bottom).toBeLessThanOrEqual(slotRect.top);
    expect(Math.abs((hintRect.top + hintRect.bottom) / 2 - (slotRect.top + slotRect.bottom) / 2)).toBeLessThanOrEqual(1);
    expect(getComputedStyle(list).display).toBe("flex");
    update([pending("first")], { immediateWorking: true, topNotice: "Pi switched to a new session" });
    expect(getComputedStyle(list).display).toBe("block");
    expect(contentTop(hint)).toBe(settledTop);
    expect(getComputedStyle(hint).transitionDuration).toBe("0.2s");
    expect(slot.inert).toBe(true);
    expect(slot.getBoundingClientRect().height).toBe(0);
    const row = document.querySelector<HTMLElement>(".pwa-user-row")!;
    const working = document.querySelector<HTMLElement>(".pwa-turn-activity[data-working]")!;
    expect(getComputedStyle(row).visibility).toBe("hidden");
    expect(getComputedStyle(working).visibility).toBe("hidden");
    const rowTop = contentTop(row);
    await expect.poll(() => document.querySelector(".pwa-chat-empty-slot")).toBeNull();
    expect(contentTop(row)).toBe(rowTop);
    expect(getComputedStyle(row).visibility).toBe("visible");
    expect(getComputedStyle(working).visibility).toBe("visible");
    const firstFrame = animate.mock.contexts.indexOf(row);
    expect(firstFrame).toBeGreaterThanOrEqual(0);
    expect(animate.mock.contexts[firstFrame + 1]).toBe(working);
    expect(animate.mock.calls[firstFrame]).toEqual(animate.mock.calls[firstFrame + 1]);
    update([pending("first"), pending("second")]);
    expect(getComputedStyle(document.querySelectorAll<HTMLElement>(".pwa-message.user")[1]!).animationName).toBe("pwa-row-enter");
  } finally { animate.mockRestore(); await screen.unmount(); }
});

test("S1b: a known first reply enters with the bubble instead of replaying Working", async () => {
  const { screen, update } = await liveList([]);
  update([pending("first")], { immediateWorking: true });
  update([pending("first"), reply("reply-1", "Fast output")], { running: true, immediateWorking: false });
  const output = document.querySelector<HTMLElement>(".pwa-message.assistant")!;
  expect(getComputedStyle(output).visibility).toBe("hidden");
  await expect.poll(() => document.querySelector(".pwa-chat-empty-slot")).toBeNull();
  expect(getComputedStyle(output).visibility).toBe("visible");
  expect(document.querySelector(".pwa-turn-activity[data-working]")).toBeNull();
  await screen.unmount();
});

test("S2: a new reply delays its entrance when a protected group actually collapses", async () => {
  protection.readerEntryKey = timelineToolKey({ ...base, tool_call_id: "tool-1" });
  const { screen, update } = await liveList([toolRunning], { running: true });
  expect(document.querySelector("button.pwa-process-head")?.getAttribute("aria-expanded")).toBe("true");
  protection.readerEntryKey = undefined;
  update([toolDone, reply("reply-1", "After the tools.")]);
  expect(document.querySelector("button.pwa-process-head")?.getAttribute("aria-expanded")).toBe("false");
  expect(document.querySelector<HTMLElement>(".pwa-process-details")?.dataset.exit).toBe("settle");
  const row = document.querySelector<HTMLElement>(".pwa-message.assistant")!;
  expect(row.classList.contains("pwa-row-enter")).toBe(true);
  expect(row.classList.contains("pwa-enter-after-settle")).toBe(true);
  expect(getComputedStyle(row).animationDelay).toBe(`${Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--pwa-duration-collapse-settle")) / 1000}s`);
  // 收起之后同一轮再出现的正文不再等待。
  update([toolDone, reply("reply-1", "After the tools."), reply("reply-2", "More text.")]);
  const later = document.querySelectorAll<HTMLElement>(".pwa-message.assistant")[1]!;
  expect(later.classList.contains("pwa-row-enter")).toBe(true);
  expect(later.classList.contains("pwa-enter-after-settle")).toBe(false);
  await screen.unmount();
});

test("S2b: a default-collapsed group does not animate out or delay the first streamed text", async () => {
  const replyPartial = (delta: string): TimelineViewItem => ({ kind: "partial", createdAt: 2, partial: {
    protocol_version: 2, type: "timeline_partial", ...base, kind: "assistant", partial_id: "reply-1:assistant:0", status: "delta", delta,
  } satisfies TimelinePartial });
  const { screen, update } = await liveList([toolRunning], { running: true });
  const head = document.querySelector("button.pwa-process-head")!;
  expect(head.getAttribute("aria-expanded")).toBe("false");
  expect(document.querySelector(".pwa-process-details")).toBeNull();
  // 空白不占正文行；首批可见字素到达后按普通入场节奏显示。
  update([toolDone, replyPartial("\n")]);
  expect(document.querySelector(".pwa-message.assistant")).toBeNull();
  update([toolDone, replyPartial("\nAf")]);
  expect(head.getAttribute("aria-expanded")).toBe("false");
  expect(document.querySelector(".pwa-process-details")).toBeNull();
  const row = document.querySelector<HTMLElement>(".pwa-message.assistant.partial")!;
  expect(row.textContent).toContain("Af");
  expect(row.classList.contains("pwa-row-enter")).toBe(true);
  expect(row.classList.contains("pwa-enter-after-settle")).toBe(false);
  expect(getComputedStyle(row).animationDelay).toBe("0s");
  await screen.unmount();
});

test.each([false, true])("S3: completion only waits for a real collapse (initially protected: %s), and loaded turns do not replay", async protectedReading => {
  if (protectedReading) protection.readerEntryKey = timelineToolKey({ ...base, tool_call_id: "tool-1" });
  const { screen, update } = await liveList([toolRunning], { running: true });
  expect(document.querySelector("button.pwa-process-head")?.getAttribute("aria-expanded")).toBe(String(protectedReading));
  protection.readerEntryKey = undefined;
  update([toolDone, runEnd], { running: false });
  expect(document.querySelector("button.pwa-process-head")?.getAttribute("aria-expanded")).toBe("false");
  const meta = document.querySelector<HTMLElement>(".pwa-turn-meta")!;
  expect(meta.classList.contains("pwa-turn-meta-in")).toBe(true);
  expect(meta.classList.contains("pwa-enter-after-settle")).toBe(protectedReading);
  await screen.unmount();

  const loaded = await liveList([toolDone, runEnd]);
  const restored = document.querySelector<HTMLElement>(".pwa-turn-meta")!;
  expect(restored.classList.contains("pwa-turn-meta-in")).toBe(false);
  await loaded.screen.unmount();
});
