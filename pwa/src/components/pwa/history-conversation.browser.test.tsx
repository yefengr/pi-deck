import { useLayoutEffect, useRef } from "react";
import { ATTACHMENT_MESSAGE_TYPE, ATTACHMENT_METADATA_TYPE } from "@pi-deck/protocol/session";
import { flushSync } from "react-dom";
import { afterEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { positionKey } from "@/lib/pwa/session-position-store";
import { projectTimeline } from "@/lib/pwa/timeline-presentation";
import { renderPwa } from "@/test/browser/render";
import { HistoryConversation } from "./workspace-content";
import type { PeerChannel } from "@/lib/pi-deck/peer-channel";
import type { TimelineEvent } from "@/lib/pi-deck/protocol-v2/schema";
import type { ThinkingLevel } from "@/lib/pi-deck/types";
import type { ManagedHistorySource } from "@/lib/pwa/read-worktree-history";
import { loadTimeline } from "@/lib/pwa/timeline-store";
import { SCROLL_IDLE_MS } from "@/lib/pwa/scroll-idle-gate";
import { useTimeline } from "@/lib/pwa/use-timeline";
import type { TimelineSessionPosition } from "@/lib/pwa/use-timeline-viewport";

vi.mock("@/lib/pwa/timeline-store", () => ({
  bindLiveHistory: () => async (write: () => Promise<void>) => { await write(); return true; },
  readAttachments: vi.fn(async () => {}),
  loadTimeline: vi.fn(async () => []), mergeTimelineEvents: vi.fn(async () => {}), replaceTimelineEvents: vi.fn(async () => {}), latestTimelineEvent: vi.fn(async () => null), discardTimelineEventsAfter: vi.fn(async () => {}),
  ensureTimelineBranchCheckpoint: vi.fn(async () => null), clearTimelineBranchCheckpoint: vi.fn(async () => {}),
  TimelineStoreConflictError: class extends Error {},
}));

const target = { deviceId: "device", endpointId: "endpoint", sessionId: "history" };

function record(seq: number): TimelineEvent {
  return { session_id: "history", leaf_id: "generation", event_id: `s-${seq}`, event_seq: seq, group_id: `g-${seq}`, timestamp: 10 + seq, kind: "assistant", status: "complete", blocks: [{ type: "text", text: `Saved record ${seq}` }] };
}
function savedRecords(count: number): TimelineEvent[] { return Array.from({ length: count }, (_, index) => record(index + 1)); }
function sequenced(sequences: number[]): TimelineEvent[] { return sequences.map(record); }
function runEnd(seq: number, groupId = `g-${seq}`): TimelineEvent {
  return { session_id: "history", leaf_id: "generation", event_id: `s-${seq}`, event_seq: seq, group_id: groupId, timestamp: 10 + seq, kind: "run_end", status: "complete" };
}

let api: ReturnType<typeof useTimeline>;
type HarnessProps = { height: number; modelName: string | null; thinking: ThinkingLevel; managed?: boolean };
function Harness({ height, modelName, thinking, managed }: HarnessProps) {
  const channelRef = useRef<PeerChannel | null>(null);
  const timeline = useTimeline({ channelRef, reportHistoryFailure: () => {} });
  useLayoutEffect(() => { api = timeline; });
  const preview = managed ? { initialBudget: timeline.initialBudget, cachedPreview: timeline.cachedPreview } : {};
  return <main className="pwa-main" style={{ height, display: "flex", flexDirection: "column" }}>
    <HistoryConversation sourceKey="history-harness" {...preview} items={timeline.items} readingSlice={timeline.readingSlice} onLoadLater={timeline.loadLater} savedEvents={timeline.history?.events ?? []} hasEarlier={timeline.hasEarlier} loadingEarlier={timeline.loadingEarlier} loadEarlierFailed={timeline.loadEarlierFailed} onLoadEarlier={timeline.loadEarlier} loading={timeline.history?.status === "loading"} viewport={timeline} modelName={modelName} thinking={thinking} />
  </main>;
}

type RenderOptions = { saved?: TimelineEvent[] | Promise<TimelineEvent[]>; restore?: { shown: number; position: TimelineSessionPosition }; height?: number; modelName?: string | null; thinking?: ThinkingLevel };

/** 与工作区相同：打开只读历史，切回时先按已展开条数读出，再按行恢复阅读位置。 */
async function renderHistory({ saved = savedRecords(30), restore, height = 500, modelName = null, thinking = "off" }: RenderOptions = {}) {
  vi.mocked(loadTimeline).mockReturnValueOnce(Promise.resolve(saved));
  const screen = await renderPwa(<Harness height={height} modelName={modelName} thinking={thinking} />);
  flushSync(() => {
    void api.openHistory(target, restore?.shown);
    api.restoreSessionPosition(restore?.position ?? null);
  });
  return screen;
}

afterEach(async () => { vi.mocked(loadTimeline).mockReset().mockResolvedValue([]); await page.viewport(1280, 900); });

function list(): HTMLDivElement { return document.querySelector<HTMLDivElement>(".pwa-message-list")!; }
function renderedRecords(): string[] { return [...list().querySelectorAll("p")].map((element) => element.textContent ?? "").filter((text) => text.startsWith("Saved record")); }
function fromBottom(): number { return list().scrollHeight - list().clientHeight - list().scrollTop; }
/** 用户滚动伴随输入事件；没有输入的跳顶会被视口当作系统覆盖前插位置而恢复。 */
function userScrollTo(top: number) {
  list().dispatchEvent(new WheelEvent("wheel", { deltaY: top - list().scrollTop }));
  list().scrollTop = top;
}

test("opens saved history at the latest content and restores the reading row with its expanded range on return", async () => {
  const first = await renderHistory({ saved: savedRecords(200) });
  await expect.poll(() => renderedRecords().length).toBe(30);
  await expect.poll(() => fromBottom()).toBeLessThanOrEqual(1);
  expect(api.followingOutput).toBe(true);

  userScrollTo(0);
  await expect.poll(() => renderedRecords().length).toBe(190);
  // 离顶部足够远，切回时不会再触发自动展开。
  userScrollTo(2000);
  await expect.poll(() => api.followingOutput).toBe(false);
  await new Promise((resolve) => requestAnimationFrame(resolve));
  const position = api.captureSessionPosition()!;
  const shown = api.historyShownCount()!;
  const top = list().scrollTop;
  expect(position.following).toBe(false);
  expect(shown).toBe(190);
  await first.unmount();

  const second = await renderHistory({ saved: savedRecords(200), restore: { shown, position } });
  try {
    await expect.poll(() => renderedRecords().length).toBe(190);
    await expect.poll(() => Math.abs(list().scrollTop - top)).toBeLessThanOrEqual(1);
  } finally { await second.unmount(); }
});

test("renders only the latest records of a long history and expands earlier pages near the top without moving the reader", async () => {
  const screen = await renderHistory({ saved: savedRecords(200) });
  try {
    await expect.poll(() => renderedRecords().length).toBe(30);
    expect(renderedRecords()[0]).toBe("Saved record 171");
    await expect.poll(() => fromBottom()).toBeLessThanOrEqual(1);
    // 正文开头不再预留按钮的高度，读屏仍能按名称找到入口。
    const hidden = screen.getByRole("button", { name: "Load more", exact: true }).element();
    expect(getComputedStyle(hidden).clipPath).toBe("inset(50%)");
    expect(hidden.parentElement!.getBoundingClientRect().height).toBe(0);

    const distance = list().scrollHeight;
    userScrollTo(0);
    await expect.poll(() => renderedRecords().length).toBe(190);
    expect(renderedRecords()[0]).toBe("Saved record 11");
    expect(Math.abs(list().scrollHeight - list().scrollTop - distance)).toBeLessThanOrEqual(1);

    userScrollTo(0);
    await expect.poll(() => renderedRecords().length).toBe(200);
    await expect.element(screen.getByRole("button", { name: "Load more", exact: true })).not.toBeInTheDocument();
  } finally { await screen.unmount(); }
});

test("keeps the load more button as a keyboard entry", async () => {
  const screen = await renderHistory({ saved: savedRecords(200) });
  try {
    await expect.poll(() => renderedRecords().length).toBe(30);
    const button = screen.getByRole("button", { name: "Load more", exact: true });
    await expect.poll(() => fromBottom()).toBeLessThanOrEqual(1);
    const top = list().scrollTop;
    list().focus({ preventScroll: true });
    await userEvent.tab();
    await expect.element(button).toHaveFocus();
    expect(getComputedStyle(button.element()).clipPath).toBe("none");
    expect(Math.abs(list().scrollTop - top)).toBeLessThanOrEqual(1);
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => renderedRecords().length).toBe(190);
    await expect.element(button).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => renderedRecords().length).toBe(200);
    expect(document.activeElement).toBe(list());
  } finally { await screen.unmount(); }
});

