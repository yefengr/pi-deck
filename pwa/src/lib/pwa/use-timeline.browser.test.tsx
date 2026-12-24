import { useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { pinMechanismMotion, unpinMechanismMotion } from "@/test/browser/motion";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { useTimeline } from "./use-timeline";
import { QUEUE_SNAPSHOT_TIMEOUT_MS } from "./timeline-queue-snapshot";
import { positionKey } from "./session-position-store";
import { readTimelinePreview } from "./timeline-reading-window";
import { receiveTimelineFrame } from "./timeline-frame-handler";
import type { PeerChannel } from "../pi-deck/peer-channel";
import { QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS, type TimelineScope, type TimelineViewItem } from "./timeline-runtime";
import type { ClientFrame, ServerFrame } from "../pi-deck/protocol-v2/frames";
import type { TimelineEvent } from "../pi-deck/protocol-v2/schema";
import { MessageList } from "@/components/pwa/message-list";
import { SCROLL_IDLE_MS } from "./scroll-idle-gate";
import { PwaUiProvider } from "@/components/pwa/pwa-ui-provider";
import { ATTACHMENT_MESSAGE_TYPE, ATTACHMENT_METADATA_TYPE } from "@pi-deck/protocol/session";
import { clearTimelineBranchCheckpoint, discardTimelineEventsAfter, ensureTimelineBranchCheckpoint, invalidateTimelineSessionContext, latestTimelineEvent, loadTimeline, mergeTimelineEvents, replaceTimelineEvents } from "./timeline-store";

vi.mock("./timeline-store", () => ({
  bindLiveHistory: () => async (write: () => Promise<void>) => { await write(); return true; },
  readAttachments: vi.fn(async () => {}),
  loadTimeline: vi.fn(async () => []), mergeTimelineEvents: vi.fn(async () => {}), replaceTimelineEvents: vi.fn(async () => {}), latestTimelineEvent: vi.fn(async () => null), discardTimelineEventsAfter: vi.fn(async () => {}),
  ensureTimelineBranchCheckpoint: vi.fn(async () => null), clearTimelineBranchCheckpoint: vi.fn(async () => {}), invalidateTimelineSessionContext: vi.fn(async () => {}),
  TimelineStoreConflictError: class extends Error {},
}));
const scope: TimelineScope = { deviceId: "device", endpointId: "endpoint", runtimeInstanceId: "runtime", sessionId: "session", leafId: "generation", selfSenderRef: "self", channelId: "channel" };
type Timeline = ReturnType<typeof useTimeline>;
const report = vi.fn();
const recoveryReport = vi.fn();
const recoveryClear = vi.fn();
const branchMismatch = vi.fn();
let api: Timeline;
// 与应用一致：endpoint working 只控制运行/等待展示，不决定一轮是否结束。
let piRunning = false;
function Harness({ recovery = false }: { recovery?: boolean }) {
  const channelRef = useRef<PeerChannel | null>(null);
  const timeline = useTimeline({ channelRef, reportHistoryFailure: report, ...(recovery ? { reportRecoveryFailure: recoveryReport, clearRecoveryFailure: recoveryClear } : {}) });
  useLayoutEffect(() => { api = timeline; });
  return <PwaUiProvider><div className="pwa-root"><div style={{ display: "flex", flexDirection: "column", height: 400 }}><MessageList initialBudget={timeline.initialBudget} cachedPreview={timeline.cachedPreview} items={timeline.items} resolvePosition={timeline.resolvePosition} earlierAttempt={timeline.earlierAttempt} hasEarlier={timeline.hasEarlier} catchupLoading={timeline.catchupLoading} loadingEarlier={timeline.loadingEarlier} onLoadEarlier={timeline.loadEarlier} loadEarlierFailed={timeline.loadEarlierFailed} autoLoadEarlier={!timeline.followingOutput} listRef={timeline.messageListRef} bottomSentinelRef={timeline.bottomSentinelRef} onScroll={timeline.handleScroll} running={piRunning} /></div></div></PwaUiProvider>;
}
function events(start: number, end: number, target = scope): TimelineEvent[] {
  return Array.from({ length: end - start + 1 }, (_, index) => {
    const seq = start + index;
    return { event_id: `${target.sessionId}-${seq}`, event_seq: seq, session_id: target.sessionId, leaf_id: target.leafId, timestamp: seq, group_id: `group-${seq}`, kind: "assistant", status: "complete", blocks: [{ type: "text", text: `Record ${seq}\n\n${"Readable output. ".repeat(10)}` }] };
  });
}
function start(headSeq: number, target = scope) {
  const frames: ClientFrame[] = [];
  api.startLive({ scope: target, headSeq, send: (frame) => { frames.push(frame); return true; }, onHistoryChanged: () => {}, onBranchMismatch: branchMismatch });
  return frames;
}
function reply(frames: ClientFrame[], records: TimelineEvent[], target = scope) {
  const request = frames.findLast((frame) => frame.type === "session_sync")!;
  const first = records[0].event_seq!;
  const frame: ServerFrame = { protocol_version: 2, type: "session_history_chunk", target_channel_id: target.channelId, in_reply_to: request.id, session_id: target.sessionId, leaf_id: target.leafId, chunk_index: 0, events: records, fragments: [], final_chunk: true, ...(first === 1 ? { eos: true } : { eos: false, next_before: first }) };
  expect(api.historyLoaderRef.current?.receive(frame)).toBe(true);
}
function sequences() { return api.items.flatMap((item) => item.kind === "event" ? [item.event.event_seq] : []); }
// 固定机制时钟，避免弹簧起步与尾段的亚像素位移被整数 scrollTop 采样掩盖。
beforeEach(pinMechanismMotion);
afterEach(async () => { unpinMechanismMotion(); piRunning = false; vi.useRealTimers(); vi.restoreAllMocks(); vi.mocked(loadTimeline).mockReset().mockResolvedValue([]); vi.mocked(mergeTimelineEvents).mockReset().mockResolvedValue(undefined); vi.mocked(replaceTimelineEvents).mockReset().mockResolvedValue(undefined); vi.mocked(latestTimelineEvent).mockReset().mockResolvedValue(null); branchMismatch.mockClear(); vi.mocked(discardTimelineEventsAfter).mockReset().mockResolvedValue(undefined); vi.mocked(ensureTimelineBranchCheckpoint).mockReset().mockResolvedValue(null); vi.mocked(clearTimelineBranchCheckpoint).mockReset().mockResolvedValue(undefined); vi.mocked(invalidateTimelineSessionContext).mockClear(); report.mockClear(); recoveryReport.mockClear(); recoveryClear.mockClear(); await page.viewport(1280, 900); });

test("complete empty queue snapshots notify React independently of stream display changes", async () => {
  const screen = await render(<Harness />);
  const snapshot = (extra: Partial<Extract<ServerFrame, { type: "queued_message_state" }>> = {}): ServerFrame => ({
    protocol_version: 2, type: "queued_message_state", session_id: scope.sessionId, leaf_id: scope.leafId,
    snapshot_id: "1", chunk_index: 0, final: true, items: [], ...extra,
  });
  try {
    flushSync(() => { start(0); });
    await expect.poll(() => api.catchingUp).toBe(false);
    const items = api.items;
    expect(api).toHaveProperty("queueSnapshotReady", false);
    // 不调用 applyTimelineChange：权威证据必须拥有独立于显示列表的订阅。
    flushSync(() => { api.runtimeRef.current.receive(snapshot({ final: false })); });
    expect(api).toHaveProperty("queueSnapshotReady", false);
    flushSync(() => { api.runtimeRef.current.receive(snapshot({ chunk_index: 1 })); });
    expect(api).toHaveProperty("queueSnapshotReady", true);
    expect(api.items).toBe(items);
    flushSync(() => { api.runtimeRef.current.markDisconnected(); });
    expect(api).toHaveProperty("queueSnapshotReady", false);
    flushSync(() => { api.runtimeRef.current.receive(snapshot({ snapshot_id: "2" })); });
    expect(api).toHaveProperty("queueSnapshotReady", false);
    flushSync(() => { start(0); });
    expect(api).toHaveProperty("queueSnapshotReady", false);
    flushSync(() => { api.runtimeRef.current.receive(snapshot({ snapshot_id: "3" })); });
    expect(api).toHaveProperty("queueSnapshotReady", true);
  } finally { await screen.unmount(); }
});

test("queue gaps and assembly deadlines resubscribe once without crossing sessions or unmount", async () => {
  const screen = await render(<Harness />);
  const reconnect = vi.fn();
  const begin = () => flushSync(() => {
    api.startLive({ scope, headSeq: 0, send: () => true, onHistoryChanged: () => {}, onBranchMismatch: branchMismatch, onQueueResync: reconnect });
  });
  const deliver = (id: number, index: number, final = false) => flushSync(() => {
    api.applyTimelineChange(api.runtimeRef.current.receive({ protocol_version: 2, type: "queued_message_state", session_id: scope.sessionId,
      leaf_id: scope.leafId, snapshot_id: String(id), chunk_index: index, final, items: [] }));
  });
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    begin();
    deliver(1, 0, true);
    expect(api.queueSnapshotReady).toBe(true);
    deliver(2, 0);
    expect(api.queueSnapshotReady).toBe(false);
    deliver(2, 2, true);
    deliver(3, 1);
    await Promise.resolve();
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(branchMismatch).not.toHaveBeenCalled();
    begin();
    deliver(4, 0);
    await vi.advanceTimersByTimeAsync(QUEUE_SNAPSHOT_TIMEOUT_MS - 1);
    expect(reconnect).toHaveBeenCalledTimes(1);
    deliver(5, 0);
    deliver(4, 1, true);
    await vi.advanceTimersByTimeAsync(1);
    expect(reconnect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(QUEUE_SNAPSHOT_TIMEOUT_MS);
    expect(reconnect).toHaveBeenCalledTimes(2);
    begin();
    deliver(6, 0);
    flushSync(() => api.disconnect());
    await vi.advanceTimersByTimeAsync(QUEUE_SNAPSHOT_TIMEOUT_MS);
    expect(reconnect).toHaveBeenCalledTimes(2);
    begin();
    deliver(7, 0);
  } finally { await screen.unmount(); }
  await vi.advanceTimersByTimeAsync(QUEUE_SNAPSHOT_TIMEOUT_MS);
  expect(reconnect).toHaveBeenCalledTimes(2);
});

test.each(["cancel", "insert"] as const)("missing %s result refreshes the subscription without replaying or retaining the lock", async action => {
  const screen = await render(<Harness />);
  const restart = vi.fn();
  const runtime = api.runtimeRef.current;
  const open = (id: number) => flushSync(() => {
    api.startLive({ scope, headSeq: 0, send: () => true, onHistoryChanged: () => {}, onBranchMismatch: branchMismatch, onQueueResync: restart });
    api.applyTimelineChange(runtime.receive({ protocol_version: 2, type: "queued_message_state", session_id: scope.sessionId,
      leaf_id: scope.leafId, snapshot_id: String(id), chunk_index: 0, final: true,
      items: [{ id: "waiting", text: "line", sender_ref: "other", attachment_count: 0, editable: true, insertable: true, created_at: 1 }] }));
  });
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    open(1);
    const key = runtime.pendingItems[0].clientRequestId;
    flushSync(() => api.applyTimelineChange(runtime.actOnQueued(key, action, "group")!.change));
    expect(runtime.actOnQueued(key, action, "group")).toBeNull();
    await vi.advanceTimersByTimeAsync(QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS);
    expect(restart).toHaveBeenCalledExactlyOnceWith("operation");
    open(2);
    expect(runtime.oldestQueueOperationAt).toBeUndefined();
    expect(runtime.pendingItems[0].cancelable).toBe(true);
    await vi.advanceTimersByTimeAsync(QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS);
    expect(restart).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); await screen.unmount(); }
});

