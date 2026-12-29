import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { CompletionRecord } from "@pi-air/protocol/control";
import type { ControlClient } from "../control/control-client";
import { MessageList } from "@/components/pwa/message-list";
import type { TimelineEvent } from "@/lib/pi-air/protocol-v2/schema";
import { renderPwa } from "@/test/browser/render";
import { workspaceSessionKey } from "./active-selection-keys";
import type { PwaDeviceRecord } from "./db";
import type { TimelineViewItem } from "./timeline-runtime";
import type { UnifiedSession } from "./unified-sessions";
import { useBackgroundCompletionNotices } from "./use-background-completion-notices";

const devices: readonly PwaDeviceRecord[] = [{ id: "pair-a", deviceId: "device-a", relayUrl: "ws://127.0.0.1", pairedAt: "2026-01-01T00:00:00Z" }];
const deviceId = devices[0]!.deviceId;
const sessionId = "native-a", endpointId = "slot-a", runtimeId = "runtime-a";
const key = workspaceSessionKey(deviceId, endpointId, sessionId);
const discoveryKey = workspaceSessionKey(deviceId, endpointId);
const noop = () => {};

function row(working: boolean, verified = true): UnifiedSession {
  return { key: verified ? key : discoveryKey, deviceId, endpointId, title: "Session A", working, completedUnseen: false,
    liveness: verified ? "online" : "unverified", canResume: false, liveReady: verified, hasLocalHistory: false,
    endpoint: { endpoint_id: endpointId, runtime_instance_id: runtimeId, metadata: { name: "Session A", working } },
    ...(verified ? { sessionId, slotId: endpointId, slot: { slot_id: endpointId, session_id: sessionId, runtime_instance_id: runtimeId, project_id: "project", state: working ? "running" : "ready" } } : {}),
  };
}

function reply(group: string, seq: number, text: string): Extract<TimelineEvent, { kind: "assistant" }> {
  return { session_id: sessionId, leaf_id: null, timestamp: seq, event_seq: seq, event_id: `reply-${seq}`, group_id: group,
    kind: "assistant", status: "complete", blocks: [{ type: "text", text }] };
}

type RunEnd = Extract<TimelineEvent, { kind: "run_end" }>;
function end(group: string, seq: number, status: RunEnd["status"] = "complete"): RunEnd {
  return { session_id: sessionId, leaf_id: null, timestamp: seq, event_seq: seq, event_id: `end-${seq}`, group_id: group, kind: "run_end", status };
}

function providerError(group: string, seq: number): TimelineEvent {
  return { session_id: sessionId, leaf_id: null, timestamp: seq, event_seq: seq, event_id: `error-${seq}`, group_id: group, kind: "provider_error" };
}

const earlier = [reply("old-turn", 1, Array.from({ length: 42 }, (_, index) => `Older text ${index}`).join("\n\n")), end("old-turn", 2)];
const newReply = reply("new-turn", 3, "The new completed reply is here.");
const newEnd = end("new-turn", 4);
const displayed = [...earlier, newReply, newEnd];
const itemsOf = (events: readonly TimelineEvent[]): TimelineViewItem[] => events.map(event => ({ kind: "event", event }));

type HarnessState = { ownerId: string; sessions: readonly UnifiedSession[]; viewingKey: string | null; events: readonly TimelineEvent[];
  standalone?: "fault" | "empty" | "incorrect"; clicked?: boolean; mountList?: boolean };
const selection = { deviceId, slotId: endpointId, sessionId };
const deviceReads = new Map();
const asRecord = (end: RunEnd, revision: number): Extract<CompletionRecord, { kind: "run" }> => ({ kind: "run", status: end.status, empty: false,
  slot_id: endpointId, session_id: sessionId, project_id: "project", result_id: end.event_id, group_id: end.group_id,
  completed_at: end.timestamp, revision, unread: true });