test("shows Latest only after settling more than one screen away and returns to the end of the history", async () => {
  const screen = await renderHistory({ saved: savedRecords(30) });
  const latest = () => screen.getByRole("button", { name: "Latest", exact: true });
  try {
    await expect.poll(() => renderedRecords().length).toBe(30);
    await expect.poll(() => list().scrollTop > 0 && fromBottom() <= 1).toBe(true);
    expect(latest().query()).toBeNull();
    // 一屏以内回看：已离开跟随，但不显示入口。
    userScrollTo(list().scrollTop - Math.floor(list().clientHeight / 2));
    await expect.poll(() => api.followingOutput).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, SCROLL_IDLE_MS + 100));
    expect(latest().query()).toBeNull();

    expect(list().scrollHeight).toBeGreaterThan(list().clientHeight * 2);
    userScrollTo(0);
    await expect.element(latest()).toBeVisible();
    await latest().click();
    await expect.poll(() => fromBottom()).toBeLessThanOrEqual(1);
    await expect.poll(() => screen.getByRole("button", { name: "Latest", exact: true }).query()).toBeNull();
  } finally { await screen.unmount(); }
});

test("fills a history shorter than one screen and keeps following its end", async () => {
  // 视口足够高，最近 30 条不足一屏。
  await page.viewport(1280, 2400);
  const screen = await renderHistory({ saved: savedRecords(200), height: 2400 });
  try {
    await expect.poll(() => renderedRecords().length).toBe(190);
    expect(list().scrollHeight).toBeGreaterThan(list().clientHeight);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(renderedRecords()).toHaveLength(190);
    expect(api.followingOutput).toBe(true);
    await expect.poll(() => fromBottom()).toBeLessThanOrEqual(1);
  } finally { await screen.unmount(); }
});