test("moving-leaf model output renders before the formal message arrives", async () => {
  piRunning = true;
  const screen = await render(<Harness />);
  const base = { session_id: scope.sessionId, group_id: "stream-run" };
  const receive = (frame: ServerFrame) => flushSync(() => receiveTimelineFrame(frame, {
    runtime: api.runtimeRef.current,
    fragmentAssemblerRef: api.fragmentAssemblerRef,
    applyTimelineChange: api.applyTimelineChange,
    receiveRealtimeOutput: api.receiveRealtimeOutput,
    setError: report,
    setLastSyncedAt: vi.fn(),
  }));
  const partial = (delta: string, leafId: string): ServerFrame => ({
    ...base, protocol_version: 2, type: "timeline_partial", leaf_id: leafId,
    partial_id: "stream-message:assistant:0", kind: "assistant", status: "delta", delta,
  });
  try {
    flushSync(() => { start(0); });
    const list = api.messageListRef.current!;
    receive(partial("Output before completion", "assistant-marker-leaf"));
    await expect.poll(() => list.querySelector("article.partial")?.textContent).toContain("Output before completion");
    const workingStatus = list.querySelector(".pwa-thinking-status");
    expect(workingStatus?.textContent).toBe("Working…");
    expect(api.runtimeRef.current.formalEvents()).toEqual([]);
    expect(api.runtimeRef.current.currentScope?.leafId).toBe(scope.leafId);

    receive(partial(" keeps growing.", "next-marker-leaf"));
    await expect.poll(() => list.querySelector("article.partial")?.textContent).toContain("Output before completion keeps growing.");
    const event: TimelineEvent = {
      ...base, event_id: "stream-message", event_seq: 1, leaf_id: "formal-message-leaf", timestamp: 1,
      kind: "assistant", status: "complete", blocks: [{ type: "text", text: "Output before completion keeps growing." }],
    };
    receive({ protocol_version: 2, type: "timeline_event", session_id: base.session_id, leaf_id: event.leaf_id, event });
    expect(list.querySelectorAll("article")).toHaveLength(1);
    expect(list.querySelector("article")?.textContent).toContain("Output before completion keeps growing.");
    expect(list.querySelector("article.partial")).toBeNull();
    // 流式正文转正式记录时指示器保持挂载，不重新等待显示。
    expect(list.querySelector(".pwa-thinking-status")).toBe(workingStatus);
    expect(api.runtimeRef.current.currentScope?.leafId).toBe(event.leaf_id);
    receive(partial(" stale output", "assistant-marker-leaf"));
    expect(list.querySelectorAll("article")).toHaveLength(1);
    expect(list.querySelector("article.partial")).toBeNull();
    expect(list.textContent).not.toContain("stale output");
  } finally { await screen.unmount(); }
});

test.each([1280, 390])("same-run tool/reply cycles preserve DOM order and reading position at %ipx", async width => {
  await page.viewport(width, 844);
  piRunning = true;
  const screen = await render(<Harness />);
  const base = { session_id: scope.sessionId, leaf_id: scope.leafId, group_id: "same-run" };
  const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); };
  const receive = (frame: ServerFrame) => flushSync(() => api.applyTimelineChange(api.runtimeRef.current.receive(frame)));
  const commit = (event: TimelineEvent) => flushSync(() => api.applyTimelineChange(api.runtimeRef.current.commit(event)));
  const text = (id: string, delta: string): ServerFrame => ({ ...base, protocol_version: 2, type: "timeline_partial", partial_id: `${id}:assistant:0`, kind: "assistant", status: "delta", delta });
  const formal = (id: string, seq: number, value: string): TimelineEvent => ({ ...base, event_id: id, event_seq: seq, timestamp: 10_000 - seq, kind: "assistant", status: "complete", blocks: [{ type: "text", text: value }] });
  const tool = (id: string): ServerFrame => ({ ...base, protocol_version: 2, type: "timeline_partial", partial_id: `tool:${id}`, kind: "tool", tool_call_id: id, tool: "read", args: { path: `${id}.txt` }, status: "running" });
  const done = (id: string, seq: number): TimelineEvent => ({ ...base, event_id: `event:${id}`, event_seq: seq, timestamp: 10_000 - seq, kind: "tool", tool_call_id: id, tool: "read", args: { path: `${id}.txt` }, status: "complete", truncated: false, result: "ok" });
  try {
    flushSync(() => { start(0); });
    const history = Array.from({ length: 20 }, (_, i) => `Earlier paragraph ${i}.`).join("\n\n");
    commit(formal("A", 1, history));
    receive(tool("z-first"));
    receive(tool("a-second"));
    await settle();
    const list = api.messageListRef.current!;
    // 只数列表的顶层行；过程组内的工具明细不是独立消息行。
    const rows = () => [...list.querySelectorAll(":scope > article")];
    const original = rows();
    const processHead = list.querySelector("button.pwa-process-head")!;
    expect(processHead.getAttribute("aria-expanded")).toBe("false");
    expect(list.querySelector(".pwa-process-details")).toBeNull();
    const minimumTailSpace = 8;
    const expectVisibleWithClearance = (element: Element) => {
      const box = element.getBoundingClientRect();
      const viewport = list.getBoundingClientRect();
      expect(Math.round(box.top)).toBeGreaterThanOrEqual(Math.round(viewport.top));
      expect(Math.round(viewport.bottom - box.bottom)).toBeGreaterThanOrEqual(minimumTailSpace);
      expect(element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))).toBe(true);
    };
    // 新行按显示队列依次出现，运行中的过程组增长时跟随平滑接续；比较几何前等显示追上且滚动静止。
    const settleScroll = async () => {
      await expect.poll(() => api.displayPending).toBe(false);
      // 尾段量化可能连续三帧不动后再前进；等完整静止窗口，且必须在有界帧数内真正收敛。
      let stableSince = performance.now();
      let settled = false;
      for (let frame = 0; frame < 90 && !settled; frame += 1) {
        const top = list.scrollTop;
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        if (list.scrollTop !== top) stableSince = performance.now();
        settled = performance.now() - stableSince >= SCROLL_IDLE_MS;
      }
      expect(settled).toBe(true);
    };
    commit(done("a-second", 2));
    await settleScroll();
    // 活动区自本轮运行起一直在末尾占位；组头从不承载 Working。
    const slot = list.querySelector<HTMLElement>(":scope > .pwa-turn-activity")!;
    expect(slot).not.toBeNull();
    expect(list.querySelector(".pwa-process-working")).toBeNull();
    const beforeDone = { top: list.scrollTop, height: list.scrollHeight, rows: original.map(row => row.getBoundingClientRect().top) };
    commit(done("z-first", 3));
    await settleScroll();
    // 最后一个工具完成：活动区不变，不增加占高，也不搬动已稳定的行。
    expect(list.querySelector(":scope > .pwa-turn-activity")).toBe(slot);
    expect(list.querySelector(".pwa-process-working")).toBeNull();
    expect(list.scrollHeight).toBe(beforeDone.height);
    expect(Math.abs(list.scrollTop - beforeDone.top)).toBeLessThanOrEqual(1);
    original.forEach((row, index) => expect(Math.abs(row.getBoundingClientRect().top - beforeDone.rows[index]!)).toBeLessThanOrEqual(1));
    expectVisibleWithClearance(slot);
    expect(list.style.paddingBottom).toBe("");
    expect(api.followingOutput).toBe(true);
    receive(text("B", "After tools. ".repeat(25)));
    // 工具结果和结构间隔都已呈现：正文同步出首批字素，过程组不播放无谓的收起。
    const firstText = list.querySelector<HTMLElement>("article.partial")!;
    expect(firstText.textContent).toContain("Af");
    expect(firstText.textContent).not.toContain("After tools.");
    expect(firstText.classList.contains("pwa-enter-after-settle")).toBe(false);
    expect(processHead.getAttribute("aria-expanded")).toBe("false");
    expect(list.querySelector(".pwa-process-details")).toBeNull();
    // 两条工具从第一条起即在同一个过程组内：正文、过程组、正文。
    expect(rows()).toHaveLength(3);
    await expect.poll(() => list.querySelector("article.partial")?.textContent?.includes("After tools. ".repeat(25).trim())).toBe(true);
    await settleScroll();
    const reply = list.querySelector<HTMLElement>("article.partial")!;
    // 正文接在过程组之后，活动区仍是末尾同一个节点；组头不承载 Working。
    expect(list.querySelector(".pwa-process-working")).toBeNull();
    expect(list.querySelector(":scope > .pwa-turn-activity")).toBe(slot);
    expect(rows().slice(0, 2)).toEqual(original);
    await expect.element(reply).toBeVisible();
    expectVisibleWithClearance(reply);
    expectVisibleWithClearance(slot);
    expect(Math.round(reply.getBoundingClientRect().bottom)).toBeLessThanOrEqual(Math.round(slot.getBoundingClientRect().top));
    expect(api.followingOutput).toBe(true);
    expect(list.style.paddingBottom).toBe("");
    const reading = original[0].querySelectorAll("p")[5];
    // 真实回看先经过滚轮等输入中断逐帧跟随；只改 scrollTop 会在跟随仍在进行的慢机器上被当成外部漂移写回。
    list.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
    list.scrollTop += reading.getBoundingClientRect().top - list.getBoundingClientRect().top - 2;
    flushSync(() => list.dispatchEvent(new Event("scroll", { bubbles: true })));
    await settle();
    expect(api.followingOutput).toBe(false);
    const offset = () => reading.getBoundingClientRect().top - list.getBoundingClientRect().top;
    const before = offset();
    receive(text("B", "Continued without restarting."));
    commit(formal("B", 4, `${"After tools. ".repeat(25)}Continued without restarting.`));
    receive(tool("third"));
    commit(done("third", 5));
    receive(text("C", "Final summary."));
    commit(formal("C", 6, "Final summary."));
    // 新行按显示队列依次出现，等全部呈现后再检查顺序与阅读位置。
    await expect.poll(() => rows().length).toBe(5);
    await settle();
    expect(rows().slice(0, 3)).toEqual([...original, reply]);
    expect(list.querySelectorAll(".pwa-streaming")).toHaveLength(0);
    expect(Math.abs(offset() - before)).toBeLessThanOrEqual(1);
    expect(api.followingOutput).toBe(false);
  } finally { await screen.unmount(); }
});

test.each(["missing run_end", "run_end", "run_end with residual partial"] as const)("live frame delivery groups tools from the first call and finishes the turn only on run_end (%s)", async mode => {
  piRunning = true;
  const screen = await render(<Harness />);
  const base = { session_id: scope.sessionId, leaf_id: scope.leafId, group_id: "tool-run" };
  const receive = (frame: ServerFrame) => flushSync(() => receiveTimelineFrame(frame, {
    runtime: api.runtimeRef.current,
    fragmentAssemblerRef: api.fragmentAssemblerRef,
    applyTimelineChange: api.applyTimelineChange,
    receiveRealtimeOutput: api.receiveRealtimeOutput,
    setError: report,
    setLastSyncedAt: api.setLastSyncedAt,
  }));
  const formal = (event: TimelineEvent) => receive({ protocol_version: 2, type: "timeline_event", session_id: event.session_id, leaf_id: event.leaf_id, event });
  const partial = (id: string): ServerFrame => ({ ...base, protocol_version: 2, type: "timeline_partial", partial_id: `tool:${id}`, kind: "tool", tool_call_id: id, tool: "read", args: { path: `${id}.ts` }, status: "running" });
  const done = (id: string, seq: number): TimelineEvent => ({ ...base, event_id: `event:${id}`, event_seq: seq, timestamp: seq, kind: "tool", tool_call_id: id, tool: "read", args: { path: `${id}.ts` }, status: "complete", truncated: false, result: "ok" });
  try {
    flushSync(() => { expect(start(0)).toEqual([]); });
    const list = api.messageListRef.current!;
    const groups = () => list.querySelectorAll(".pwa-process-group");
    const cards = () => list.querySelectorAll(".pwa-process-group .pwa-tool-card");
    const head = () => list.querySelector<HTMLButtonElement>("button.pwa-process-head");
    const headWorking = () => head()?.querySelector(".pwa-process-working");
    const workingShown = () => list.querySelector(".pwa-turn-activity[data-working]");
    receive(partial("first"));
    await expect.poll(() => head()?.textContent).toContain("first.ts");
    expect(head()?.getAttribute("aria-expanded")).toBe("false");
    expect(list.querySelector(".pwa-process-details")).toBeNull();
    receive(partial("second"));
    // 并行工具从第一条起进入同一组；组头显示最新工具，保留其他运行工具的计数。
    await expect.poll(() => head()?.querySelector(".pwa-process-more")?.textContent).toBe("+1");
    expect(head()?.textContent).toContain("second.ts");
    expect(head()?.getAttribute("aria-expanded")).toBe("false");
    expect(groups()).toHaveLength(1);
    expect(cards()).toHaveLength(0);
    // 组头的运行图标可见时不显示 Working。
    expect(workingShown()).toBeNull();
    expect(headWorking()).toBeNull();
    await expect.element(screen.getByRole("button", { name: "Expand Read 2 files" })).toBeVisible();
    await screen.getByRole("button", { name: "Expand Read 2 files" }).click();
    // 手动展开后明细仍按开始顺序排列，后续正文和正式结束保持手动选择。
    await expect.poll(() => cards().length).toBe(2);
    expect([...cards()].map(card => card.querySelector(".pwa-tool-action-copy")?.textContent)).toEqual(["Readfirst.ts", "Readsecond.ts"]);

    formal(done("first", 1));
    await expect.poll(() => api.items.some(item => item.kind === "event" && item.event.event_id === "event:first")).toBe(true);
    expect(headWorking()).toBeNull();
    formal(done("second", 2));
    // 工具全部结束、Pi 仍 working：界面静止后在末尾活动区兜底；没有 run_end 不补完成时间。
    await expect.poll(() => workingShown()?.textContent).toBe("Working…");
    expect(headWorking()).toBeNull();
    expect(groups()).toHaveLength(1);
    expect(head()?.getAttribute("aria-expanded")).toBe("true");
    expect(list.querySelector(".pwa-turn-meta")).toBeNull();

    if (mode === "run_end with residual partial") {
      receive({ ...base, protocol_version: 2, type: "timeline_partial", partial_id: "unfinished:assistant:0", kind: "assistant", status: "delta", delta: "Still streaming" });
      await expect.poll(() => list.querySelector("article.partial")?.textContent).toContain("Still streaming");
      // 正文出现即隐藏 Working；它只在末尾活动区出现，不挂回较早的过程组。
      expect(headWorking()).toBeNull();
      expect(list.querySelector(":scope > .pwa-turn-activity")).not.toBeNull();
    }
    if (mode !== "missing run_end") {
      const timestamp = Date.UTC(2026, 0, 1, 9, 30);
      formal({ ...base, event_id: "run-end", event_seq: 3, timestamp, kind: "run_end", status: "complete" });
      await expect.poll(() => list.querySelector(".pwa-turn-meta time")?.getAttribute("datetime")).toBe(new Date(timestamp).toISOString());
      await expect.poll(() => vi.mocked(mergeTimelineEvents).mock.calls.some(([, values]) => values.some(event => event.kind === "run_end"))).toBe(true);
      // run_end 呈现后即使 working 尚未更新也收起活动区；过程组继续尊重手动展开。
      expect(list.querySelector(".pwa-turn-activity")).toBeNull();
      expect(headWorking()).toBeNull();
    } else {
      expect(headWorking()).toBeNull();
      expect(workingShown()).not.toBeNull();
    }
    expect(groups()).toHaveLength(1);
    expect(head()?.getAttribute("aria-expanded")).toBe("true");
    expect(cards()).toHaveLength(2);
    if (mode === "run_end") expect(api.items.some(item => item.kind === "partial")).toBe(false);
    if (mode === "run_end with residual partial") expect(api.items.some(item => item.kind === "partial" && item.partial.partial_id === "unfinished:assistant:0")).toBe(true);
    expect(api.messageListRef.current).toBe(list);
    expect(piRunning).toBe(true);
    expect(report).not.toHaveBeenCalled();
  } finally { await screen.unmount(); }
});