async function mount(initial: Partial<HarnessState> = {}) {
  let result!: ReturnType<typeof useBackgroundCompletionNotices>;
  let update!: (changes: Partial<HarnessState>) => void;
  let revision = 0;
  let record: CompletionRecord | null = null;
  let changed: ((revision: number) => void) | undefined;
  const getPage = () => ({ revision, items: record ? [record] : [] });
  const readCompletion = vi.fn<ControlClient["readCompletion"]>(async target => {
    if (record?.slot_id === target.slot_id && record.session_id === target.session_id && record.result_id === target.result_id
      && record.revision === target.revision && record.unread) record = { ...record, unread: false, revision: ++revision };
    return getPage();
  });
  const pageActivity = vi.fn<ControlClient["pageActivity"]>(async () => ({ pairing_id: "paired", revision }));
  const client = { readCompletion, listCompletions: async () => getPage(), pageActivity,
    onCompletionsChanged(listener: typeof changed) { changed = listener; return () => { changed = undefined; }; } } as unknown as ControlClient;
  const getControlClient = () => client;
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const defaults: HarnessState = { ownerId: "owner-a", sessions: [row(true)], viewingKey: null, events: earlier, clicked: true, mountList: true };
  function Harness() {
    const [state, setState] = useState({ ...defaults, ...initial });
    const listRef = useRef<HTMLDivElement>(null);
    const bottomRef = useRef<HTMLDivElement>(null);
    const items = useMemo(() => itemsOf(state.events), [state.events]);
    const { ownerId, sessions, viewingKey } = state;
    const notices = useBackgroundCompletionNotices({ ownerId, sessions, viewingKey, devices, items, listRef,
      deviceReads, getControlClient, selected: viewingKey || state.standalone ? selection : null });
    const { noteNotificationClick } = notices;
    useLayoutEffect(() => { if (state.clicked) noteNotificationClick(Date.now()); }, [state.clicked, noteNotificationClick]);
    useLayoutEffect(() => {
      result = notices;
      update = changes => setState(previous => ({ ...previous, ...changes }));
    }, [notices]);
    return <main className="pwa-main" style={{ width: 560, height: 280, display: "flex", flexDirection: "column" }}>
      {state.mountList && <MessageList items={items} isLive={false} hasEarlier={false} listRef={listRef} bottomSentinelRef={bottomRef} onScroll={noop} />}
      {state.standalone && notices.completion && <aside ref={notices.markerRef} data-completion-id={notices.completion.result_id}
        data-completion-revision={state.standalone === "incorrect" ? "0" : notices.completion.revision}>Completion marker</aside>}
    </main>;
  }
  await renderPwa(<Harness />);
  const list = document.querySelector<HTMLDivElement>(".pwa-message-list")!;
  return { list, result: () => result, readCompletion, pageActivity, update: (changes: Partial<HarnessState>) => flushSync(() => update(changes)),
    focused: (value: boolean) => { focus.mockReturnValue(value); window.dispatchEvent(new Event(value ? "focus" : "blur")); },
    publish: (next: RunEnd | CompletionRecord) => { revision++; record = next.kind === "run_end" ? asRecord(next, revision) : { ...next, revision }; changed?.(revision); },
    showLatest: () => list.scrollTo({ top: list.scrollHeight, behavior: "instant" }) };
}

