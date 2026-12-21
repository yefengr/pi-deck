import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, test, vi } from "vitest";
import { MessageList } from "@/components/pwa/message-list";
import type { TimelineEvent } from "@/lib/pi-deck/protocol-v2/schema";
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

function reply(group: string, seq: number, text: string): TimelineEvent {
  return { session_id: sessionId, leaf_id: null, timestamp: seq, event_seq: seq, event_id: `reply-${seq}`, group_id: group,
    kind: "assistant", status: "complete", blocks: [{ type: "text", text }] };
}

function end(group: string, seq: number): TimelineEvent {
  return { session_id: sessionId, leaf_id: null, timestamp: seq, event_seq: seq, event_id: `end-${seq}`, group_id: group, kind: "run_end", status: "complete" };
}

const earlier = [reply("old-turn", 1, Array.from({ length: 42 }, (_, index) => `Older text ${index}`).join("\n\n")), end("old-turn", 2)];
const newReply = reply("new-turn", 3, "The new completed reply is here.");
const newEnd = end("new-turn", 4);
const displayed = [...earlier, newReply, newEnd];
const itemsOf = (events: readonly TimelineEvent[]): TimelineViewItem[] => events.map(event => ({ kind: "event", event }));

type HarnessState = { ownerId: string; sessions: readonly UnifiedSession[]; viewingKey: string | null; events: readonly TimelineEvent[] };

async function mount(initial: Partial<HarnessState> = {}) {
  let result!: ReturnType<typeof useBackgroundCompletionNotices>;
  let update!: (changes: Partial<HarnessState>) => void;
  const defaults: HarnessState = { ownerId: "owner-a", sessions: [row(true)], viewingKey: null, events: earlier };
  function Harness() {
    const [state, setState] = useState({ ...defaults, ...initial });
    const listRef = useRef<HTMLDivElement>(null);
    const bottomRef = useRef<HTMLDivElement>(null);
    const items = useMemo(() => itemsOf(state.events), [state.events]);
    const { ownerId, sessions, viewingKey } = state;
    const notices = useBackgroundCompletionNotices({ ownerId, sessions, viewingKey, devices, items, listRef });
    useLayoutEffect(() => {
      result = notices;
      update = changes => setState(previous => ({ ...previous, ...changes }));
    }, [notices]);
    return <main className="pwa-main" style={{ width: 560, height: 280, display: "flex", flexDirection: "column" }}>
      <MessageList items={items} isLive={false} hasEarlier={false} listRef={listRef} bottomSentinelRef={bottomRef} onScroll={noop} />
    </main>;
  }
  await renderPwa(<Harness />);
  const list = document.querySelector<HTMLDivElement>(".pwa-message-list")!;
  return { list, result: () => result, update: (changes: Partial<HarnessState>) => flushSync(() => update(changes)),
    showLatest: () => list.scrollTo({ top: list.scrollHeight, behavior: "instant" }) };
}

async function painted() {
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

function setHidden(initial: boolean) {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(initial);
  return (value: boolean) => { hidden.mockReturnValue(value); document.dispatchEvent(new Event("visibilitychange")); };
}

afterEach(() => { vi.restoreAllMocks(); });

test("the selected session retains its reminder while reading an earlier turn, then clears on actual scroll into the new reply", async () => {
  const app = await mount({ viewingKey: key });
  const noteReply = app.result().noteReply;
  noteReply(key, newReply);
  // Host discovery can become idle before the formal end marker makes it through the timeline channel.
  app.update({ sessions: [row(false)], events: [...earlier, newReply] });
  await painted();
  expect(app.result().completedSessionKeys).toEqual(new Set([key]));
  noteReply(key, newEnd);
  app.update({ events: displayed });
  await painted();
  const replyRow = app.list.querySelector<HTMLElement>(".pwa-message.assistant[data-viewport-turn='new-turn']")!;
  expect(replyRow.getBoundingClientRect().top).toBeGreaterThan(app.list.getBoundingClientRect().bottom);
  expect(app.result().completedSessionKeys).toEqual(new Set([key]));
  expect(app.result().completedDeviceIds).toEqual(new Set([deviceId]));
  expect(app.result().noteReply).toBe(noteReply);
  app.showLatest();
  await expect.poll(() => app.result().completedSessionKeys.size).toBe(0);
  expect(app.result().completedDeviceIds.size).toBe(0);
});

test("an onscreen completed reply stays unread in a hidden document and while settings is shown", async () => {
  const hidden = setHidden(true);
  const app = await mount({ viewingKey: key });
  app.result().noteReply(key, newEnd);
  app.update({ sessions: [row(false)], events: displayed });
  app.showLatest();
  await painted();
  expect(app.result().completedSessionKeys).toEqual(new Set([key]));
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

test("discovery-only completion transfers to the verified native history and clears without a live reply callback", async () => {
  const app = await mount({ sessions: [row(true, false)], events: [] });
  app.update({ sessions: [row(false, false)] });
  expect(app.result().completedSessionKeys).toEqual(new Set([discoveryKey]));
  app.update({ sessions: [row(false)], viewingKey: key, events: displayed });
  await painted();
  expect(app.result().completedSessionKeys).toEqual(new Set([key]));
  app.showLatest();
  await expect.poll(() => app.result().completedSessionKeys.size).toBe(0);
  expect(app.result().completedDeviceIds.size).toBe(0);
});

test("an earlier reply in the same turn and a final reply hidden by preparation cannot clear the reminder", async () => {
  const app = await mount();
  const filler = reply("new-turn", 4, Array.from({ length: 28 }, () => "Still in this same turn.").join("\n\n"));
  const finalReply = reply("new-turn", 5, "Only the actual final reply clears the badge");
  const finalEnd = end("new-turn", 6);
  app.result().noteReply(key, finalEnd);
  app.update({ sessions: [row(false)], viewingKey: key, events: [...earlier, newReply, filler, finalReply, finalEnd] });
  const [first, , last] = app.list.querySelectorAll<HTMLElement>(".pwa-message.assistant[data-viewport-turn='new-turn']");
  const listBounds = app.list.getBoundingClientRect();
  app.list.scrollTo({ top: first!.getBoundingClientRect().top - listBounds.top, behavior: "instant" });
  await painted();
  expect(first!.getBoundingClientRect().top).toBeLessThan(listBounds.bottom);
  expect(last!.getBoundingClientRect().top).toBeGreaterThan(listBounds.bottom);
  expect(app.result().completedSessionKeys).toEqual(new Set([key]));
  app.list.setAttribute("data-preparing", "true");
  app.showLatest();
  await painted();
  expect(app.result().completedSessionKeys).toEqual(new Set([key]));
  app.list.removeAttribute("data-preparing");
  await expect.poll(() => app.result().completedSessionKeys.size).toBe(0);
});