test("an oversized queue reports capacity without replacing existing messages", async () => {
  const screen = await render(<Harness />);
  try {
    flushSync(() => { start(0); });
    const existing = api.runtimeRef.current.sendUser("Keep this request")!;
    flushSync(() => api.applyTimelineChange(existing.change));
    const snapshot: Extract<ServerFrame, { type: "queued_message_state" }> = {
      protocol_version: 2, type: "queued_message_state", session_id: scope.sessionId,
      leaf_id: scope.leafId, snapshot_id: "1", chunk_index: 0, final: true,
      items: Array.from({ length: 129 }, (_, index) => ({ id: `queued-${index}`, text: "Queued", attachment_count: 0, sender_ref: scope.selfSenderRef, editable: true, insertable: true, created_at: index })),
    };
    flushSync(() => api.applyTimelineChange(api.runtimeRef.current.receive(snapshot)));
    expect(report).toHaveBeenCalledWith("Too many queued messages or attachments. Existing messages were kept. Reconnect after the queue gets smaller.");
    expect(api.runtimeRef.current.pendingItems).toHaveLength(1);
    expect(api.items).toEqual([expect.objectContaining({ clientRequestId: existing.frame.client_request_id, text: "Keep this request" })]);
  } finally { await screen.unmount(); }
});

test.each([0, 30, 31])("reconnect gap %i retains or replaces the view and merges concurrent live events", async (gap) => {
  const screen = await render(<Harness />);
  try {
    start(0);
    api.applyTimelineChange(api.runtimeRef.current.prependHistory(events(1, 5)));
    await expect.poll(sequences).toEqual([1, 2, 3, 4, 5]);
    const list = document.querySelector(".pwa-message-list");
    api.disconnect();
    const frames = start(5 + gap);
    api.loadEarlier();
    if (gap === 0) {
      await expect.poll(() => api.catchingUp).toBe(false);
      expect(frames).toHaveLength(0);
      expect(sequences()).toEqual([1, 2, 3, 4, 5]);
      return;
    }
    expect(sequences()).toEqual([1, 2, 3, 4, 5]);
    const concurrent = events(6 + gap, 6 + gap)[0];
    api.applyTimelineChange(api.runtimeRef.current.commit(concurrent));
    await expect.poll(() => frames.length).toBe(1);
    const first = gap === 30 ? 6 : 7;
    expect(frames[0]).toMatchObject({ type: "session_sync", before: 6 + gap, limit: 30 });
    reply(frames, events(first, 5 + gap));
    await expect.poll(() => api.catchingUp).toBe(false);
    await expect.poll(sequences).toEqual(Array.from({ length: gap === 30 ? 36 : 31 }, (_, index) => (gap === 30 ? 1 : 7) + index));
    expect(document.querySelector(".pwa-message-list")).toBe(list);
    expect(api.catchupFailed).toBe(false);
  } finally { await screen.unmount(); }
});

test("preserves a reader's anchor through a small catchup on mobile", async () => {
  await page.viewport(390, 844);
  const screen = await render(<Harness />);
  try {
    start(0);
    api.applyTimelineChange(api.runtimeRef.current.prependHistory(events(1, 20)));
    await expect.poll(() => document.querySelectorAll("article").length).toBe(20);
    const list = api.messageListRef.current!;
    list.scrollTop = 200;
    list.dispatchEvent(new Event("scroll", { bubbles: true }));
    await expect.poll(() => api.followingOutput).toBe(false);
    const article = list.querySelectorAll("article")[2];
    const offset = article.getBoundingClientRect().top - list.getBoundingClientRect().top;
    api.disconnect();
    const frames = start(22);
    await expect.poll(() => frames.length).toBe(1);
    reply(frames, events(21, 22));
    await expect.poll(() => sequences().length).toBe(22);
    await expect.poll(() => Math.abs(article.getBoundingClientRect().top - list.getBoundingClientRect().top - offset)).toBeLessThanOrEqual(1);
    expect(api.followingOutput).toBe(false);
  } finally { await screen.unmount(); }
});

async function readMiddle(near = false) {
  const frames = start(30);
  await expect.poll(() => frames.length).toBe(1);
  reply(frames, events(1, 30));
  await expect.poll(() => sequences().length).toBe(30);
  const list = api.messageListRef.current!;
  await expect.poll(() => list.scrollHeight - list.scrollTop - list.clientHeight).toBeLessThanOrEqual(1);
  list.scrollTop = near ? list.scrollHeight - list.clientHeight - 130 : Math.round(list.scrollHeight * 0.36);
  list.dispatchEvent(new Event("scroll", { bubbles: true }));
  await expect.poll(() => api.followingOutput).toBe(false);
  api.rememberSessionPosition();
  const position = api.sessionPositions.get(positionKey(scope));
  if (!position || position.following) throw new Error("Missing reading position");
  const offset = () => [...list.querySelectorAll<HTMLElement>("[data-viewport-row]")].find(row => row.dataset.viewportRow === position.row)?.getBoundingClientRect().top;
  return { list, offset, top: offset()!, position };
}

test.each([390, 1440])("at %ipx A → B → A uses the saved preview, isolates unverified output and counts each group once", async width => {
  await page.viewport(width, 900);
  const screen = await render(<Harness />);
  try {
    const { offset, top, position } = await readMiddle(true);
    flushSync(() => api.switchLive(null));
    start(0, { ...scope, endpointId: "b", sessionId: "b" });
    vi.mocked(loadTimeline).mockResolvedValueOnce(events(1, 30));
    flushSync(() => api.switchLive(scope));
    await expect.poll(() => api.runtimeRef.current.previewing).toBe(true);
    expect(api.runtimeRef.current.currentScope).toBeNull();
    // 早于握手的队列快照也会携带当前投影，不得抢先展示预热缓存。
    flushSync(() => api.applyTimelineChange(api.runtimeRef.current.receive({
      protocol_version: 2, type: "queued_message_state", session_id: scope.sessionId, leaf_id: scope.leafId,
      snapshot_id: "1", chunk_index: 0, final: true, items: [],
    })));
    expect(sequences()).toEqual([]);
    vi.mocked(ensureTimelineBranchCheckpoint).mockResolvedValueOnce(position.boundary!);
    const frames = start(33);
    await expect.poll(() => frames.length).toBe(1);
    expect(frames[0]).toMatchObject({ before: 31, limit: 1 });
    receiveLive(events(34, 34)[0]!);
    expect(sequences()).toEqual([]);
    reply(frames, events(30, 30));
    await expect.poll(() => frames.length).toBe(2);
    expect(frames[1]).toMatchObject({ before: 34, limit: 3 });
    reply(frames, events(31, 33).map(event => ({ ...event, group_id: event.event_seq === 33 ? "group-32" : `group-${event.event_seq}` })));
    await expect.poll(() => sequences().at(-1)).toBe(34);
    expect(api.unreadOutput).toBe(3);
    expect(api.followingOutput).toBe(false);
    expect(Math.abs(offset()! - top)).toBeLessThanOrEqual(1);
    api.showLatest();
    await expect.poll(() => api.followingOutput).toBe(true);
    expect(api.unreadOutput).toBe(0);
  } finally { await screen.unmount(); }
});

test("a verified resume on the same page preserves reading more than two screens from the end", async () => {
  const screen = await render(<Harness />);
  try {
    const { list, offset, top } = await readMiddle();
    expect(list.scrollHeight - list.scrollTop - list.clientHeight).toBeGreaterThan(2 * list.clientHeight);
    const retained = api.park();
    if (!retained) throw new Error("Expected a verified timeline");
    flushSync(() => api.restore(retained, { preserveReading: true, send: () => true, onHistoryChanged: vi.fn(), onQueueResync: vi.fn() }));
    await expect.poll(() => api.followingOutput).toBe(false);
    expect(Math.abs(offset()! - top)).toBeLessThanOrEqual(1);
  } finally { await screen.unmount(); }
});

test("A → B → A reuses the prefetched window across a Worker change and restores reading after verification", async () => {
  const screen = await render(<Harness />);
  try {
    const { offset, top, position } = await readMiddle(true);
    expect(position).not.toHaveProperty("runtime");
    const other = { ...scope, endpointId: "b", sessionId: "b", channelId: "channel-b" };
    flushSync(() => api.switchLive(null));
    const otherFrames = start(1, other);
    await expect.poll(() => otherFrames.length).toBe(1);
    reply(otherFrames, events(1, 1, other), other);
    await expect.poll(sequences).toEqual([1]);

    const cached = events(1, 30);
    vi.mocked(loadTimeline).mockClear().mockResolvedValueOnce(cached);
    const preview = readTimelinePreview(scope);
    await preview.events;
    const reopened = { ...scope, runtimeInstanceId: "runtime-a-next", channelId: "channel-a-next" };
    flushSync(() => api.switchLive(reopened, preview));
    expect(loadTimeline).toHaveBeenCalledTimes(1);
    expect(api.runtimeRef.current.previewing).toBe(true);
    expect(sequences()).toEqual([]);

    vi.mocked(latestTimelineEvent).mockResolvedValueOnce(cached.at(-1)!);
    vi.mocked(ensureTimelineBranchCheckpoint).mockResolvedValueOnce(position.boundary!);
    const frames = start(33, reopened);
    await expect.poll(() => frames.length).toBe(1);
    expect(frames[0]).toMatchObject({ channel_id: reopened.channelId, before: 31, limit: 1 });
    expect(sequences()).toEqual([]);
    reply(frames, events(30, 30, reopened), reopened);
    await expect.poll(() => frames.length).toBe(2);
    expect(frames[1]).toMatchObject({ channel_id: reopened.channelId, before: 34, limit: 3 });
    expect(sequences()).toEqual([]);
    reply(frames, events(31, 33, reopened), reopened);
    await expect.poll(sequences).toEqual(Array.from({ length: 33 }, (_, index) => index + 1));
    expect(api.followingOutput).toBe(false);
    expect(api.unreadOutput).toBe(3);
    expect(Math.abs(offset()! - top)).toBeLessThanOrEqual(1);
    expect(branchMismatch).not.toHaveBeenCalled();
  } finally { await screen.unmount(); }
});

test.each(["preview", "checking"])("scrolling during %s takes precedence over the saved follow intent even with a distant new head", async phase => {
  const screen = await render(<Harness />);
  try {
    const mark = { eventSeq: 30, eventId: "session-30" };
    api.sessionPositions.set(positionKey(scope), { following: true, boundary: mark });
    vi.mocked(loadTimeline).mockResolvedValueOnce(events(1, 30));
    vi.mocked(ensureTimelineBranchCheckpoint).mockResolvedValueOnce(mark);
    api.switchLive(scope);
    await expect.poll(() => sequences().length).toBe(30);
    const list = api.messageListRef.current!;
    await expect.poll(() => list.scrollHeight - list.scrollTop - list.clientHeight).toBeLessThanOrEqual(1);
    const scroll = async () => {
      list.dispatchEvent(new WheelEvent("wheel", { deltaY: -200 }));
      list.scrollTop = Math.floor(list.scrollHeight / 3);
      list.dispatchEvent(new Event("scroll"));
      await expect.poll(() => api.followingOutput).toBe(false);
    };
    if (phase === "preview") await scroll();
    const frames = start(300);
    await expect.poll(() => frames.length).toBe(1);
    if (phase === "checking") await scroll();
    const top = list.scrollTop;
    reply(frames, events(30, 30));
    await expect.poll(() => frames.length).toBe(2);
    reply(frames, events(271, 300));
    await expect.poll(() => frames.length).toBe(3);
    expect(frames[2]).toMatchObject({ before: 271, limit: 160 });
    reply(frames, events(111, 270));
    await expect.poll(() => frames.length).toBe(4);
    expect(frames[3]).toMatchObject({ before: 111, limit: 81 });
    reply(frames, events(30, 110));
    await expect.poll(() => api.catchingUp).toBe(false);
    expect(sequences()).toEqual(Array.from({ length: 300 }, (_, i) => i + 1));
    expect(Math.abs(list.scrollTop - top)).toBeLessThanOrEqual(1);
    expect(api.latestEntryVisible).toBe(true);
  } finally { await screen.unmount(); }
});