test("marks records that were never saved in this browser before and between saved ranges", async () => {
  const screen = await renderHistory({ saved: sequenced([5, 6, 7, 20, 21]) });
  try {
    await expect.poll(() => renderedRecords().length).toBe(5);
    await expect.element(screen.getByText("Earlier records aren't saved in this browser")).toBeVisible();
    const gap = screen.getByText("Some records in between aren't saved in this browser");
    await expect.element(gap).toBeVisible();
    const texts = [...list().querySelectorAll("p")].map((element) => element.textContent ?? "");
    expect(texts.indexOf("Some records in between aren't saved in this browser")).toBe(texts.indexOf("Saved record 7") + 1);
    expect(texts.indexOf("Saved record 20")).toBe(texts.indexOf("Some records in between aren't saved in this browser") + 1);
  } finally { await screen.unmount(); }
});

test("pages across a large unsaved gap without an empty page", async () => {
  const screen = await renderHistory({ saved: [...sequenced([1, 2, 3]), ...savedRecords(30).map((event) => ({ ...event, event_id: `late-${event.event_seq}`, event_seq: event.event_seq! + 5000 }))] });
  try {
    await expect.poll(() => renderedRecords().length).toBe(30);
    expect(screen.getByText("Earlier records aren't saved in this browser").query()).toBeNull();
    screen.getByRole("button", { name: "Load more", exact: true }).element().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await expect.poll(() => renderedRecords().length).toBe(33);
    await expect.element(screen.getByText("Some records in between aren't saved in this browser")).toBeVisible();
    expect(screen.getByText("Earlier records aren't saved in this browser").query()).toBeNull();
  } finally { await screen.unmount(); }
});

