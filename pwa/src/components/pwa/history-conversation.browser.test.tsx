import { useLayoutEffect, useRef } from "react";
import { ATTACHMENT_MESSAGE_TYPE, ATTACHMENT_METADATA_TYPE } from "@pi-deck/protocol/session";
import { flushSync } from "react-dom";
import { afterEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { positionKey, SESSION_POSITION_STORAGE_KEY, type ReadingPosition } from "@/lib/pwa/session-position-store";
import { renderPwa } from "@/test/browser/render";
import { TimelineWorkspace } from "./workspace-content";
import { chatFooterSpace } from "@/lib/pwa/chat-footer-space";
import type { PeerChannel } from "@/lib/pi-deck/peer-channel";
import type { TimelineEvent } from "@/lib/pi-deck/protocol-v2/schema";
import type { ThinkingLevel } from "@/lib/pi-deck/types";
import type { ManagedHistorySource, ManagedHistoryView } from "@/lib/pwa/read-worktree-history";
import { loadTimeline } from "@/lib/pwa/timeline-store";
import { SCROLL_IDLE_MS } from "@/lib/pwa/scroll-idle-gate";
import { useTimeline } from "@/lib/pwa/use-timeline";

vi.mock("@/lib/pwa/timeline-store", () => ({
  bindLiveHistory: () => async (write: () => Promise<void>) => { await write(); return true; },
  readAttachments: vi.fn(async () => {}), invalidateTimelineSessionContext: vi.fn(async () => {}),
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
type HarnessProps = { height: number; modelName: string | null; thinking: ThinkingLevel };
function Harness({ height, modelName, thinking }: HarnessProps) {
  const channelRef = useRef<PeerChannel | null>(null);
  const timeline = useTimeline({ channelRef, reportHistoryFailure: () => {} });
  useLayoutEffect(() => { api = timeline; });
  return <main className="pwa-main" style={{ height, display: "flex", flexDirection: "column" }}>
    <TimelineWorkspace sourceKey="history-harness" initialBudget={timeline.initialBudget} cachedPreview={timeline.cachedPreview} resolvePosition={timeline.resolvePosition} earlierAttempt={timeline.earlierAttempt} items={timeline.items} savedEvents={timeline.history?.events ?? []} related={timeline.history?.related} hasEarlier={timeline.hasEarlier} loadingEarlier={timeline.loadingEarlier} loadEarlierFailed={timeline.loadEarlierFailed} onLoadEarlier={timeline.loadEarlier} loading={timeline.history?.status === "loading"} viewport={timeline} modelName={modelName} thinking={thinking} />
  </main>;
}

type RenderOptions = { saved?: TimelineEvent[] | Promise<TimelineEvent[]>; height?: number; modelName?: string | null; thinking?: ThinkingLevel };

/** 模拟真实的有界索引读取；关联记录只参与投影，不冒充正文窗口。 */
function localHistory(events: TimelineEvent[]): typeof loadTimeline {
  return async (_scope, _changed, range) => {
    for (const event of events) if (event.kind === "custom") range?.related?.set(event.event_id, event);
    const rows = events.filter(event => event.event_seq === undefined || event.event_seq >= (range?.start ?? 1) && event.event_seq <= (range?.end ?? Infinity));
    return range?.forward ? rows.slice(0, range.limit) : rows.slice(-(range?.limit ?? rows.length));
  };
}

/** 与工作区相同：只打开目标，由已持久化的位置和实际正文尺寸决定落点。 */
async function renderHistory({ saved = savedRecords(30), height = 500, modelName = null, thinking = "off" }: RenderOptions = {}) {
  if (Array.isArray(saved)) vi.mocked(loadTimeline).mockImplementation(localHistory(saved));
  else vi.mocked(loadTimeline).mockImplementation(async (...args) => localHistory(await saved)(...args));
  const screen = await renderPwa(<Harness height={height} modelName={modelName} thinking={thinking} />);
  flushSync(() => { void api.openHistory(target); });
  return screen;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.mocked(loadTimeline).mockReset().mockResolvedValue([]);
  window.localStorage.removeItem(SESSION_POSITION_STORAGE_KEY);
  await page.viewport(1280, 900);
});

function list(): HTMLDivElement { return document.querySelector<HTMLDivElement>(".pwa-message-list")!; }
function renderedRecords(): string[] { return [...list().querySelectorAll("p")].map((element) => element.textContent ?? "").filter((text) => text.startsWith("Saved record")); }
function fromBottom(): number { return list().scrollHeight - list().clientHeight - list().scrollTop; }
/** 用户滚动伴随输入事件；没有输入的跳顶会被视口当作系统覆盖前插位置而恢复。 */
function userScrollTo(top: number) {
  list().dispatchEvent(new WheelEvent("wheel", { deltaY: top - list().scrollTop }));
  list().scrollTop = top;
}

const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
async function settleScroll() {
  await new Promise(resolve => setTimeout(resolve, SCROLL_IDLE_MS + 100));
  await nextFrame();
  await nextFrame();
}
function contentHeight(): number {
  const rows = [...list().querySelectorAll<HTMLElement>(":scope > [data-viewport-row]")];
  return rows.length ? rows.at(-1)!.getBoundingClientRect().bottom - rows[0]!.getBoundingClientRect().top : 0;
}
function rowOffset(key: string): number {
  const row = [...list().querySelectorAll<HTMLElement>("[data-viewport-row]")].find(node => node.dataset.viewportRow === key);
  if (!row) throw new Error(`Missing reading row: ${key}`);
  return row.getBoundingClientRect().top - list().getBoundingClientRect().top;
}
function rememberReading(): ReadingPosition & { following: false } {
  api.rememberSessionPosition();
  const saved = api.sessionPositions.get(positionKey(target));
  if (!saved || saved.following) throw new Error("Expected a saved reading position");
  return saved;
}
function expectNoPagingControls() {
  expect(list().querySelector(".pwa-earlier button, .pwa-earlier [role='button']")).toBeNull();
  for (const button of list().querySelectorAll("button, [role='button']")) {
    expect(button.getAttribute("aria-label") ?? button.textContent ?? "").not.toMatch(/load more|continue reading|retry.*earlier|retry.*later/i);
  }
}
function expectContinuousTo(head: number) {
  const sequences = api.items.flatMap(item => item.kind === "event" && item.event.event_seq !== undefined ? [item.event.event_seq] : []);
  expect(sequences.length).toBeGreaterThan(0);
  expect(sequences).toEqual(Array.from({ length: head - sequences[0]! + 1 }, (_, index) => sequences[0]! + index));
}
function managedHistory(events: TimelineEvent[], budget: ManagedHistoryView["budget"], verifiedTail?: ManagedHistoryView["verifiedTail"]) {
  const adjacent = vi.fn<ManagedHistorySource["adjacent"]>(async (edge, _related, round) => {
    if (!round) throw new Error("Missing shared history budget");
    const rows = events.filter(event => event.event_seq! < edge.event_seq!).slice(-Math.min(30, round.remainingEvents));
    round.consumeEvents(rows.length);
    return rows;
  });
  const source = { active: true, adjacent } as unknown as ManagedHistorySource;
  const view: ManagedHistoryView = {
    source, budget, related: new Map(), latest: events.slice(-30), verifiedTail,
    record: { ...target, id: "history", leafId: "generation", startedAt: 10, updatedAt: 1_000, eventCount: events.length, preview: "Saved history" },
  };
  return { view, adjacent };
}

test.each([
  { screens: 1, restored: true },
  { screens: 2, restored: true },
  { screens: 3, restored: false },
])("reopens $screens readable screens from latest with restored=$restored, even without new records", async ({ screens, restored }) => {
  const data = savedRecords(200);
  const first = await renderHistory({ saved: data });
  let saved!: ReadingPosition & { following: false };
  let offset = 0;
  let distance = 0;
  try {
    await expect.poll(() => renderedRecords().length).toBe(30);
    await expect.poll(() => fromBottom()).toBeLessThanOrEqual(1);
    userScrollTo(0);
    await expect.poll(() => renderedRecords().length).toBeGreaterThan(30);
    await settleScroll();
    expect(contentHeight()).toBeGreaterThan(list().clientHeight * 3);
    // 可读高度排除浮动输入区，距底测量以最后一条正文的下边界为准，不把尾部留白当作内容。
    const last = list().querySelectorAll<HTMLElement>(":scope > [data-viewport-row]");
    const inset = chatFooterSpace(list());
    const decoration = list().scrollHeight - list().scrollTop - inset - (last[last.length - 1]!.getBoundingClientRect().bottom - list().getBoundingClientRect().top);
    const expectedDistance = Math.floor((list().clientHeight - inset) * screens + decoration);
    userScrollTo(list().scrollHeight - list().clientHeight - expectedDistance);
    await expect.poll(() => api.followingOutput).toBe(false);
    await settleScroll();
    distance = fromBottom();
    expect(Math.abs(distance - expectedDistance)).toBeLessThanOrEqual(1);
    saved = rememberReading();
    offset = rowOffset(saved.row);
  } finally { await first.unmount(); }

  const second = await renderHistory({ saved: data });
  try {
    await expect.poll(() => renderedRecords().at(-1)).toBe("Saved record 200");
    await expect.poll(() => list().hasAttribute("data-preparing")).toBe(false);
    if (restored) {
      await expect.poll(() => Math.abs(rowOffset(saved.row) - offset)).toBeLessThanOrEqual(1);
      expect(Math.abs(fromBottom() - distance)).toBeLessThanOrEqual(1);
      expect(api.followingOutput).toBe(false);
    } else {
      await expect.poll(() => fromBottom()).toBeLessThanOrEqual(1);
      expect(api.followingOutput).toBe(true);
    }
    expectContinuousTo(200);
    const reads = vi.mocked(loadTimeline).mock.calls.length;
    userScrollTo(list().scrollHeight);
    await settleScroll();
    await expect.poll(() => api.followingOutput).toBe(true);
    expect(vi.mocked(loadTimeline).mock.calls.length).toBe(reads);
    expectNoPagingControls();
  } finally { await second.unmount(); }
});

test("preloads earlier records within two screens of the top without moving the reader or exposing paging controls", async () => {
  const screen = await renderHistory({ saved: savedRecords(200) });
  try {
    await expect.poll(() => renderedRecords().length).toBe(30);
    expect(renderedRecords()[0]).toBe("Saved record 171");
    await expect.poll(() => fromBottom()).toBeLessThanOrEqual(1);
    expectNoPagingControls();

    userScrollTo((list().clientHeight - chatFooterSpace(list())) * 1.5);
    await expect.poll(() => api.followingOutput).toBe(false);
    const position = api.captureSessionPosition();
    if (!position || position.following || !position.anchor.rowLocator) throw new Error("Expected a visible reading row");
    const key = position.anchor.rowLocator.key;
    const before = rowOffset(key);
    await expect.poll(() => renderedRecords().length).toBeGreaterThan(30);
    expect(Math.abs(rowOffset(key) - before)).toBeLessThanOrEqual(1);
    expectContinuousTo(200);
    expectNoPagingControls();

    userScrollTo(0);
    await expect.poll(() => renderedRecords().length).toBe(200);
    await expect.poll(() => api.hasEarlier).toBe(false);
    expectNoPagingControls();
  } finally { await screen.unmount(); }
});

test.each(["{ArrowUp}", "{PageUp}"])("%s loads earlier records at scrollTop zero without a paging button or focus theft", async key => {
  const screen = await renderHistory({ saved: savedRecords(200) });
  try {
    await expect.poll(() => renderedRecords().length).toBe(30);
    await expect.poll(() => fromBottom()).toBeLessThanOrEqual(1);
    expectNoPagingControls();
    list().focus({ preventScroll: true });
    await userEvent.keyboard(key);
    await nextFrame();
    // 同一键盘输入到达顶部；下一次按键即使不再改变 scrollTop 也必须可续读。
    list().scrollTop = 0;
    await expect.poll(() => renderedRecords().length).toBeGreaterThan(30);
    await settleScroll();
    // 已前插的原行仍受防回弹保护。在新输入中实际到顶，避免把无输入的程序跳顶当成按键。
    list().dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse" }));
    list().scrollTop = 0;
    window.dispatchEvent(new PointerEvent("pointerup", { pointerType: "mouse" }));
    await nextFrame();
    expect(list().scrollTop).toBe(0);
    const count = renderedRecords().length;
    await userEvent.keyboard(key);
    await expect.poll(() => renderedRecords().length).toBeGreaterThan(count);
    await expect.poll(() => api.hasEarlier).toBe(false);
    expect(document.activeElement).toBe(list());
    expectContinuousTo(200);
    expectNoPagingControls();
    await userEvent.tab();
    expect(document.activeElement?.closest(".pwa-earlier")).toBeNull();
    expectNoPagingControls();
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

test("prepares one and a half readable screens before showing a short latest page and stops once filled", async () => {
  await page.viewport(1280, 2400);
  const screen = await renderHistory({ saved: savedRecords(200), height: 2400 });
  try {
    await expect.poll(() => contentHeight()).toBeGreaterThanOrEqual(list().clientHeight * 1.5);
    expect(renderedRecords().length).toBeGreaterThan(30);
    const count = renderedRecords().length;
    const reads = vi.mocked(loadTimeline).mock.calls.length;
    await settleScroll();
    expect(renderedRecords()).toHaveLength(count);
    expect(vi.mocked(loadTimeline).mock.calls.length).toBe(reads);
    expect(api.followingOutput).toBe(true);
    await expect.poll(() => fromBottom()).toBeLessThanOrEqual(1);
    expectNoPagingControls();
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
    userScrollTo(0);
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

test.each([[390, 0], [1440, 0], [390, 100], [390, 750], [390, 1200]])("%ipx fills a collapsed tool window before the first visible frame, with no intermediate summary (%ims)", async (width, delay) => {
  await page.viewport(width, 850);
  const read = localHistory([...savedRecords(70), ...Array.from({ length: 29 }, (_, i) => tool(i + 71)), runEnd(100, "run")]);
  const reads: number[] = [];
  vi.mocked(loadTimeline).mockImplementation(async (scope, changed, range) => {
    if (delay && range?.end !== undefined) await new Promise(resolve => setTimeout(resolve, delay));
    const rows = await read(scope, changed, range);
    reads.push(rows.length);
    return rows;
  });
  const screen = await renderPwa(<Harness height={500} modelName={null} thinking="off" />);
  const samples: { count: number; top: number; alpha: number; ms: number }[] = [];
  let frame = 0, skeleton = false;
  const start = performance.now();
  const sample = () => {
    const node = list();
    skeleton ||= !!node.querySelector(".pwa-skeleton");
    const group = node.querySelector(".pwa-process-group");
    if (group && getComputedStyle(group).visibility === "visible") samples.push({ count: renderedRecords().length, top: node.scrollTop, alpha: Number(getComputedStyle(node).opacity), ms: performance.now() - start });
    frame = requestAnimationFrame(sample);
  };
  try {
    flushSync(() => { void api.openHistory(target); });
    frame = requestAnimationFrame(sample);
    await expect.poll(() => samples.at(-1)?.alpha, { timeout: delay + 2_000 }).toBe(1);
    expect(reads).toEqual([31, 69]);
    expect(skeleton).toBe(delay > 100);
    expect(samples.every(sample => sample.count === 70)).toBe(true);
    expect(samples.some(sample => sample.alpha > 0 && sample.alpha < 1)).toBe(true);
    expect(new Set(samples.map(sample => sample.top)).size).toBe(1);
    expect(api.followingOutput).toBe(true);
    expect(fromBottom()).toBeLessThanOrEqual(1);
    console.info({ width, delay, reads, firstPaintMs: Math.round(samples[0]!.ms), frames: samples.length });
  } finally { cancelAnimationFrame(frame); await screen.unmount(); }
});

test.each([1, 161])("a delayed verified handoff with %i appended records preserves the user's new reading row without an explicit save", async appended => {
  const local = Array.from({ length: 20 }, (_, index) => record(50 + index));
  const screen = await renderHistory({ saved: local, height: 400 });
  const delayed = Promise.withResolvers<ManagedHistoryView>();
  let opening: Promise<"ready" | "error" | null> | undefined;
  let frame = 0;
  try {
    const notice = screen.getByText("Earlier records aren't saved in this browser");
    await expect.element(notice).toBeVisible();
    await expect.poll(() => fromBottom()).toBeLessThanOrEqual(1);
    const budget = api.initialBudget!;
    const all = [...local, ...Array.from({ length: appended }, (_, index) => record(70 + index))];
    const { view, adjacent } = managedHistory(all, budget, { event_seq: 69, event_id: "s-69" });
    opening = delayed.promise.then(view => flushSync(() => api.openHistory(target, undefined, undefined, view)));

    // 回包仍在等待中，用户的新手势应胜过旧的贴底位置；不调用 rememberSessionPosition 人为帮助接管。
    userScrollTo(80);
    await expect.poll(() => api.followingOutput).toBe(false);
    await settleScroll();
    const row = screen.getByText("Saved record 54", { exact: true });
    const offset = () => row.element().getBoundingClientRect().top - list().getBoundingClientRect().top;
    const before = offset();
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThan(list().clientHeight);
    const offsets: number[] = [];
    const sample = () => { offsets.push(offset()); frame = requestAnimationFrame(sample); };
    sample();
    delayed.resolve(view);
    expect(await opening).toBe("ready");
    await expect.poll(() => renderedRecords().at(-1)).toBe(`Saved record ${69 + appended}`);
    await settleScroll();
    cancelAnimationFrame(frame);
    expect(offsets.length).toBeGreaterThan(2);
    expect(Math.max(...offsets.map(value => Math.abs(value - before)))).toBeLessThanOrEqual(1);
    await expect.element(screen.getByRole("button", { name: "Latest", exact: true })).toBeVisible();
    expect(notice.query()).toBeNull();
    expect(api.followingOutput).toBe(false);
    expect(api.initialBudget).toBe(budget);
    expectContinuousTo(69 + appended);
    expectNoPagingControls();
    if (appended === 1) expect(adjacent).not.toHaveBeenCalled();
    else expect(adjacent).toHaveBeenCalled();
    const reads = adjacent.mock.calls.length;
    await screen.getByRole("button", { name: "Latest", exact: true }).click();
    await expect.poll(() => fromBottom()).toBeLessThanOrEqual(1);
    expect(adjacent).toHaveBeenCalledTimes(reads);
  } finally {
    cancelAnimationFrame(frame);
    delayed.resolve(managedHistory(local, api.initialBudget!).view);
    await opening;
    await screen.unmount();
  }
});

test("a reentry preparation timeout preserves the real saved row and isolates its late local read after retry", async () => {
  const data = [...savedRecords(70), ...Array.from({ length: 29 }, (_, i) => tool(i + 71)), runEnd(100, "run")];
  const first = await renderHistory({ saved: data, height: 400 });
  let saved!: ReadingPosition & { following: false };
  let offset = 0;
  try {
    await expect.poll(() => renderedRecords().length).toBe(70);
    await expect.poll(() => fromBottom()).toBeLessThanOrEqual(1);
    userScrollTo(list().scrollHeight - list().clientHeight * 2);
    await expect.poll(() => api.followingOutput).toBe(false);
    await settleScroll();
    saved = rememberReading();
    offset = rowOffset(saved.row);
    expect(saved.anchorEvent!.eventSeq).toBeLessThan(71);
  } finally { await first.unmount(); }

  const slow = Promise.withResolvers<TimelineEvent[]>();
  const read = localHistory(data);
  vi.mocked(loadTimeline).mockImplementation((scope, changed, range) => range?.end === undefined ? read(scope, changed, range) : slow.promise);
  const screen = await renderPwa(<Harness height={400} modelName={null} thinking="off" />);
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const opening = api.openHistory(target);
    await nextFrame();
    await nextFrame();
    expect(vi.mocked(loadTimeline).mock.calls.some(([, , range]) => range?.end !== undefined)).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    await opening;
    api.rememberSessionPosition();
    expect(api.sessionPositions.get(positionKey(target))).toEqual(saved);
    expectNoPagingControls();

    vi.mocked(loadTimeline).mockImplementation(read);
    await api.openHistory(target);
    await expect.poll(() => Math.abs(rowOffset(saved.row) - offset)).toBeLessThanOrEqual(1);
    expectContinuousTo(100);
    const ids = api.items.map(item => item.kind === "event" ? item.event.event_id : item.kind);
    slow.resolve(savedRecords(200));
    await settleScroll();
    expect(api.items.map(item => item.kind === "event" ? item.event.event_id : item.kind)).toEqual(ids);
    expect(Math.abs(rowOffset(saved.row) - offset)).toBeLessThanOrEqual(1);
    expect(api.followingOutput).toBe(false);
  } finally { vi.useRealTimers(); slow.resolve([]); await screen.unmount(); }
});

test("a slow upward continuation retains the current body and cannot append its late result into another target", async () => {
  const data = savedRecords(400);
  const screen = await renderHistory({ saved: data, height: 400 });
  const slow = Promise.withResolvers<TimelineEvent[]>();
  try {
    await expect.poll(() => renderedRecords().length).toBe(30);
    await expect.poll(() => fromBottom()).toBeLessThanOrEqual(1);
    const before = renderedRecords();
    const reads = vi.mocked(loadTimeline).mock.calls.length;
    vi.mocked(loadTimeline).mockReturnValue(slow.promise);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"], now: Date.now() });
    userScrollTo(0);
    await nextFrame();
    await nextFrame();
    expect(vi.mocked(loadTimeline).mock.calls.length).toBeGreaterThan(reads);
    await vi.advanceTimersByTimeAsync(5_000);
    await nextFrame();
    vi.useRealTimers();
    expect(renderedRecords()).toEqual(before);
    expectNoPagingControls();

    api.clearTimeline();
    const replacement = savedRecords(40).map(event => ({ ...event, session_id: "replacement", event_id: `replacement-${event.event_seq}` }));
    vi.mocked(loadTimeline).mockImplementation(localHistory(replacement));
    expect(await api.openHistory({ ...target, sessionId: "replacement" })).toBe("ready");
    await expect.poll(() => renderedRecords().at(-1)).toBe("Saved record 40");
    await expect.poll(() => fromBottom()).toBeLessThanOrEqual(1);
    slow.resolve(savedRecords(370));
    await settleScroll();
    expect(renderedRecords().at(-1)).toBe("Saved record 40");
    expect(api.items.every(item => item.kind !== "event" || item.event.session_id === "replacement")).toBe(true);
    expectContinuousTo(40);
  } finally { vi.useRealTimers(); slow.resolve([]); await screen.unmount(); }
});

test("reopens a near reading row outside the latest page after local content eviction and keeps the whole path to latest continuous", async () => {
  const data = [...savedRecords(70), ...Array.from({ length: 29 }, (_, i) => tool(i + 71)), runEnd(100, "run")];
  const first = await renderHistory({ saved: data, height: 400 });
  let saved!: ReadingPosition & { following: false };
  let offset = 0;
  try {
    await expect.poll(() => renderedRecords().length).toBe(70);
    await expect.poll(() => fromBottom()).toBeLessThanOrEqual(1);
    userScrollTo(list().scrollHeight - list().clientHeight * 2);
    await expect.poll(() => api.followingOutput).toBe(false);
    await settleScroll();
    saved = rememberReading();
    offset = rowOffset(saved.row);
    expect(saved.anchorEvent!.eventSeq).toBeLessThan(71);
    expect(fromBottom()).toBeLessThanOrEqual(list().clientHeight * 2);
  } finally { await first.unmount(); }

  // W5 回收的是正文，不是阅读记录；重新核验后只能从远端最新页逐页向前接回。
  vi.mocked(loadTimeline).mockResolvedValue([]);
  const second = await renderPwa(<Harness height={400} modelName={null} thinking="off" />);
  try {
    const budget = api.claimHistoryEntryBudget(target);
    const { view, adjacent } = managedHistory(data, budget);
    expect(await api.openHistory(target, undefined, undefined, view)).toBe("ready");
    await expect.poll(() => Math.abs(rowOffset(saved.row) - offset)).toBeLessThanOrEqual(1);
    expect(adjacent).toHaveBeenCalled();
    expect(adjacent.mock.calls.every(([edge, related, round]) => edge.event_seq! <= 100 && related instanceof Map && !!round)).toBe(true);
    expectContinuousTo(100);
    expect(api.followingOutput).toBe(false);
    expectNoPagingControls();
    const reads = adjacent.mock.calls.length;
    userScrollTo(list().scrollHeight);
    await settleScroll();
    expect(adjacent).toHaveBeenCalledTimes(reads);
    expect(api.followingOutput).toBe(true);
    await expect.poll(() => fromBottom()).toBeLessThanOrEqual(1);
  } finally { await second.unmount(); }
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
    await expect.poll(() => document.querySelector(".pwa-composer-hint-layer .pwa-composer-hint")?.textContent ?? "").toContain("It's read-only.");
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