test.each([0, 30, 31])("%i new events across reconnect preserve the anchor and count only a contiguous verified increment", async count => {
  const screen = await render(<Harness />);
  try {
    const { offset, top, position } = await readMiddle();
    api.disconnect();
    vi.mocked(ensureTimelineBranchCheckpoint).mockResolvedValueOnce(position.boundary!);
    const frames = start(30 + count);
    await expect.poll(() => frames.length).toBe(1);
    expect(frames[0]).toMatchObject({ before: 31, limit: 1 });
    reply(frames, events(30, 30));
    if (count) {
      await expect.poll(() => frames.length).toBe(2);
      expect(frames[1]).toMatchObject({ before: 31 + count, limit: 30 });
      reply(frames, events(count + 1, count + 30));
      if (count === 31) {
        await expect.poll(() => frames.length).toBe(3);
        expect(frames[2]).toMatchObject({ before: 32, limit: 2 });
        reply(frames, events(30, 31));
      }
    }
    await expect.poll(() => api.catchingUp).toBe(false);
    expect(api.followingOutput).toBe(false);
    expect(api.unreadOutput).toBe(count);
    expect(Math.abs(offset()! - top)).toBeLessThanOrEqual(1);
    expect(sequences()).toEqual(Array.from({ length: 30 + count }, (_, i) => i + 1));
    expect(branchMismatch).not.toHaveBeenCalled();
  } finally { await screen.unmount(); }
});

test("session replacement keeps the old bookmark, while invalidation discards it and a late preview never replaces the new target", async () => {
  const screen = await render(<Harness />);
  try {
    const { position } = await readMiddle();
    api.invalidateScope(true);
    expect(api.sessionPositions.get(positionKey(scope))).toEqual(position);
    let release!: (events: TimelineEvent[]) => void;
    vi.mocked(loadTimeline).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    api.switchLive(scope);
    const other = { ...scope, sessionId: "other" };
    api.switchLive(null);
    const requests = start(1, other);
    await expect.poll(() => requests.length).toBe(1);
    reply(requests, events(1, 1, other), other);
    await expect.poll(() => sequences().length).toBe(1);
    release(events(1, 30));
    await new Promise(resolve => requestAnimationFrame(resolve));
    expect(sequences()).toEqual([1]);
    expect(api.runtimeRef.current.currentScope?.sessionId).toBe("other");
    expect(api.sessionPositions.get(positionKey(other))).toBeUndefined();
    api.switchLive(null);
    start(30);
    api.invalidateScope();
    expect(api.sessionPositions.get(positionKey(scope))).toBeUndefined();
  } finally { await screen.unmount(); }
});

test.each(["latest", "read", "conflict"] as const)("a large gap bridges back from latest while preserving the visible row through retry and %s", async action => {
  const screen = await render(<Harness />);
  try {
    const { list, offset, top } = await readMiddle();
    api.disconnect();
    const frames = start(240);
    await expect.poll(() => frames.length).toBe(1);
    reply(frames, events(211, 240));
    await expect.poll(() => frames.length).toBe(2);
    expect(Math.abs(offset()! - top)).toBeLessThanOrEqual(1);
    expect(frames[1]).toMatchObject({ before: 211, limit: 160 });
    expect(sequences().at(-1)).toBe(30);
    receiveLive(events(241, 241)[0]!);
    expect(api.unreadOutput).toBe(0);
    await expect.poll(() => api.latestEntryVisible).toBe(true);
    expect(api.followingOutput).toBe(false);
    api.historyLoaderRef.current!.receive({ protocol_version: 2, type: "protocol_error", target_channel_id: scope.channelId, in_reply_to: frames[1]!.id, code: "internal_error", message: "unavailable" });
    await expect.poll(() => api.catchupFailed).toBe(true);
    expect(sequences().at(-1)).toBe(30);
    const retry = api.retryCatchup();
    await expect.poll(() => frames.length).toBe(3);
    expect(frames[2]).toMatchObject({ before: 211, limit: 160 });
    if (action === "latest") {
      api.showLatest();
      await expect.poll(() => api.followingOutput).toBe(true);
      reply(frames, events(51, 210));
      expect(await retry).toBe(true);
      await expect.poll(() => sequences().at(-1)).toBe(241);
      expect(api.followingOutput).toBe(true);
      expect(api.historyLoaderRef.current!.receive({ protocol_version: 2, type: "protocol_error", target_channel_id: scope.channelId, in_reply_to: frames[2]!.id, code: "internal_error", message: "late" })).toBe(false);
      return;
    }
    reply(frames, events(51, 210));
    await expect.poll(() => frames.length).toBe(4);
    expect(frames[3]).toMatchObject({ before: 51, limit: 21 });
    if (action === "conflict") {
      reply(frames, [{ ...events(30, 30)[0]!, event_id: "foreign" }, ...events(31, 50)]);
      expect(await retry).toBe(false);
      expect(branchMismatch).toHaveBeenCalledOnce();
      expect(sequences().at(-1)).toBe(30);
      return;
    }
    reply(frames, events(30, 50));
    expect(await retry).toBe(true);
    await expect.poll(() => sequences()).toEqual(Array.from({ length: 241 }, (_, i) => i + 1));
    expect(api.followingOutput).toBe(false);
    expect(Math.abs(offset()! - top)).toBeLessThanOrEqual(1);
    expect(api.latestEntryVisible).toBe(true);
    expect(api.unreadOutput).toBe(211);
    api.showLatest();
    await expect.poll(() => api.followingOutput).toBe(true);
    list.scrollTop -= 120;
    list.dispatchEvent(new Event("scroll"));
    await expect.poll(() => api.followingOutput).toBe(false);
    receiveLive(events(242, 242)[0]!);
    await expect.poll(() => api.unreadOutput).toBe(1);
  } finally { await screen.unmount(); }
});

test("a regressed local head outside the preview prevents even an apparently appendable catchup", async () => {
  const screen = await render(<Harness />);
  try {
    vi.mocked(loadTimeline).mockResolvedValueOnce(events(11, 40));
    vi.mocked(latestTimelineEvent).mockResolvedValueOnce(events(80, 80)[0]!);
    api.switchLive(scope);
    await expect.poll(() => sequences().length).toBe(30);
    const frames = start(50);
    await expect.poll(() => branchMismatch.mock.calls.length).toBe(1);
    expect(frames).toEqual([]);
    expect(sequences().at(-1)).toBe(40);
    expect(vi.mocked(mergeTimelineEvents)).not.toHaveBeenCalled();
  } finally { await screen.unmount(); }
});

test("unverified append isolates live commits, unread and earlier requests across failed verification and disconnect", async () => {
  const screen = await render(<Harness />);
  try {
    const { position } = await readMiddle();
    api.disconnect();
    vi.mocked(mergeTimelineEvents).mockClear();
    vi.mocked(ensureTimelineBranchCheckpoint).mockResolvedValueOnce(position.boundary!);
    const frames = start(32);
    await expect.poll(() => frames.length).toBe(1);
    receiveLive(events(33, 33)[0]!);
    expect(api.unreadOutput).toBe(0);
    api.loadEarlier();
    api.historyLoaderRef.current!.receive({ protocol_version: 2, type: "protocol_error", target_channel_id: scope.channelId, in_reply_to: frames[0]!.id, code: "internal_error", message: "not verified" });
    await expect.poll(() => api.catchupFailed).toBe(true);
    expect(frames).toHaveLength(1);
    flushSync(() => api.disconnect());
    expect(sequences()).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    expect(api.runtimeRef.current.formalEvents()).toHaveLength(30);
    expect(api.unreadOutput).toBe(0);
    expect(vi.mocked(mergeTimelineEvents)).not.toHaveBeenCalled();
  } finally { await screen.unmount(); }
});

async function bridgeLongReconnect() {
  const frames = start(240);
  await expect.poll(() => frames.length).toBe(1);
  reply(frames, events(211, 240));
  await expect.poll(() => frames.length).toBe(2);
  reply(frames, events(51, 210));
  await expect.poll(() => frames.length).toBe(3);
  reply(frames, events(30, 50));
  await expect.poll(() => sequences().length).toBe(240);
}

test.each(["live", "bridged"])("a second disconnect while verifying the %s view restores bookmarking, reconnect and offline Latest", async mode => {
  const screen = await render(<Harness />);
  try {
    const { list, offset, top, position } = await readMiddle();
    if (mode === "bridged") {
      api.disconnect();
      await bridgeLongReconnect();
    }
    const head = mode === "bridged" ? 240 : 30;
    api.sessionPositions.set(positionKey(scope), null);
    api.disconnect();
    vi.mocked(ensureTimelineBranchCheckpoint).mockResolvedValueOnce({ eventSeq: head, eventId: `session-${head}` });
    const retry = start(head);
    await expect.poll(() => retry.length).toBe(1);
    expect(retry[0]).toMatchObject({ before: head + 1, limit: 1 });
    flushSync(() => api.disconnect());
    api.rememberSessionPosition();
    expect(api.sessionPositions.get(positionKey(scope))).toMatchObject({ following: false, row: position.row });
    expect(Math.abs(offset()! - top)).toBeLessThanOrEqual(1);
    if (mode === "live") {
      api.sessionPositions.set(positionKey(scope), null);
      await bridgeLongReconnect();
      expect(Math.abs(offset()! - top)).toBeLessThanOrEqual(1);
      api.disconnect();
    }
    api.showLatest();
    await expect.poll(() => api.followingOutput).toBe(true);
    expect(sequences().at(-1)).toBe(240);
    await expect.poll(() => list.scrollHeight - list.clientHeight - list.scrollTop).toBeLessThanOrEqual(1);
  } finally { await screen.unmount(); }
});

test("online reading restores a first message attachment across the window boundary after branch verification", async () => {
  const first = await render(<Harness />);
  const { position } = await readMiddle();
  await first.unmount();
  const screen = await render(<Harness />);
  try {
    const rows = events(1, 30);
    rows[0] = { ...rows[0]!, kind: "user", event_id: "message", message_id: "message", sender_ref: "owner", origin: "pwa", delivery: "normal", status: "committed", blocks: [{ type: "text", text: "fallback" }], group_id: "group-1" };
    const request = { version: 1, client_request_id: "req", sender_ref: "owner" };
    const custom = { session_id: scope.sessionId, leaf_id: scope.leafId, timestamp: 31, kind: "custom", truncated: false } as const;
    const latest: TimelineEvent[] = [
      { ...custom, event_id: "meta", event_seq: 31, payload: { custom_type: ATTACHMENT_METADATA_TYPE, data: { ...request, text: "hello", attachments: [{ attachment_id: "file", file_name: "notes.txt", mime_type: "text/plain", byte_length: 1024, sha256: "a".repeat(64) }] } } },
      { ...custom, event_id: "bind", event_seq: 32, payload: { custom_type: ATTACHMENT_MESSAGE_TYPE, data: { ...request, message_id: "message" } } },
      ...events(33, 60),
    ];
    vi.mocked(ensureTimelineBranchCheckpoint).mockResolvedValueOnce(position.boundary!);
    vi.mocked(loadTimeline).mockImplementation(async (_, __, range) => range?.end === 30 ? rows : []);
    const frames = start(60);
    await expect.poll(() => frames.length).toBe(1);
    expect(sequences()).toEqual([]);
    reply(frames, events(30, 30));
    await expect.poll(() => frames.length).toBe(2);
    reply(frames, latest);
    await expect.poll(() => sequences().at(-1)).toBe(60);
    await expect.element(screen.getByText("notes.txt", { exact: true })).not.toBeInTheDocument();
    await expect.poll(() => api.loadingEarlier).toBe(false);
    expect(api.hasEarlier).toBe(true);
    api.loadEarlier();
    await expect.poll(() => sequences().length).toBe(60);
    await expect.element(screen.getByText("notes.txt", { exact: true })).toBeInTheDocument();
    expect(sequences()).toEqual([...rows, ...latest].map(row => row.event_seq));
    api.showLatest();
    expect(frames).toHaveLength(2);
  } finally { await screen.unmount(); }
});