test("moves a gap marker past hidden records to the next visible record", async () => {
  const screen = await renderHistory({ saved: [...sequenced([5, 6, 7]), runEnd(20, "g-7"), ...sequenced([21])] });
  try {
    await expect.poll(() => renderedRecords().length).toBe(4);
    await expect.element(screen.getByText("Some records in between aren't saved in this browser")).toBeVisible();
    const texts = [...list().querySelectorAll("p")].map((element) => element.textContent ?? "");
    expect(texts.indexOf("Saved record 21")).toBe(texts.indexOf("Some records in between aren't saved in this browser") + 1);
  } finally { await screen.unmount(); }
});

test("keeps a gap marker when only hidden records follow the gap", async () => {
  const screen = await renderHistory({ saved: [...sequenced([5, 6, 7]), runEnd(20, "g-7")] });
  try {
    await expect.poll(() => renderedRecords().length).toBe(3);
    await expect.element(screen.getByText("Some records in between aren't saved in this browser")).toBeVisible();
    const texts = [...list().querySelectorAll("p")].map((element) => element.textContent ?? "");
    expect(texts.indexOf("Some records in between aren't saved in this browser")).toBeGreaterThan(texts.indexOf("Saved record 7"));
  } finally { await screen.unmount(); }
});

test("shows a gap marker even when every saved record is hidden", async () => {
  const screen = await renderHistory({ saved: [runEnd(1), runEnd(20)] });
  try {
    await expect.element(screen.getByText("No records to display.")).toBeVisible();
    await expect.element(screen.getByText("Some records in between aren't saved in this browser")).toBeVisible();
  } finally { await screen.unmount(); }
});

const tool = (seq: number): TimelineEvent => ({ session_id: "history", leaf_id: "generation", event_id: `s-${seq}`, event_seq: seq, group_id: "run", timestamp: seq, kind: "tool", tool_call_id: `call-${seq}`, tool: "read", args: {}, truncated: false, status: "complete", result: {} });

test.each([390, 1440])("%ipx fills a collapsed tool window before the first visible frame, with no intermediate summary", async width => {
  await page.viewport(width, 850);
  const samples: { count: number; top: number; alpha: number }[] = [];
  let frame = 0;
  const sample = () => {
    const node = document.querySelector<HTMLDivElement>(".pwa-message-list");
    if (node?.querySelector(".pwa-process-group") && !node.dataset.preparing) samples.push({ count: renderedRecords().length, top: node.scrollTop, alpha: Number(getComputedStyle(node).opacity) });
    frame = requestAnimationFrame(sample);
  };
  sample();
  const screen = await renderHistory({ saved: [...savedRecords(70), ...Array.from({ length: 29 }, (_, i) => tool(i + 71)), runEnd(100, "run")] });
  try {
    await expect.poll(() => samples.at(-1)?.alpha).toBe(1);
    expect(samples.every(sample => sample.count === 70)).toBe(true);
    expect(samples.some(sample => sample.alpha > 0 && sample.alpha < 1)).toBe(true);
    expect(new Set(samples.map(sample => sample.top)).size).toBe(1);
    expect(api.followingOutput).toBe(true);
  } finally { cancelAnimationFrame(frame); await screen.unmount(); }
});