async function painted() {
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

function setHidden(initial: boolean) {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(initial);
  return (value: boolean) => { hidden.mockReturnValue(value); document.dispatchEvent(new Event("visibilitychange")); };
}

async function expectUnread(app: Awaited<ReturnType<typeof mount>>) {
  await expect.poll(() => app.result().completedSessionKeys).toEqual(new Set([key]));
  await painted();
  expect(app.readCompletion).not.toHaveBeenCalled();
}

afterEach(() => { vi.restoreAllMocks(); });

test("the selected session retains its reminder while reading an earlier turn, then clears on actual scroll into the new reply", async () => {
  const app = await mount({ viewingKey: key });
  const noteReply = app.result().noteReply;
  noteReply(key, newReply);
  // 发现页、时间线以及正式结束回调都不是蓝点来源。
  app.update({ sessions: [row(false)], events: [...earlier, newReply] });
  noteReply(key, newEnd);
  await painted();
  expect(app.result().completedSessionKeys.size).toBe(0);
  app.publish(newEnd);
  app.update({ events: displayed });
  await painted();
  const replyRow = app.list.querySelector<HTMLElement>(".pwa-message.assistant[data-viewport-turn='new-turn']")!;
  expect(replyRow.getBoundingClientRect().top).toBeGreaterThan(app.list.getBoundingClientRect().bottom);
  await expectUnread(app);
  expect(app.result().completedDeviceIds).toEqual(new Set([deviceId]));
  expect(app.result().noteReply).toBe(noteReply);
  app.showLatest();
  await expect.poll(() => app.result().completedSessionKeys.size).toBe(0);
  expect(app.result().completedDeviceIds.size).toBe(0);
});

test("an onscreen completed reply stays unread in a hidden document and while settings is shown", async () => {
  const hidden = setHidden(true);
  const app = await mount({ viewingKey: key });
  app.publish(newEnd);
  app.update({ sessions: [row(false)], events: displayed });
  app.showLatest();
  await expectUnread(app);
  app.update({ viewingKey: null });
  hidden(false);
  await painted();
  expect(app.result().completedSessionKeys).toEqual(new Set([key]));
  hidden(true);
  app.update({ viewingKey: key });
  await painted();
  expect(app.result().completedSessionKeys).toEqual(new Set([key]));
  hidden(false);
  await expect.poll(() => app.result().completedSessionKeys.size).toBe(0);
});

test("authoritative completion uses the exact native key and clears without a live reply callback", async () => {
  const app = await mount({ sessions: [row(true, false)], events: [] });
  app.update({ sessions: [row(false, false)] });
  app.publish(newEnd);
  await expectUnread(app);
  expect(app.result().completedSessionKeys.has(discoveryKey)).toBe(false);
  app.update({ sessions: [row(false)], viewingKey: key, events: displayed });
  await expectUnread(app);
  app.showLatest();
  await expect.poll(() => app.result().completedSessionKeys.size).toBe(0);
  expect(app.result().completedDeviceIds.size).toBe(0);
});

test("an earlier reply in the same turn and a final reply hidden by preparation cannot clear the reminder", async () => {
  const app = await mount();
  const filler = reply("new-turn", 4, Array.from({ length: 28 }, () => "Still in this same turn.").join("\n\n"));
  const finalReply = reply("new-turn", 5, "Only the actual final reply clears the badge");
  const finalEnd = end("new-turn", 6);
  app.publish(finalEnd);
  app.update({ sessions: [row(false)], viewingKey: key, events: [...earlier, newReply, filler, finalReply, finalEnd] });
  const [first, , last] = app.list.querySelectorAll<HTMLElement>(".pwa-message.assistant[data-viewport-turn='new-turn']");
  const listBounds = app.list.getBoundingClientRect();
  app.list.scrollTo({ top: first!.getBoundingClientRect().top - listBounds.top, behavior: "instant" });
  await painted();
  expect(first!.getBoundingClientRect().top).toBeLessThan(listBounds.bottom);
  expect(last!.getBoundingClientRect().top).toBeGreaterThan(listBounds.bottom);
  await expectUnread(app);
  app.list.setAttribute("data-preparing", "true");
  app.showLatest();
  await painted();
  expect(app.result().completedSessionKeys).toEqual(new Set([key]));
  app.list.removeAttribute("data-preparing");
  await expect.poll(() => app.result().completedSessionKeys.size).toBe(0);
});

test("a pure model failure stays unread in the background and clears when foregrounded without scrolling", async () => {
  const hidden = setHidden(true);
  const error = providerError("new-turn", 1);
  const failure = end("new-turn", 2, "error");
  const app = await mount({ viewingKey: key, events: [error] });
  app.result().noteReply(key, error);
  await painted();
  expect(app.result().completedSessionKeys.size).toBe(0);
  app.publish(failure);
  app.update({ sessions: [row(false)], events: [error, failure] });
  await expectUnread(app);
  hidden(false);
  await expect.poll(() => app.result().completedSessionKeys.size).toBe(0);
  expect(app.list.scrollTop).toBe(0);
});

test.each(["error", "complete"] as const)("earlier body and attempts do not clear a retry ending with %s", async status => {
  const app = await mount({ events: [] });
  const attempt1 = providerError("retry", 2);
  const attempt2 = providerError("retry", 3);
  const filler = reply("retry", 4, Array.from({ length: 30 }, (_, i) => `Between attempts ${i}`).join("\n\n"));
  const final = status === "error" ? providerError("retry", 5) : reply("retry", 5, "Recovered reply");
  const finalEnd = end("retry", 6, status);
  app.result().noteReply(key, attempt1);
  app.result().noteReply(key, attempt2);
  const earlierAttempts = [reply("retry", 1, "Previous body"), attempt1, attempt2, filler];
  app.update({ viewingKey: key, events: earlierAttempts });
  await painted();
  expect(app.result().completedSessionKeys.size).toBe(0);
  app.publish(finalEnd);
  app.update({ sessions: [row(false)], events: [...earlierAttempts, final, finalEnd] });
  await painted();
  const listBounds = app.list.getBoundingClientRect();
  for (const attempt of [attempt1, attempt2]) {
    const row = app.list.querySelector(`[data-viewport-row="${attempt.event_id}"]`)!;
    expect(row.getBoundingClientRect().top).toBeLessThan(listBounds.bottom);
  }
  await expectUnread(app);
  app.showLatest();
  await expect.poll(() => app.result().completedSessionKeys.size).toBe(0);
});

test("a successful retry with only a tool process clears on the end marker, not the body before the failure", async () => {
  const body = reply("retry", 1, Array.from({ length: 35 }, (_, i) => `Earlier body ${i}`).join("\n\n"));
  const error = providerError("retry", 2);
  const tool: TimelineEvent = {
    kind: "tool", session_id: sessionId, leaf_id: null, timestamp: 3, event_seq: 3, event_id: "tool-3", group_id: "retry",
    tool_call_id: "call-3", tool: "read", args: {}, result: "Read complete", truncated: false, status: "complete",
  };
  const completed = end("retry", 4);
  const app = await mount({ viewingKey: key, events: [body, error, tool] });
  app.publish(completed);
  app.update({ sessions: [row(false)], events: [body, error, tool, completed] });
  await expectUnread(app);
  app.showLatest();
  await expect.poll(() => app.result().completedSessionKeys.size).toBe(0);
});

test("a normal interrupted reply still clears on the visible body", async () => {
  const hidden = setHidden(true);
  const body = { ...reply("new-turn", 1, "Partial output"), status: "interrupted" } as const;
  const interrupted = end("new-turn", 2, "interrupted");
  const app = await mount({ viewingKey: key, events: [body] });
  app.publish(interrupted);
  app.update({ sessions: [row(false)], events: [body, interrupted] });
  await expectUnread(app);
  hidden(false);
  await expect.poll(() => app.result().completedSessionKeys.size).toBe(0);
});

test("a Host final failure waits for its missing attempt instead of acknowledging the visible older error", async () => {
  const attempt = providerError("retry", 1);
  const final = providerError("retry", 2);
  const failed = end("retry", 3, "error");
  const app = await mount({ events: [attempt], sessions: [row(true, false)] });
  app.update({ sessions: [row(false, false)] });
  app.publish(failed);
  app.update({ sessions: [row(false)], viewingKey: key, events: [attempt, failed] });
  await expectUnread(app);
  app.update({ events: [attempt, final, failed] });
  await expect.poll(() => app.result().completedSessionKeys.size).toBe(0);
  expect(app.list.scrollTop).toBe(0);
});

test("an authoritative replacement waits for its own body, not the already visible prior failure", async () => {
  const previous = end("previous", 2, "error");
  const app = await mount({ sessions: [row(false)], events: [providerError("previous", 1), previous] });
  app.publish(previous);
  await expectUnread(app);
  const later = end("later", 5, "error");
  app.publish(later);
  await expect.poll(() => app.result().completedSessionKeys).toEqual(new Set([key]));
  app.update({ viewingKey: key });
  await expect.poll(() => app.result().completion?.result_id).toBe(later.event_id);
  await expectUnread(app);
  const body = reply("later", 3, Array.from({ length: 30 }, (_, i) => `Before failure ${i}`).join("\n\n"));
  app.update({ events: [providerError("previous", 1), previous, body, providerError("later", 4), later] });
  await expectUnread(app);
  app.showLatest();
  await expect.poll(() => app.result().completedSessionKeys.size).toBe(0);
});

test("cancelling a retry without body clears only on seeing the interrupted completion marker", async () => {
  const error = providerError("retry", 3);
  const interrupted = end("retry", 4, "interrupted");
  const app = await mount({ events: [...earlier, error, interrupted] });
  const errorRow = app.list.querySelector(`[data-viewport-row="${error.event_id}"]`)!;
  const marker = app.list.querySelector("[data-viewport-completion=retry]")!;
  const bottom = app.list.getBoundingClientRect().bottom;
  app.list.scrollTo({ top: errorRow.getBoundingClientRect().top - bottom + 16, behavior: "instant" });
  expect(errorRow.getBoundingClientRect().top).toBeLessThan(bottom);
  expect(marker.getBoundingClientRect().top).toBeGreaterThan(bottom);
  app.publish(interrupted);
  app.update({ sessions: [row(false)], viewingKey: key });
  await expectUnread(app);
  app.showLatest();
  await expect.poll(() => app.result().completedSessionKeys.size).toBe(0);
});

test("the model error remains unread behind its reader and clears after the Portal exits without scrolling", async () => {
  const error = providerError("new-turn", 1);
  const failure = end("new-turn", 2, "error");
  const app = await mount({ viewingKey: key, events: [error] });
  const trigger = app.list.querySelector<HTMLButtonElement>(".provider_error button")!;
  trigger.focus();
  trigger.click();
  const reader = page.getByRole("dialog", { name: "Model service error", exact: true });
  await expect.element(reader).toBeVisible();
  await expect.element(reader).not.toHaveAttribute("data-pwa-moving");
  const scroll = vi.fn();
  app.list.addEventListener("scroll", scroll);
  app.publish(failure);
  app.update({ sessions: [row(false)], events: [error, failure] });
  await expectUnread(app);
  document.querySelector<HTMLButtonElement>(".pwa-summary-reader .pwa-tool-reader-close")!.click();
  await expect.element(reader).not.toBeInTheDocument();
  await expect.poll(() => app.result().completedSessionKeys.size).toBe(0);
  expect(scroll).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(trigger);
});

test.each(["fault", "empty"] as const)("a standalone %s marker needs its exact revision and actual visibility even without MessageList", async kind => {
  const app = await mount({ mountList: false, events: [], standalone: "incorrect" });
  const base = asRecord(end("no-output", 1), 1);
  const completion: CompletionRecord = kind === "empty" ? { ...base, empty: true } : {
    kind: "fault", reason: "blocked", project_id: base.project_id, slot_id: base.slot_id, session_id: base.session_id,
    completed_at: base.completed_at, result_id: "failed-to-start", unread: true, revision: 1,
  };
  app.publish(completion);
  await expectUnread(app);
  expect(document.querySelector(".pwa-message-list")).toBeNull();
  const marker = document.querySelector<HTMLElement>("aside[data-completion-id]")!;
  const rect = marker.getBoundingClientRect();
  const x = (rect.left + rect.right) / 2, y = (rect.top + rect.bottom) / 2;
  expect(marker.contains(document.elementFromPoint(x, y))).toBe(true);
  const overlay = document.createElement("div");
  overlay.style.cssText = "position: fixed; inset: 0; background: black; z-index: 999;";
  // 在 DOM 中放一个真实遮挡；不能用伪造的命中结果测试遮挡。
  document.body.append(overlay);
  try {
    app.update({ standalone: kind });
    expect(document.elementFromPoint(x, y)).toBe(overlay);
    await expectUnread(app);
    // 模拟没有 checkVisibility 的设备，仍由浏览器计算透明祖先和命中点。
    Object.defineProperty(marker, "checkVisibility", { value: undefined });
    marker.parentElement!.style.opacity = "0";
  } finally {
    overlay.remove();
  }
  expect(marker.contains(document.elementFromPoint(x, y))).toBe(true);
  await expectUnread(app);
  marker.parentElement!.style.removeProperty("opacity");
  await expect.poll(() => app.result().completion?.unread).toBe(false);
  expect(app.readCompletion).toHaveBeenCalledExactlyOnceWith({ slot_id: endpointId, session_id: sessionId,
    result_id: completion.result_id, revision: 1 });
  expect(marker.dataset.completionRevision).toBe("2");
  expect(marker.isConnected).toBe(true);
});

test("a nonempty result with no body cannot be acknowledged by a placeholder carrying its exact identity", async () => {
  const app = await mount({ mountList: false, events: [], standalone: "empty" });
  app.publish(newEnd);
  await expectUnread(app);
  expect(document.querySelector("aside[data-completion-id]")?.getAttribute("data-completion-id")).toBe(newEnd.event_id);
  app.update({ standalone: undefined, viewingKey: key, mountList: true, events: [newReply, newEnd] });
  await expect.poll(() => app.result().completion?.unread).toBe(false);
});

test("an inactive visible page ignores programmatic scrolling and an expired click, then reads on real input", async () => {
  const app = await mount({ viewingKey: key, events: displayed, clicked: false });
  app.publish(newEnd);
  app.showLatest();
  app.result().noteNotificationClick(Date.now() - 300_000);
  await expectUnread(app);
  expect(app.pageActivity.mock.calls.some(([request]) => request.active)).toBe(false);
  await userEvent.keyboard("a");
  await expect.poll(() => app.result().completion?.unread).toBe(false);
  expect(app.pageActivity.mock.calls.some(([request]) => request.active)).toBe(true);
});

test("a genuine notification click while unfocused does not clear the visible result until focus returns", async () => {
  const app = await mount({ viewingKey: key, events: [newReply, newEnd], clicked: false });
  app.focused(false);
  app.publish(newEnd);
  app.result().noteNotificationClick(Date.now() - 300);
  await expectUnread(app);
  expect(app.pageActivity.mock.calls.some(([request]) => request.active)).toBe(false);
  app.focused(true);
  await expect.poll(() => app.result().completion?.unread).toBe(false);
  expect(app.pageActivity.mock.calls.some(([request]) => request.active && request.idle_ms >= 300)).toBe(true);
});