test("a fresh page skips a distant persisted anchor without fetching a separate reading window", async () => {
  const first = await render(<Harness />);
  await readMiddle();
  await first.unmount();
  const second = await render(<Harness />);
  try {
    vi.mocked(loadTimeline).mockResolvedValueOnce([]).mockResolvedValueOnce(events(1, 30));
    const frames = start(300);
    await expect.poll(() => frames.length).toBe(1);
    expect(sequences()).toEqual([]);
    reply(frames, events(271, 300));
    await expect.poll(() => sequences().at(-1)).toBe(300);
    expect(api.followingOutput).toBe(true);
    expect(sequences()[0]).toBe(271);
    expect(frames).toHaveLength(1);
    api.rememberSessionPosition();
    expect(api.sessionPositions.get(positionKey(scope))).toMatchObject({ following: true });
  } finally { await second.unmount(); }
});

test("history recovery owns errors until atomic persistence succeeds and keeps unrelated queue errors", async () => {
  const screen = await render(<Harness recovery />);
  try {
    const frames = start(40);
    await expect.poll(() => frames.length).toBe(1);
    api.historyLoaderRef.current!.receive({ protocol_version: 2, type: "protocol_error", in_reply_to: frames[0]!.id, code: "internal_error", message: "history failed" });
    await expect.poll(() => api.catchupFailed).toBe(true);
    expect(recoveryReport).toHaveBeenLastCalledWith("history failed");
    expect(report).not.toHaveBeenCalled();
    expect(api.runtimeRef.current.replacing).toBe(true);
    const clears = recoveryClear.mock.calls.length;
    let release!: () => void;
    vi.mocked(mergeTimelineEvents).mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const retry = api.retryCatchup();
    expect(await api.retryCatchup()).toBe(false);
    await expect.poll(() => frames.length).toBe(2);
    reply(frames, events(11, 40));
    await expect.poll(() => typeof release).toBe("function");
    expect(api.runtimeRef.current.replacing).toBe(true);
    expect(api.runtimeRef.current.sendUser("Keep local")).toBeNull();
    expect(recoveryClear).toHaveBeenCalledTimes(clears);
    api.applyTimelineChange({ items: api.runtimeRef.current.currentItems(), observed: [], committed: [], unknown: [], pendingCapacityExceeded: true });
    expect(report).toHaveBeenCalledTimes(1);
    release();
    expect(await retry).toBe(true);
    await expect.poll(() => api.catchupFailed).toBe(false);
    expect(api.runtimeRef.current.replacing).toBe(false);
    expect(recoveryClear).toHaveBeenCalledTimes(clears + 1);
    expect(report).toHaveBeenCalledTimes(1);
    expect(api.runtimeRef.current.sendUser("Synthetic ready send")).not.toBeNull();
  } finally { await screen.unmount(); }
});

test("history recovery persistence failure stays gated and retries without refetching", async () => {
  const screen = await render(<Harness recovery />);
  try {
    vi.mocked(mergeTimelineEvents).mockRejectedValueOnce(new Error("quota"));
    const frames = start(2);
    await expect.poll(() => frames.length).toBe(1);
    const clears = recoveryClear.mock.calls.length;
    reply(frames, events(1, 2));
    await expect.poll(() => api.catchupFailed).toBe(true);
    expect(recoveryReport).toHaveBeenLastCalledWith("Could not update local history.");
    expect(report).not.toHaveBeenCalled();
    expect(recoveryClear).toHaveBeenCalledTimes(clears);
    expect(api.runtimeRef.current.sendUser("not ready")).toBeNull();
    expect(await api.retryCatchup()).toBe(true);
    expect(frames).toHaveLength(1);
    expect(recoveryClear).toHaveBeenCalledTimes(clears + 1);
    expect(api.runtimeRef.current.replacing).toBe(false);
  } finally { await screen.unmount(); }
});

test("history recovery scope changes isolate old persistence success and failure", async () => {
  const screen = await render(<Harness recovery />);
  try {
    let release!: () => void;
    vi.mocked(mergeTimelineEvents).mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const old = start(1);
    const oldLoader = api.historyLoaderRef.current!;
    await expect.poll(() => old.length).toBe(1);
    reply(old, events(1, 1));
    await expect.poll(() => typeof release).toBe("function");
    api.disconnect();
    const nextScope = { ...scope, sessionId: "next-recovery" };
    const next = start(2, nextScope);
    await expect.poll(() => next.length).toBe(1);
    api.historyLoaderRef.current!.receive({ protocol_version: 2, type: "protocol_error", in_reply_to: next[0]!.id, code: "internal_error", message: "new failure" });
    await expect.poll(() => api.catchupFailed).toBe(true);
    const clears = recoveryClear.mock.calls.length;
    release();
    expect(oldLoader.receive({ protocol_version: 2, type: "protocol_error", in_reply_to: old[0]!.id, code: "internal_error", message: "late failure" })).toBe(false);
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    expect(recoveryClear).toHaveBeenCalledTimes(clears);
    expect(recoveryReport).toHaveBeenCalledTimes(1);
    expect(recoveryReport).toHaveBeenLastCalledWith("new failure");
    expect(api.catchupFailed).toBe(true);
  } finally { await screen.unmount(); }
});

test("failed initial catchup can be retried once without losing concurrent output", async () => {
  const screen = await render(<Harness />);
  try {
    const frames = start(40);
    await expect.poll(() => frames.length).toBe(1);
    api.historyLoaderRef.current!.receive({ protocol_version: 2, type: "protocol_error", in_reply_to: frames[0].id, code: "internal_error", message: "history failed" });
    await expect.poll(() => api.catchupFailed).toBe(true);
    expect(api.loadEarlierFailed).toBe(false);
    api.applyTimelineChange(api.runtimeRef.current.commit(events(41, 41)[0]));
    const first = api.retryCatchup();
    const duplicate = api.retryCatchup();
    await expect.poll(() => frames.length).toBe(2);
    expect(await duplicate).toBe(false);
    reply(frames, events(11, 40));
    expect(await first).toBe(true);
    await expect.poll(() => sequences().length).toBe(31);
    expect(api.catchupFailed).toBe(false);
    // 补齐成功后顶部恢复为可自动加载，不残留失败状态。
    await expect.poll(() => api.loadEarlierFailed).toBe(false);
    expect(document.querySelector(".pwa-earlier")).toBeNull();
  } finally { await screen.unmount(); }
});

test("scope replacement starts from authoritative history and reduced motion skips fading", async () => {
  const matchMedia = window.matchMedia.bind(window);
  // 只改 matches 会让内建方法随原型丢失，监听方需要在同一实例上继续订阅。
  vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    const list = matchMedia(query);
    if (query !== "(prefers-reduced-motion: reduce)") return list;
    return {
      get matches() { return true; }, media: list.media, onchange: null,
      addEventListener: list.addEventListener.bind(list), removeEventListener: list.removeEventListener.bind(list),
      addListener: list.addListener.bind(list), removeListener: list.removeListener.bind(list),
      dispatchEvent: list.dispatchEvent.bind(list),
    } as MediaQueryList;
  });
  vi.mocked(loadTimeline).mockImplementation(async () => []);
  const screen = await render(<Harness />);
  try {
    start(30);
    const nextScope = { ...scope, sessionId: "new-session", leafId: "new-generation" };
    const current = start(2, nextScope);
    await expect.poll(() => current.length).toBe(1);
    reply(current, events(1, 2, nextScope), nextScope);
    await expect.poll(() => sequences().length).toBe(2);
    expect(api.catchingUp).toBe(false);
    expect(api.items.every((item) => item.kind !== "event" || item.event.session_id === "new-session")).toBe(true);
  } finally { await screen.unmount(); }
});

test("keeps the old branch through failed persistence and commits a successful retry atomically", async () => {
  const screen = await render(<Harness />);
  const next = { ...scope, sessionId: "next", leafId: "next-leaf" };
  try {
    start(0);
    api.applyTimelineChange(api.runtimeRef.current.prependHistory(events(1, 2)));
    await expect.poll(sequences).toEqual([1, 2]);
    vi.mocked(replaceTimelineEvents).mockRejectedValueOnce(new Error("quota"));
    api.invalidateScope();
    const frames = start(3, next);
    await expect.poll(() => frames.length).toBe(1);
    api.applyTimelineChange(api.runtimeRef.current.commit(events(4, 4, next)[0]));
    expect(sequences()).toEqual([1, 2]);
    expect(api.runtimeRef.current.sendUser("not while replacing")).toBeNull();
    reply(frames, events(1, 3, next), next);
    await expect.poll(() => api.catchupFailed).toBe(true);
    expect(api.items.every((item) => item.kind === "event" && item.event.session_id === scope.sessionId)).toBe(true);
    const retry = api.retryCatchup();
    expect(await retry).toBe(true);
    await expect.poll(sequences).toEqual([1, 2, 3, 4]);
    expect(api.items.every((item) => item.kind === "event" && item.event.session_id === next.sessionId)).toBe(true);
  } finally { await screen.unmount(); }
});

test("repeats the final atomic replace when realtime output arrives during persistence", async () => {
  let releaseFirstWrite!: () => void;
  vi.mocked(replaceTimelineEvents).mockImplementationOnce(() => new Promise<void>((resolve) => { releaseFirstWrite = resolve; }));
  const screen = await render(<Harness />);
  const next = { ...scope, sessionId: "next-during-write", leafId: "next-leaf" };
  try {
    start(0);
    api.applyTimelineChange(api.runtimeRef.current.prependHistory(events(1, 2)));
    await expect.poll(sequences).toEqual([1, 2]);

    api.invalidateScope();
    const frames = start(1, next);
    await expect.poll(() => frames.length).toBe(1);
    reply(frames, events(1, 1, next), next);
    await expect.poll(() => vi.mocked(replaceTimelineEvents).mock.calls.length).toBe(1);
    api.applyTimelineChange(api.runtimeRef.current.commit(events(2, 2, next)[0]));
    expect(sequences()).toEqual([1, 2]);

    releaseFirstWrite();
    await expect.poll(() => vi.mocked(replaceTimelineEvents).mock.calls.length).toBe(2);
    await expect.poll(sequences).toEqual([1, 2]);
    expect(vi.mocked(replaceTimelineEvents).mock.calls.at(-1)?.[1].map((event) => event.event_seq)).toEqual([1, 2]);
  } finally { await screen.unmount(); }
});

test("retries an empty branch replacement after persistence fails without requesting history", async () => {
  const screen = await render(<Harness />);
  const empty = { ...scope, sessionId: "empty-session", leafId: null };
  try {
    start(0);
    api.applyTimelineChange(api.runtimeRef.current.prependHistory(events(1, 2)));
    await expect.poll(sequences).toEqual([1, 2]);
    vi.mocked(replaceTimelineEvents).mockRejectedValueOnce(new Error("quota"));

    api.invalidateScope();
    const frames = start(0, empty);
    expect(frames).toEqual([]);
    await expect.poll(() => api.catchupFailed).toBe(true);
    expect(sequences()).toEqual([1, 2]);

    expect(await api.retryCatchup()).toBe(true);
    await expect.poll(sequences).toEqual([]);
    expect(vi.mocked(replaceTimelineEvents)).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: empty.sessionId, leafId: null }), []);
  } finally { await screen.unmount(); }
});

test("reset and disconnect preserve the previous formal branch and cancel staged output", async () => {
  const screen = await render(<Harness />);
  const next = { ...scope, sessionId: "next", leafId: "next-leaf" };
  try {
    start(0);
    api.applyTimelineChange(api.runtimeRef.current.prependHistory(events(1, 2)));
    await expect.poll(sequences).toEqual([1, 2]);
    api.invalidateScope();
    expect(api.runtimeRef.current.currentScope).toBeNull();
    await expect.poll(sequences).toEqual([1, 2]);
    const frames = start(3, next);
    await expect.poll(() => frames.length).toBe(1);
    api.applyTimelineChange(api.runtimeRef.current.commit(events(4, 4, next)[0]));
    api.disconnect();
    await expect.poll(sequences).toEqual([1, 2]);
    expect(api.runtimeRef.current.currentScope).toBeNull();
    const empty = start(0, next);
    expect(empty).toEqual([]);
    await expect.poll(sequences).toEqual([]);
  } finally { await screen.unmount(); }
});

test.each([
  ["the same runtime after a large gap", scope],
  ["a restarted Pi resuming the same session", { ...scope, runtimeInstanceId: "runtime-restarted", channelId: "channel-2" }],
])("reconnecting %s merges the latest window into local history instead of replacing it", async (_label, target) => {
  const screen = await render(<Harness />);
  try {
    const first = start(40);
    await expect.poll(() => first.length).toBe(1);
    reply(first, events(11, 40));
    await expect.poll(() => sequences().length).toBe(30);
    api.disconnect();

    const frames = start(100, target);
    await expect.poll(() => frames.length).toBe(1);
    reply(frames, events(71, 100, target), target);
    await expect.poll(sequences).toEqual(Array.from({ length: 30 }, (_, index) => 71 + index));
    expect(vi.mocked(replaceTimelineEvents)).not.toHaveBeenCalled();
    expect(vi.mocked(mergeTimelineEvents).mock.calls.at(-1)?.[1].map((event) => event.event_seq)).toEqual(Array.from({ length: 30 }, (_, index) => 71 + index));
  } finally { await screen.unmount(); }
});