test("a verified history handoff keeps the reading row fixed from the first commit", async () => {
  const local = Array.from({ length: 20 }, (_, index) => record(50 + index));
  vi.mocked(loadTimeline).mockResolvedValueOnce(local);
  const screen = await renderPwa(<Harness managed height={400} modelName={null} thinking="off" />);
  try {
    await api.openHistory(target);
    const notice = screen.getByText("Earlier records aren't saved in this browser");
    await expect.element(notice).toBeVisible();
    await expect.poll(() => fromBottom()).toBeLessThanOrEqual(1);
    userScrollTo(80);
    await expect.poll(() => api.followingOutput).toBe(false);
    const row = screen.getByText("Saved record 54", { exact: true });
    const offset = () => row.element().getBoundingClientRect().top - list().getBoundingClientRect().top;
    const before = offset();
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThan(list().clientHeight);
    api.rememberSessionPosition();
    const budget = api.initialBudget!;
    const latest = [...local, record(70)];
    const source: Pick<ManagedHistorySource, "active" | "adjacent"> = { active: true, adjacent: vi.fn() };
    // 允许 React 在第一个 await 前提交，不能先撤掉提示、下一帧才恢复正文位置。
    const opening = flushSync(() => api.openHistory(target, undefined, undefined, {
      source: source as ManagedHistorySource, budget, related: new Map(), latest,
      verifiedTail: { event_seq: 69, event_id: "s-69" },
      record: { ...target, id: "history", leafId: "generation", startedAt: 60, updatedAt: 80, eventCount: latest.length, preview: "Saved record 70" },
    }));
    const firstCommit = offset();
    expect(await opening).toBe("ready");
    expect(Math.abs(firstCommit - before)).toBeLessThanOrEqual(1);
    for (let frame = 0; frame < 2; frame++) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      expect(Math.abs(offset() - before)).toBeLessThanOrEqual(1);
    }
    await expect.element(screen.getByRole("button", { name: "Latest", exact: true })).toBeVisible();
    expect(Math.abs(offset() - before)).toBeLessThanOrEqual(1);
    expect(notice.query()).toBeNull();
    expect(renderedRecords().at(-1)).toBe("Saved record 70");
    expect(api.followingOutput).toBe(false);
    expect(api.initialBudget).toBe(budget);
    expect(loadTimeline).toHaveBeenCalledTimes(1);
    expect(source.adjacent).not.toHaveBeenCalled();
  } finally { await screen.unmount(); }
});

test("an anchor timeout preserves the saved row until a fresh local open restores it", async () => {
  const screen = await renderPwa(<Harness height={400} modelName={null} thinking="off" />);
  const slow = Promise.withResolvers<TimelineEvent[]>();
  try {
    const key = positionKey(target);
    const row = projectTimeline([{ kind: "event", event: record(20) }]).entries[0]!.key;
    const saved = { following: false, row, block: null, offsetTop: 0, rowOffsetTop: 0, anchorEvent: { eventSeq: 20, eventId: "s-20" } } as const;
    api.sessionPositions.set(key, saved);
    const latest = savedRecords(100).slice(-31);
    vi.mocked(loadTimeline).mockResolvedValueOnce(latest).mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce(latest).mockResolvedValueOnce(savedRecords(40).slice(-30));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const opening = api.openHistory(target);
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    const status = await opening;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(loadTimeline).toHaveBeenCalledTimes(2);
    api.rememberSessionPosition();
    expect(api.sessionPositions.get(key)).toEqual(saved);
    expect(status).toBe("error");
    expect(api.history?.status).toBe("error");
    expect(api.hasEarlier).toBe(false);
    expect(renderedRecords()).toEqual([]);

    expect(await api.openHistory(target)).toBe("ready");
    await expect.poll(() => renderedRecords().at(-1)).toBe("Saved record 40");
    slow.resolve(sequenced([19, 20, 21]));
    await new Promise(resolve => requestAnimationFrame(resolve));
    expect(renderedRecords().at(-1)).toBe("Saved record 40");
    expect(api.captureSessionPosition()).toMatchObject({ following: false, anchor: { rowLocator: { key: row } } });
  } finally { vi.useRealTimers(); slow.resolve([]); await screen.unmount(); }
});