test("a lower head for the same session still replaces the stale local projection", async () => {
  const screen = await render(<Harness />);
  try {
    const first = start(40);
    await expect.poll(() => first.length).toBe(1);
    reply(first, events(11, 40));
    await expect.poll(() => sequences().length).toBe(30);
    api.disconnect();

    const frames = start(20);
    await expect.poll(() => frames.length).toBe(1);
    expect(vi.mocked(loadTimeline)).toHaveBeenCalledTimes(1);
    reply(frames, events(1, 20));
    await expect.poll(() => vi.mocked(replaceTimelineEvents).mock.calls.length).toBe(1);
    expect(vi.mocked(replaceTimelineEvents).mock.calls[0]?.[1].map((event) => event.event_seq)).toEqual(Array.from({ length: 20 }, (_, index) => 1 + index));
  } finally { await screen.unmount(); }
});

test("an earlier page that arrives while a finger is down is held until the scroll settles", async () => {
  const screen = await render(<Harness />);
  const syncs = (frames: ClientFrame[]) => frames.filter((frame): frame is Extract<ClientFrame, { type: "session_sync" }> => frame.type === "session_sync");
  try {
    const frames = start(200);
    await expect.poll(() => syncs(frames).length).toBe(1);
    reply(frames, events(171, 200));
    await expect.poll(() => sequences().length).toBe(30);
    const list = api.messageListRef.current!;
    await expect.poll(() => list.scrollHeight - list.clientHeight - list.scrollTop).toBeLessThanOrEqual(1);

    const finger = new Touch({ identifier: 1, target: list, clientX: 10, clientY: 10 });
    list.dispatchEvent(new TouchEvent("touchstart", { touches: [finger] }));
    list.dispatchEvent(new TouchEvent("touchmove", { touches: [new Touch({ identifier: 1, target: list, clientX: 10, clientY: 100 })] }));
    list.scrollTop = 0;
    await expect.poll(() => syncs(frames).length).toBe(2);
    reply(frames, events(11, 170));
    // 手指未抬起：这一页暂存，不改动滚动几何，顶部仍按加载中显示，也不继续请求更早的页。
    await new Promise((resolve) => setTimeout(resolve, SCROLL_IDLE_MS + 100));
    expect(sequences()).toHaveLength(30);
    expect(api.loadingEarlier).toBe(true);
    expect(syncs(frames)).toHaveLength(2);

    list.dispatchEvent(new TouchEvent("touchend"));
    await expect.poll(() => sequences().length).toBe(190);
  } finally { await screen.unmount(); }
});

test("auto-loads earlier history near the top only after the reader leaves the latest output, and stops after a failure", async () => {
  const screen = await render(<Harness />);
  const syncs = (frames: ClientFrame[]) => frames.filter((frame): frame is Extract<ClientFrame, { type: "session_sync" }> => frame.type === "session_sync");
  const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  try {
    const frames = start(200);
    await expect.poll(() => syncs(frames).length).toBe(1);
    reply(frames, events(171, 200));
    await expect.poll(() => sequences().length).toBe(30);
    const list = api.messageListRef.current!;
    await expect.poll(() => list.scrollHeight - list.clientHeight - list.scrollTop).toBeLessThanOrEqual(1);
    for (let index = 0; index < 4; index += 1) await nextFrame();
    // 跟随最新输出时不向前加载。
    expect(syncs(frames)).toHaveLength(1);

    list.dispatchEvent(new WheelEvent("wheel", { deltaY: -500 }));
    list.scrollTop = 0;
    await expect.poll(() => syncs(frames).length).toBe(2);
    expect([syncs(frames)[1]!.before, syncs(frames)[1]!.limit]).toEqual([171, 160]);
    await expect.poll(() => list.querySelector(".pwa-earlier-loading svg")).not.toBeNull();
    reply(frames, events(11, 170));
    await expect.poll(() => sequences().length).toBe(190);

    // 用户主动滚回顶部伴随输入事件；没有输入的跳顶会被当作系统覆盖前插位置而恢复。
    list.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
    list.scrollTop = 0;
    await expect.poll(() => syncs(frames).length).toBe(3);
    const failed = syncs(frames)[2]!;
    expect(api.historyLoaderRef.current?.receive({ protocol_version: 2, type: "protocol_error", target_channel_id: scope.channelId, in_reply_to: failed.id, code: "internal_error", message: "History unavailable" })).toBe(true);
    for (let attempt = 3; attempt <= 5; attempt++) {
      await expect.poll(() => syncs(frames).length).toBe(attempt + 1);
      expect(list.querySelector(".pwa-earlier")).toBeNull();
      const retry = syncs(frames)[attempt]!;
      expect([retry.before, retry.limit]).toEqual([11, 10]);
      api.historyLoaderRef.current!.receive({ protocol_version: 2, type: "protocol_error", in_reply_to: retry.id, code: "internal_error", message: "History unavailable" });
    }
    await expect.element(screen.getByText("Couldn't load earlier records. Scroll up again to retry.")).toBeVisible();
    expect(report).not.toHaveBeenCalled();
    expect(list.querySelector(".pwa-earlier button")).toBeNull();
    list.scrollTop = 0;
    list.dispatchEvent(new Event("scroll"));
    for (let index = 0; index < 4; index += 1) await nextFrame();
    expect(syncs(frames)).toHaveLength(6);
    list.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp" }));
    await expect.poll(() => syncs(frames).length).toBe(7);
    // 断线销毁 loader 后不保留失败状态。
    const retried = syncs(frames)[6]!;
    expect(api.historyLoaderRef.current?.receive({ protocol_version: 2, type: "protocol_error", target_channel_id: scope.channelId, in_reply_to: retried.id, code: "internal_error", message: "History unavailable" })).toBe(true);
    await expect.poll(() => api.loadEarlierFailed).toBe(true);
    api.disconnect();
    await expect.poll(() => api.loadEarlierFailed).toBe(false);
  } finally { await screen.unmount(); }
});

const historyTarget = { deviceId: scope.deviceId, endpointId: scope.endpointId, sessionId: scope.sessionId };

test.each([false, true])("a pending history preview is read once and cannot retake a later selection (leave: %s)", async leave => {
  const screen = await render(<Harness />);
  const page = Promise.withResolvers<TimelineEvent[]>();
  try {
    vi.mocked(loadTimeline).mockReturnValueOnce(page.promise);
    const preview = readTimelinePreview(historyTarget, "history");
    const opening = flushSync(() => api.openHistory(historyTarget, undefined, undefined, preview));
    expect(api.history?.status).toBe("loading");
    if (leave) flushSync(() => api.switchLive(null));
    page.resolve([...events(2, 3), ...events(7, 8)]);
    expect(await opening).toBe(leave ? null : "ready");
    expect(loadTimeline).toHaveBeenCalledTimes(1);
    await expect.poll(sequences).toEqual(leave ? [] : [2, 3, 7, 8]);
    expect(api.history?.status).toBe(leave ? undefined : "ready");
  } finally { await screen.unmount(); }
});

test("a read-only history opens at its newest saved records and pages earlier ones through the same held prepend", async () => {
  vi.mocked(loadTimeline).mockResolvedValue(events(1, 200));
  const screen = await render(<Harness />);
  try {
    flushSync(() => { api.openHistory(historyTarget); });
    expect(api.history?.status).toBe("loading");
    await expect.poll(() => sequences().length).toBe(30);
    expect(sequences()[0]).toBe(171);
    expect(api.history).toMatchObject({ status: "ready" });
    expect(api.history?.events).toHaveLength(200);
    expect(api.hasEarlier).toBe(true);
    expect(api.historyShownCount()).toBe(30);
    expect(vi.mocked(loadTimeline)).toHaveBeenCalledWith({ ...historyTarget, leafId: null }, undefined, { limit: 31, related: expect.any(Map) });
    const list = api.messageListRef.current!;
    await expect.poll(() => list.scrollHeight - list.clientHeight - list.scrollTop).toBeLessThanOrEqual(1);

    const finger = new Touch({ identifier: 1, target: list, clientX: 10, clientY: 10 });
    list.dispatchEvent(new TouchEvent("touchstart", { touches: [finger] }));
    list.dispatchEvent(new TouchEvent("touchmove", { touches: [new Touch({ identifier: 1, target: list, clientX: 10, clientY: 100 })] }));
    list.scrollTop = 0;
    // 本地页立即读出，但手指未抬起时同样暂存，不改动滚动几何，也不连续展开。
    await expect.poll(() => api.loadingEarlier).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, SCROLL_IDLE_MS + 100));
    expect(sequences()).toHaveLength(30);

    list.dispatchEvent(new TouchEvent("touchend"));
    await expect.poll(() => sequences().length).toBe(190);
    expect(api.historyShownCount()).toBe(190);
    // 只读：不写回本地，也没有 Relay 加载器。
    expect(vi.mocked(mergeTimelineEvents)).not.toHaveBeenCalled();
    expect(api.historyLoaderRef.current).toBeNull();
  } finally { await screen.unmount(); }
});

test("a read-only history reopens at its saved expansion and survives a relay disconnect until it is left", async () => {
  vi.mocked(loadTimeline).mockResolvedValue([...events(1, 5), ...events(150, 200)]);
  const screen = await render(<Harness />);
  try {
    flushSync(() => { api.openHistory(historyTarget, 54); });
    await expect.poll(() => sequences().length).toBe(54);
    expect(sequences().slice(0, 4)).toEqual([3, 4, 5, 150]);
    expect(api.hasEarlier).toBe(true);

    api.disconnect();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(sequences()).toHaveLength(54);
    expect(api.history?.status).toBe("ready");

    flushSync(() => { api.switchLive(null); });
    expect(api.items).toEqual([]);
    expect(api.history).toBeNull();
    expect(api.historyShownCount()).toBeNull();
    expect(api.runtimeRef.current.readOnlyView).toBe(false);
  } finally { await screen.unmount(); }
});

test("opening a history ends the live session and a failed local read is reported", async () => {
  const screen = await render(<Harness />);
  try {
    const frames = start(200);
    await expect.poll(() => frames.filter((frame) => frame.type === "session_sync").length).toBe(1);
    vi.mocked(loadTimeline).mockRejectedValueOnce(new Error("blocked"));
    flushSync(() => { api.openHistory(historyTarget); });
    expect(api.historyLoaderRef.current).toBeNull();
    expect(api.runtimeRef.current.currentScope).toBeNull();
    expect(api.runtimeRef.current.acceptsTimelineFrame({ protocol_version: 2, type: "timeline_event", session_id: scope.sessionId, leaf_id: scope.leafId, event: events(201, 201)[0]! })).toBe(false);
    await expect.poll(() => api.history?.status).toBe("error");
    expect(api.items).toEqual([]);
    expect(api.hasEarlier).toBe(false);
  } finally { await screen.unmount(); }
});

test("a cold start replaces saved records when the persisted sequence is ahead of the head", async () => {
  vi.mocked(latestTimelineEvent).mockResolvedValue(events(100, 100)[0]!);
  const screen = await render(<Harness />);
  try {
    const frames = start(50);
    await expect.poll(() => frames.length).toBe(1);
    // 本地记录已过期：不以它们填充窗口，取得权威记录后整段替换。
    expect(vi.mocked(loadTimeline)).not.toHaveBeenCalled();
    reply(frames, events(21, 50));
    await expect.poll(() => vi.mocked(replaceTimelineEvents).mock.calls.length).toBe(1);
    expect(vi.mocked(replaceTimelineEvents).mock.calls[0]?.[1].map((event) => event.event_seq)).toEqual(Array.from({ length: 30 }, (_, index) => 21 + index));
    expect(vi.mocked(mergeTimelineEvents)).not.toHaveBeenCalled();
  } finally { await screen.unmount(); }
});

test("a cold start of an empty session clears saved records left from another branch", async () => {
  vi.mocked(latestTimelineEvent).mockResolvedValue(events(5, 5)[0]!);
  const screen = await render(<Harness />);
  try {
    expect(start(0)).toEqual([]);
    await expect.poll(() => vi.mocked(discardTimelineEventsAfter).mock.calls.length).toBe(1);
    expect(vi.mocked(discardTimelineEventsAfter)).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: scope.sessionId }), 0, expect.any(String));
    expect(vi.mocked(replaceTimelineEvents)).not.toHaveBeenCalled();
  } finally { await screen.unmount(); }
});

function DisplayHarness({ onDisplay }: { onDisplay: (items: TimelineViewItem[]) => void }) {
  const channelRef = useRef<PeerChannel | null>(null);
  const timeline = useTimeline({ channelRef, reportHistoryFailure: report });
  useLayoutEffect(() => { api = timeline; });
  useLayoutEffect(() => onDisplay(timeline.items), [timeline.items, onDisplay]);
  return null;
}

function displayPartial(delta: string, mode: "assistant" | "thinking" | "blocks" | "tool" = "assistant"): ServerFrame {
  const base = { protocol_version: 2 as const, type: "timeline_partial" as const, session_id: scope.sessionId, leaf_id: scope.leafId, group_id: "display-run", partial_id: mode === "thinking" ? "display:thinking:0" : "display:assistant:0", status: "delta" as const };
  if (mode === "tool") return { ...base, kind: "tool", tool: "bash", tool_call_id: "display-call", delta };
  if (mode === "blocks") return { ...base, kind: "assistant", blocks: [{ type: "text", text: delta }] };
  return { ...base, kind: mode, delta };
}
function displayText(items: TimelineViewItem[]): string | undefined {
  const item = items[0];
  return item?.kind === "partial" && ("blocks" in item.partial || "delta" in item.partial) ? item.partial.blocks?.map(block => block.text).join("\n") ?? item.partial.delta : undefined;
}

test.each(["assistant", "thinking", "blocks", "tool"] as const)("hook coalesces %s frame bursts into one latest display commit per frame", async mode => {
  const onDisplay = vi.fn();
  const screen = await render(<DisplayHarness onDisplay={onDisplay} />);
  try {
    flushSync(() => api.applyTimelineChange(api.runtimeRef.current.setScope(scope), true));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    flushSync(() => api.applyTimelineChange(api.runtimeRef.current.receive(displayPartial("ok", mode))));
    const before = onDisplay.mock.calls.length;
    for (let i = 0; i < 100; i++) flushSync(() => api.applyTimelineChange(api.runtimeRef.current.receive(displayPartial(mode === "blocks" ? `ok${"x".repeat(i + 1)}` : "x", mode))));
    expect(onDisplay).toHaveBeenCalledTimes(before);
    flushSync(() => vi.advanceTimersByTime(16));
    expect(onDisplay).toHaveBeenCalledTimes(before + 1);
    flushSync(() => vi.advanceTimersByTime(96));
    expect(onDisplay.mock.calls.length).toBeLessThanOrEqual(before + 7);
    // 按目标延迟匀速放完积压，不在固定窗口内倾倒。
    flushSync(() => vi.advanceTimersByTime(2000));
    expect(displayText(api.items)).toBe(`ok${"x".repeat(100)}`);
  } finally { vi.useRealTimers(); await screen.unmount(); }
});

test("hidden hook keeps receiving and saving formal events and resumes with the latest full snapshot", async () => {
  const onDisplay = vi.fn();
  const screen = await render(<DisplayHarness onDisplay={onDisplay} />);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  try {
    flushSync(() => api.applyTimelineChange(api.runtimeRef.current.setScope(scope), true));
    flushSync(() => api.applyTimelineChange(api.runtimeRef.current.receive(displayPartial("Starting answer"))));
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    const before = onDisplay.mock.calls.length;
    flushSync(() => api.applyTimelineChange(api.runtimeRef.current.receive(displayPartial(" latest background tail"))));
    expect(onDisplay).toHaveBeenCalledTimes(before);
    hidden.mockReturnValue(false);
    flushSync(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(displayText(api.items)).toBe("Starting answer latest background tail");
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    const beforeFormal = onDisplay.mock.calls.length;
    receiveLive({ ...events(1, 1)[0]!, event_id: "display", group_id: "display-run" });
    expect(api.runtimeRef.current.formalEvents()).toHaveLength(1);
    await expect.poll(() => vi.mocked(mergeTimelineEvents).mock.calls.length).toBe(1);
    expect(onDisplay).toHaveBeenCalledTimes(beforeFormal);
    hidden.mockReturnValue(false);
    flushSync(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(api.items.some(item => item.kind === "event")).toBe(true);
    expect(api.items.some(item => item.kind === "partial")).toBe(false);
  } finally { hidden.mockRestore(); await screen.unmount(); }
});

test.each(["disconnect", "clearTimeline", "switchLive", "startLive", "unmount"] as const)("%s prevents an old display timer from writing into the next lifecycle", async action => {
  const onDisplay = vi.fn();
  const screen = await render(<DisplayHarness onDisplay={onDisplay} />);
  let mounted = true;
  try {
    flushSync(() => api.applyTimelineChange(api.runtimeRef.current.setScope(scope), true));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    flushSync(() => api.applyTimelineChange(api.runtimeRef.current.receive(displayPartial("Old scope with a buffered tail"))));
    if (action === "unmount") { await screen.unmount(); mounted = false; }
    else flushSync(() => {
      if (action === "switchLive") api.switchLive(null);
      else if (action === "startLive") start(1, { ...scope, sessionId: "next-scope" });
      else api[action]();
    });
    const before = onDisplay.mock.calls.length;
    flushSync(() => vi.advanceTimersByTime(200));
    expect(onDisplay).toHaveBeenCalledTimes(before);
    if (action !== "unmount") expect(displayText(api.items)).toBeUndefined();
  } finally { vi.useRealTimers(); if (mounted) await screen.unmount(); }
});

const checkpoint50 = { eventSeq: 50, eventId: "session-50" };

test.each(["latest", "checkpoint"])("slow local %s stops at the shared deadline and only an explicit retry resumes", async stage => {
  const screen = await render(<DisplayHarness onDisplay={vi.fn()} />);
  const blocked = Promise.withResolvers<null>();
  try {
    if (stage === "latest") vi.mocked(latestTimelineEvent).mockReturnValueOnce(blocked.promise);
    else {
      // 前一阶段用去 3 秒，等检查点时只剩 2 秒，不能从头计时。
      vi.mocked(latestTimelineEvent).mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(events(80, 80)[0]!), 3_000)));
      vi.mocked(ensureTimelineBranchCheckpoint).mockReturnValueOnce(blocked.promise);
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const frames = start(80);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(frames).toHaveLength(0);
    expect(api.catchupFailed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    await expect.poll(() => api.catchupFailed).toBe(true);
    expect(api.catchingUp).toBe(false);
    expect(api.runtimeRef.current.sendUser("not ready")).toBeNull();
    blocked.resolve(null);
    await new Promise(resolve => requestAnimationFrame(resolve));
    expect(frames).toHaveLength(0);
    expect(api.catchupFailed).toBe(true);
    const retry = api.retryCatchup();
    await expect.poll(() => frames.length).toBe(1);
    reply(frames, events(51, 80));
    expect(await retry).toBe(true);
    await expect.poll(() => api.catchupFailed).toBe(false);
    expect(sequences()).toHaveLength(30);
    expect(frames).toHaveLength(1);
  } finally { blocked.resolve(null); vi.useRealTimers(); await screen.unmount(); }
});

test("retry reads a fresh snapshot while the first local head is still pending", async () => {
  const screen = await render(<DisplayHarness onDisplay={vi.fn()} />);
  const blocked = Promise.withResolvers<TimelineEvent | null>();
  try {
    vi.mocked(latestTimelineEvent).mockReturnValueOnce(blocked.promise).mockResolvedValueOnce(null);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const frames = start(80);
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    await expect.poll(() => api.catchupFailed).toBe(true);
    expect(frames).toHaveLength(0);
    expect(api.runtimeRef.current.sendUser("not ready")).toBeNull();

    const retry = api.retryCatchup();
    await expect.poll(() => vi.mocked(latestTimelineEvent).mock.calls.length).toBe(2);
    await expect.poll(() => frames.length).toBe(1);
    expect(frames[0]).toMatchObject({ before: 81, limit: 30 });
    blocked.resolve(events(100, 100)[0]!);
    await new Promise(resolve => requestAnimationFrame(resolve));
    expect(api.catchingUp).toBe(true);
    expect(api.runtimeRef.current.sendUser("still gated")).toBeNull();
    expect(frames).toHaveLength(1);
    reply(frames, events(51, 80));
    expect(await retry).toBe(true);
    await expect.poll(() => api.catchupFailed).toBe(false);
    expect(sequences().at(-1)).toBe(80);
    expect(branchMismatch).not.toHaveBeenCalled();
    expect(replaceTimelineEvents).not.toHaveBeenCalled();
    expect(discardTimelineEventsAfter).toHaveBeenCalledOnce();
  } finally { blocked.resolve(null); vi.useRealTimers(); await screen.unmount(); }
});

test("retry replaces a blocked checkpoint without letting its late mark verify the wrong branch", async () => {
  const screen = await render(<DisplayHarness onDisplay={vi.fn()} />);
  const blocked = Promise.withResolvers<typeof checkpoint50>();
  const mark = { eventSeq: 80, eventId: "session-80" };
  try {
    vi.mocked(latestTimelineEvent).mockResolvedValueOnce(events(80, 80)[0]!);
    vi.mocked(ensureTimelineBranchCheckpoint).mockReturnValueOnce(blocked.promise).mockResolvedValueOnce(mark);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const frames = start(80);
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    await expect.poll(() => api.catchupFailed).toBe(true);
    expect(frames).toHaveLength(0);
    const retry = api.retryCatchup();
    await expect.poll(() => frames.length).toBe(1);
    expect(frames[0]).toMatchObject({ before: 81, limit: 1 });
    expect(latestTimelineEvent).toHaveBeenCalledOnce();
    expect(ensureTimelineBranchCheckpoint).toHaveBeenCalledTimes(2);
    blocked.resolve(checkpoint50);
    await new Promise(resolve => requestAnimationFrame(resolve));
    expect(api.runtimeRef.current.sendUser("still gated")).toBeNull();
    expect(clearTimelineBranchCheckpoint).not.toHaveBeenCalled();
    reply(frames, events(80, 80));
    await expect.poll(() => frames.length).toBe(2);
    reply(frames, events(51, 80));
    expect(await retry).toBe(true);
    expect(clearTimelineBranchCheckpoint).toHaveBeenCalledExactlyOnceWith(scope, mark);
    expect(branchMismatch).not.toHaveBeenCalled();
  } finally { blocked.resolve(checkpoint50); vi.useRealTimers(); await screen.unmount(); }
});

test("late local persistence cannot commit or unlock a timed-out replacement", async () => {
  const screen = await render(<DisplayHarness onDisplay={vi.fn()} />);
  const blocked = Promise.withResolvers<void>();
  try {
    vi.mocked(mergeTimelineEvents).mockReturnValueOnce(blocked.promise);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const frames = start(2);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(frames).toHaveLength(1);
    reply(frames, events(1, 2));
    await vi.advanceTimersByTimeAsync(3_500);
    vi.useRealTimers();
    await expect.poll(() => api.catchupFailed).toBe(true);
    expect(mergeTimelineEvents).toHaveBeenCalledOnce();
    blocked.resolve();
    await new Promise(resolve => requestAnimationFrame(resolve));
    expect(api.runtimeRef.current.replacing).toBe(true);
    expect(api.runtimeRef.current.sendUser("not ready")).toBeNull();
    expect(await api.retryCatchup()).toBe(true);
    expect(frames).toHaveLength(1);
    await expect.poll(() => sequences()).toEqual([1, 2]);
  } finally { blocked.resolve(); vi.useRealTimers(); await screen.unmount(); }
});

test("a reconnect resumes an interrupted earlier page only after verifying the retained body", async () => {
  const screen = await render(<Harness />);
  try {
    const initial = start(80);
    await expect.poll(() => initial.length).toBe(1);
    reply(initial, events(51, 80));
    await expect.poll(() => sequences().length).toBe(30);
    const list = api.messageListRef.current!;
    list.dispatchEvent(new WheelEvent("wheel", { deltaY: -500 }));
    list.scrollTop = 0;
    await expect.poll(() => initial.length).toBe(2);
    flushSync(() => api.disconnect());
    vi.mocked(ensureTimelineBranchCheckpoint).mockResolvedValueOnce({ eventSeq: 80, eventId: "session-80" });
    const frames = start(80);
    await expect.poll(() => frames.length).toBe(1);
    expect(frames[0]).toMatchObject({ before: 81, limit: 1 });
    expect(sequences()).toHaveLength(30);
    reply(frames, events(80, 80));
    await expect.poll(() => frames.length).toBe(2);
    expect(frames[1]).toMatchObject({ before: 51, limit: 50 });
    reply(frames, events(1, 50));
    await expect.poll(() => sequences().length).toBe(80);
    expect(report).not.toHaveBeenCalled();
  } finally { await screen.unmount(); }
});

test.each([true, false])("new upward input after protected reconnect loads history (input during preparation: %s)", async early => {
  const screen = await render(<Harness />);
  const checkpoint = Promise.withResolvers<typeof checkpoint50>();
  const mark = { eventSeq: 80, eventId: "session-80" };
  try {
    const initial = start(80);
    await expect.poll(() => initial.length).toBe(1);
    reply(initial, events(51, 80));
    await expect.poll(() => sequences().length).toBe(30);
    await expect.poll(() => api.catchingUp).toBe(false);
    api.disconnect();
    vi.mocked(latestTimelineEvent).mockResolvedValueOnce(events(80, 80)[0]!);
    vi.mocked(ensureTimelineBranchCheckpoint).mockReturnValueOnce(checkpoint.promise);
    const frames = start(80);
    await expect.poll(() => api.catchingUp).toBe(true);
    const list = api.messageListRef.current!;
    const up = () => {
      list.dispatchEvent(new WheelEvent("wheel", { deltaY: -500 }));
      list.scrollTop = 0;
      list.dispatchEvent(new Event("scroll"));
    };
    if (early) {
      up();
      await expect.poll(() => api.followingOutput).toBe(false);
      expect(frames).toHaveLength(0);
      expect(api.loadingEarlier).toBe(false);
    }
    checkpoint.resolve(mark);
    await expect.poll(() => frames.length).toBe(1);
    expect(frames[0]).toMatchObject({ before: 81, limit: 1 });
    reply(frames, events(80, 80));
    await expect.poll(() => api.catchingUp).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(frames).toHaveLength(1);
    up();
    await expect.poll(() => frames.length).toBe(2);
    expect(frames[1]).toMatchObject({ before: 51, limit: 50 });
    reply(frames, events(1, 50));
    await expect.poll(() => sequences().length).toBe(80);
    expect(frames).toHaveLength(2);
  } finally { checkpoint.resolve(mark); await screen.unmount(); }
});

test("delayed checkpoint preparation blocks ordinary pagination only until verification starts", async () => {
  const screen = await render(<DisplayHarness onDisplay={vi.fn()} />);
  try {
    const initial = start(80);
    await expect.poll(() => initial.length).toBe(1);
    reply(initial, events(51, 80));
    await expect.poll(() => api.catchingUp).toBe(false);
    api.disconnect();

    let release!: (checkpoint: typeof checkpoint50) => void;
    vi.mocked(ensureTimelineBranchCheckpoint).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const frames = start(80);
    await expect.poll(() => typeof release).toBe("function");
    await expect.poll(() => api.catchingUp).toBe(true);
    expect(api.catchupLoading).toBe(false);
    const reads = vi.mocked(loadTimeline).mock.calls.length;
    flushSync(() => api.loadEarlier());
    expect(frames).toHaveLength(0);
    expect(vi.mocked(loadTimeline)).toHaveBeenCalledTimes(reads);
    expect(api.loadingEarlier).toBe(false);

    release(checkpoint50);
    await expect.poll(() => frames.length).toBe(1);
    expect(frames[0]).toMatchObject({ before: 51, limit: 1 });
    // 请求已发出但尚未回应：普通分页必须进入现有 verification 队列，不能继续被初始化门禁静默挡住。
    flushSync(() => api.loadEarlier());
    expect(api.loadingEarlier).toBe(true);
    expect(frames).toHaveLength(1);
    reply(frames, events(50, 50));
    await expect.poll(() => frames.length).toBe(2);
    expect(frames[1]).toMatchObject({ before: 51, limit: 50 });
    reply(frames, events(1, 50));
    await expect.poll(() => sequences().length).toBe(80);
    await expect.poll(() => api.loadingEarlier).toBe(false);
    expect(branchMismatch).not.toHaveBeenCalled();
    expect(vi.mocked(clearTimelineBranchCheckpoint)).toHaveBeenCalledTimes(1);
  } finally { await screen.unmount(); }
});

test("an old checkpoint callback cannot release a newer connection's preparation gate", async () => {
  const screen = await render(<DisplayHarness onDisplay={vi.fn()} />);
  try {
    const initial = start(80);
    await expect.poll(() => initial.length).toBe(1);
    reply(initial, events(51, 80));
    await expect.poll(() => api.catchingUp).toBe(false);

    let releaseOld!: (checkpoint: typeof checkpoint50) => void;
    let releaseNew!: (checkpoint: null) => void;
    vi.mocked(ensureTimelineBranchCheckpoint)
      .mockImplementationOnce(() => new Promise(resolve => { releaseOld = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { releaseNew = resolve; }));
    const old = start(80);
    await expect.poll(() => typeof releaseOld).toBe("function");
    await expect.poll(() => api.catchingUp).toBe(true);
    api.disconnect();
    const current = start(80);
    releaseOld(checkpoint50);
    await expect.poll(() => typeof releaseNew).toBe("function");
    await expect.poll(() => api.catchingUp).toBe(true);
    flushSync(() => api.loadEarlier());
    expect(old).toHaveLength(0);
    expect(current).toHaveLength(0);
    expect(api.loadingEarlier).toBe(false);

    // 无检查点的跳过路径也须释放门禁，允许用户重新发起分页。
    releaseNew(null);
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    flushSync(() => api.loadEarlier());
    await expect.poll(() => current.length).toBe(1);
    expect(current[0]).toMatchObject({ before: 51, limit: 50 });
    reply(current, events(1, 50));
    await expect.poll(() => sequences().length).toBe(80);
    expect(branchMismatch).not.toHaveBeenCalled();
    expect(vi.mocked(clearTimelineBranchCheckpoint)).not.toHaveBeenCalled();
  } finally { await screen.unmount(); }
});

test("checks the latest saved record against the current branch after catching up", async () => {
  vi.mocked(ensureTimelineBranchCheckpoint).mockResolvedValue(checkpoint50);
  const screen = await render(<Harness />);
  try {
    const frames = start(80);
    await expect.poll(() => frames.length).toBe(1);
    // 先照常补齐，不因核对拖慢打开。
    expect(frames[0]).toMatchObject({ type: "session_sync", before: 81, limit: 30 });
    reply(frames, events(51, 80));
    await expect.poll(() => sequences().length).toBe(30);
    await expect.poll(() => frames.length).toBe(2);
    expect(frames[1]).toMatchObject({ type: "session_sync", before: 51, limit: 1 });
    reply(frames, events(50, 50));
    // 核对通过才清除检查点。
    await expect.poll(() => vi.mocked(clearTimelineBranchCheckpoint).mock.calls.length).toBe(1);
    expect(vi.mocked(clearTimelineBranchCheckpoint)).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: scope.sessionId }), checkpoint50);
    expect(branchMismatch).not.toHaveBeenCalled();
    expect(invalidateTimelineSessionContext).not.toHaveBeenCalled();
    expect(vi.mocked(replaceTimelineEvents)).not.toHaveBeenCalled();
    // 检查点须在补齐记录写入前记下，否则会被新写入的当前分支记录顶替。
    expect(vi.mocked(ensureTimelineBranchCheckpoint).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(mergeTimelineEvents).mock.invocationCallOrder[0]!);
  } finally { await screen.unmount(); }
});