test("a slow local continuation keeps the reading slice and ignores its late result after retry", async () => {
  const screen = await renderPwa(<Harness height={400} modelName={null} thinking="off" />);
  const slow = Promise.withResolvers<TimelineEvent[]>();
  try {
    const row = projectTimeline([{ kind: "event", event: record(20) }]).entries[0]!.key;
    api.sessionPositions.set(positionKey(target), { following: false, row, block: null, offsetTop: 0, rowOffsetTop: 0, anchorEvent: { eventSeq: 20, eventId: "s-20" } });
    vi.mocked(loadTimeline).mockResolvedValueOnce(sequenced([80, 81])).mockResolvedValueOnce(sequenced([19, 20, 21]))
      .mockReturnValueOnce(slow.promise).mockResolvedValueOnce(sequenced([21, 22, 23]));
    await api.openHistory(target);
    await expect.poll(() => api.readingSlice).not.toBeNull();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    api.loadLater();
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    await expect.poll(() => api.readingSlice?.failed).toBe("later");
    expect(renderedRecords().at(-1)).toBe("Saved record 21");
    api.loadLater();
    await expect.poll(() => renderedRecords().at(-1)).toBe("Saved record 23");
    slow.resolve(sequenced([21, 22]));
    await new Promise(resolve => requestAnimationFrame(resolve));
    expect(renderedRecords().at(-1)).toBe("Saved record 23");
    expect(api.readingSlice?.failed).toBeUndefined();
  } finally { vi.useRealTimers(); slow.resolve([]); await screen.unmount(); }
});

test("a restored local fragment can page up to missing history and down across a saved gap to rejoin the real end", async () => {
  const screen = await renderPwa(<Harness height={400} modelName={null} thinking="off" />);
  try {
    const data = [...sequenced([98, 99, 100]), ...savedRecords(100).map((_, i) => record(110 + i))];
    vi.mocked(loadTimeline).mockImplementation(async (_, __, range) => {
      const rows = data.filter(event => event.event_seq! >= (range?.start ?? 1) && event.event_seq! <= (range?.end ?? Infinity));
      return range?.forward ? rows.slice(0, range.limit) : rows.slice(-(range?.limit ?? 0));
    });
    const row = projectTimeline([{ kind: "event", event: record(120) }]).entries[0]!.key;
    api.sessionPositions.set(positionKey(target), { following: false, row, block: null, offsetTop: 0, rowOffsetTop: 0, anchorEvent: { eventSeq: 120, eventId: "s-120" } });
    await api.openHistory(target);
    await expect.poll(() => api.readingSlice).not.toBeNull();
    userScrollTo(0);
    await expect.poll(() => renderedRecords()[0]).toBe("Saved record 98");
    if (api.hasEarlier) api.loadEarlier();
    await expect.poll(() => api.hasEarlier).toBe(false);
    await expect.element(screen.getByText("Earlier records aren't saved in this browser")).toBeVisible();
    for (let i = 0; i < 3 && api.readingSlice; i++) {
      const previous = renderedRecords().length;
      api.loadLater();
      await expect.poll(() => renderedRecords().length).toBeGreaterThan(previous);
    }
    expect(api.readingSlice).toBeNull();
    expect(renderedRecords().at(-1)).toBe("Saved record 209");
    await expect.element(screen.getByText("Some records in between aren't saved in this browser")).toBeVisible();
    expect(api.followingOutput).toBe(false);
    userScrollTo(list().scrollHeight);
    await expect.poll(() => api.followingOutput).toBe(true);
  } finally { await screen.unmount(); }
});

test("does not group tools of one run across an unsaved gap", async () => {
  const screen = await renderHistory({ saved: [tool(1), tool(2), tool(3), tool(20), tool(21), tool(22), runEnd(23, "run")] });
  try {
    await expect.poll(() => list().querySelectorAll(".pwa-process-group").length).toBe(2);
    const gap = screen.getByText("Some records in between aren't saved in this browser").element();
    const groups = [...list().querySelectorAll(".pwa-process-group")];
    // 缺口提示位于两组之间，缺口两侧的工具不合并为一组。
    expect(groups[0]!.compareDocumentPosition(gap) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(gap.compareDocumentPosition(groups[1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  } finally { await screen.unmount(); }
});

test("does not mark a complete saved history", async () => {
  const screen = await renderHistory({ saved: sequenced([1, 2, 3]) });
  try {
    await expect.poll(() => renderedRecords().length).toBe(3);
    expect(list().querySelector(".pwa-timeline-notice")).toBeNull();
  } finally { await screen.unmount(); }
});

test("shows a loading state instead of the empty hint until saved records are read", async () => {
  let resolve!: (events: TimelineEvent[]) => void;
  const screen = await renderHistory({ saved: new Promise((done) => { resolve = done; }) });
  try {
    expect(screen.getByText("No records to display.", { exact: true }).query()).toBeNull();
    await expect.poll(() => list().querySelectorAll(".pwa-skeleton").length).toBe(3);
    resolve(savedRecords(30));
    await expect.poll(() => renderedRecords().length).toBe(30);

    const animate = vi.spyOn(HTMLElement.prototype, "animate");
    try {
      vi.mocked(loadTimeline).mockResolvedValueOnce([]);
      flushSync(() => { void api.openHistory({ ...target, sessionId: "empty" }); });
      await expect.element(screen.getByText("No records to display.", { exact: true })).toBeVisible();
      const fades = animate.mock.calls.filter((_, index) => animate.mock.contexts[index] === list());
      expect(fades.map(([frames]) => frames)).toEqual([[{ opacity: 0.32 }, { opacity: 1 }]]);
    } finally { animate.mockRestore(); }
  } finally { await screen.unmount(); }
});

test("keeps attachment cards whose metadata falls just outside the rendered window", async () => {
  const user: TimelineEvent = { event_id: "message", message_id: "message", group_id: "group", session_id: "history", leaf_id: "user-leaf", timestamp: 2, kind: "user", blocks: [{ type: "text", text: "Server fallback notes.txt" }], sender_ref: "owner", origin: "pwa", delivery: "normal", status: "committed" };
  const metadata: TimelineEvent = { event_id: "metadata", session_id: "history", leaf_id: "metadata-leaf", timestamp: 1, kind: "custom", truncated: false, payload: { custom_type: ATTACHMENT_METADATA_TYPE, data: { version: 1, client_request_id: "request", sender_ref: "owner", text: "Original text", attachments: [{ attachment_id: "file", file_name: "notes.txt", mime_type: "text/plain", byte_length: 1024, sha256: "a".repeat(64) }] } } };
  const binding: TimelineEvent = { event_id: "binding", session_id: "history", leaf_id: "binding-leaf", timestamp: 3, kind: "custom", truncated: false, payload: { custom_type: ATTACHMENT_MESSAGE_TYPE, data: { version: 1, client_request_id: "request", sender_ref: "owner", message_id: "message" } } };
  // 共 31 条：最近 30 条的窗口包含用户消息与关联记录，附件元数据落在窗口之外。
  const screen = await renderHistory({ saved: [metadata, user, binding, ...savedRecords(28)] });
  try {
    await expect.element(screen.getByText("Original text")).toBeVisible();
    await expect.element(screen.getByText("notes.txt", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Server fallback notes.txt")).not.toBeInTheDocument();
  } finally { await screen.unmount(); }
});

test("keeps the live composer layout disabled and shows the last known model only when it is saved", async () => {
  const known = await renderHistory({ modelName: "Saved model", thinking: "high" });
  try {
    // 只读说明在输入框卡片内的提示行（ADR-20261105）。
    await expect.poll(() => document.querySelector(".pwa-composer-card .pwa-composer-hint")?.textContent ?? "").toContain("It's read-only.");
    await expect.element(known.getByRole("textbox")).toBeDisabled();
    const model = known.getByRole("button", { name: "Model and thinking settings, current Saved model, thinking level high" });
    await expect.element(model).toBeDisabled();
    await expect.element(model).toHaveTextContent("Saved model · high");
    for (const name of ["Add attachments", "Pi commands", "Send message"]) await expect.element(known.getByRole("button", { name, exact: true })).toBeDisabled();
  } finally {
    await known.unmount();
  }

  const unknown = await renderHistory();
  try {
    await expect.element(unknown.getByRole("textbox")).toBeDisabled();
    expect(document.querySelector(".pwa-composer-model")).toBeNull();
  } finally { await unknown.unmount(); }
});