test("a saved record from an abandoned branch triggers branch recovery", async () => {
  vi.mocked(ensureTimelineBranchCheckpoint).mockResolvedValue(checkpoint50);
  const screen = await render(<Harness />);
  try {
    const frames = start(80);
    await expect.poll(() => frames.length).toBe(1);
    reply(frames, events(51, 80));
    await expect.poll(() => frames.length).toBe(2);
    reply(frames, [{ ...events(50, 50)[0]!, event_id: "new-branch-50" }]);
    await expect.poll(() => branchMismatch.mock.calls.length).toBe(1);
    // 已知换支后旧上下文先失效，检查点由随后的整段替换清除。
    expect(invalidateTimelineSessionContext).toHaveBeenCalledWith(scope, expect.any(String), expect.any(Function));
    expect(vi.mocked(clearTimelineBranchCheckpoint)).not.toHaveBeenCalled();
  } finally { await screen.unmount(); }
});

test("a checkpoint that cannot be saved still checks the latest saved record in this connection", async () => {
  vi.mocked(ensureTimelineBranchCheckpoint).mockRejectedValue(new Error("IndexedDB unavailable"));
  vi.mocked(latestTimelineEvent).mockResolvedValue(events(50, 50)[0]!);
  const screen = await render(<Harness />);
  try {
    const frames = start(80);
    await expect.poll(() => frames.length).toBe(1);
    reply(frames, events(51, 80));
    await expect.poll(() => frames.length).toBe(2);
    expect(frames[1]).toMatchObject({ type: "session_sync", before: 51, limit: 1 });
    reply(frames, [{ ...events(50, 50)[0]!, event_id: "new-branch-50" }]);
    await expect.poll(() => branchMismatch.mock.calls.length).toBe(1);
  } finally { await screen.unmount(); }
});

test("a pending checkpoint beyond the current head triggers branch recovery without a request", async () => {
  vi.mocked(ensureTimelineBranchCheckpoint).mockResolvedValue({ eventSeq: 90, eventId: "session-90" });
  const screen = await render(<Harness />);
  try {
    const frames = start(80);
    await expect.poll(() => frames.length).toBe(1);
    reply(frames, events(51, 80));
    await expect.poll(() => branchMismatch.mock.calls.length).toBe(1);
    expect(frames).toHaveLength(1);
  } finally { await screen.unmount(); }
});

test("a failed branch check keeps the authoritative page and retries verification before reusing older history", async () => {
  vi.mocked(ensureTimelineBranchCheckpoint).mockResolvedValue(checkpoint50);
  const screen = await render(<Harness />);
  try {
    const frames = start(80);
    await expect.poll(() => frames.length).toBe(1);
    reply(frames, events(51, 80));
    await expect.poll(() => frames.length).toBe(2);
    flushSync(() => api.loadEarlier());
    expect(api.loadingEarlier).toBe(true);
    expect(api.historyLoaderRef.current?.receive({ protocol_version: 2, type: "protocol_error", target_channel_id: scope.channelId, in_reply_to: frames[1]!.id, code: "internal_error", message: "History unavailable" })).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(branchMismatch).not.toHaveBeenCalled();
    expect(vi.mocked(clearTimelineBranchCheckpoint)).not.toHaveBeenCalled();
    expect(api.catchupFailed).toBe(true);
    expect(sequences()).toHaveLength(30);
    expect(api.loadingEarlier).toBe(false);
    expect(frames).toHaveLength(2);
    const retry = api.retryCatchup();
    await expect.poll(() => frames.length).toBe(3);
    expect(frames[2]).toMatchObject({ before: 51, limit: 1 });
    reply(frames, events(50, 50));
    expect(await retry).toBe(true);
    await expect.poll(() => api.catchupFailed).toBe(false);
    api.loadEarlier();
    await expect.poll(() => frames.length).toBe(4);
    expect(frames[3]).toMatchObject({ before: 51, limit: 50 });
  } finally { await screen.unmount(); }
});

test("an earlier page requested during the branch check runs after the check", async () => {
  vi.mocked(ensureTimelineBranchCheckpoint).mockResolvedValue(checkpoint50);
  const screen = await render(<Harness />);
  try {
    const frames = start(80);
    await expect.poll(() => frames.length).toBe(1);
    reply(frames, events(51, 80));
    await expect.poll(() => frames.length).toBe(2);
    api.loadEarlier();
    await expect.poll(() => api.loadingEarlier).toBe(true);
    expect(frames).toHaveLength(2);
    reply(frames, events(50, 50));
    await expect.poll(() => frames.length).toBe(3);
    expect(frames[2]).toMatchObject({ before: 51, limit: 50 });
    reply(frames, events(1, 50));
    await expect.poll(() => sequences().length).toBe(80);
  } finally { await screen.unmount(); }
});

function receiveLive(event: TimelineEvent) {
  flushSync(() => receiveTimelineFrame({ protocol_version: 2, type: "timeline_event", session_id: event.session_id, leaf_id: event.leaf_id, event }, {
    runtime: api.runtimeRef.current,
    fragmentAssemblerRef: api.fragmentAssemblerRef,
    applyTimelineChange: api.applyTimelineChange,
    receiveRealtimeOutput: api.receiveRealtimeOutput,
    setError: report,
    setLastSyncedAt: api.setLastSyncedAt,
  }));
}

test("history requests follow the leaf advanced by live events", async () => {
  const screen = await render(<Harness />);
  const advanced = { ...scope, leafId: "leaf-after-live" };
  try {
    const frames = start(80);
    await expect.poll(() => frames.length).toBe(1);
    reply(frames, events(51, 80));
    await expect.poll(() => sequences().length).toBe(30);
    receiveLive(events(81, 81, advanced)[0]!);
    await expect.poll(() => sequences().length).toBe(31);
    api.loadEarlier();
    await expect.poll(() => frames.length).toBe(2);
    // Extension 按 Pi 当前 leaf 校验，旧 leaf 会被当作分支变化而 reset。
    expect(frames[1]).toMatchObject({ before: 51, limit: 50, leaf_id: advanced.leafId });
    reply(frames, events(1, 50, advanced), advanced);
    await expect.poll(() => sequences().length).toBe(81);
  } finally { await screen.unmount(); }
});

test("discarding records past the head runs before live events received after the handshake are saved", async () => {
  let resolveLatest!: (event: TimelineEvent | null) => void;
  vi.mocked(latestTimelineEvent).mockImplementation(() => new Promise((resolve) => { resolveLatest = resolve; }));
  const screen = await render(<Harness />);
  try {
    expect(start(0)).toEqual([]);
    receiveLive(events(1, 1)[0]!);
    await expect.poll(() => vi.mocked(mergeTimelineEvents).mock.calls.length).toBe(1);
    resolveLatest(events(5, 5)[0]!);
    await expect.poll(() => vi.mocked(discardTimelineEventsAfter).mock.calls.length).toBe(1);
    // 删除旧分支记录须排在握手后新事件的保存之前，否则会连新事件一起删掉。
    expect(vi.mocked(discardTimelineEventsAfter).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(mergeTimelineEvents).mock.invocationCallOrder[0]!);
  } finally { await screen.unmount(); }
});
