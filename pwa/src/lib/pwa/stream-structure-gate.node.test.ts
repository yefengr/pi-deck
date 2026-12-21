import { expect, test } from "vitest";
import { StreamDisplayBuffer } from "./stream-display-buffer";
import { STRUCTURE_BULK_LIMIT, STRUCTURE_GAP_MS, STRUCTURE_MAX_LAG_MS } from "./stream-structure-gate";
import type { TimelineEvent, TimelinePartial } from "../pi-deck/protocol-v2/schema";
import type { TimelinePartialView, TimelinePending, TimelineViewItem } from "./timeline-runtime";
import { projectTimeline } from "./timeline-presentation";

const scope = { session_id: "s", leaf_id: "l" } as const;

function user(group: string): TimelineViewItem {
  const event: TimelineEvent = { ...scope, event_id: `user-${group}`, timestamp: 1, group_id: group, kind: "user", message_id: `user-${group}`, blocks: [{ type: "text", text: "hi" }], origin: "extension", delivery: "normal", status: "committed" };
  return { kind: "event", event };
}

function text(id: string, group: string, delta: string): TimelineViewItem {
  const partial: TimelinePartial = { protocol_version: 2, type: "timeline_partial", ...scope, group_id: group, partial_id: `${id}:assistant:0`, kind: "assistant", status: "delta", delta };
  return { kind: "partial", partial, createdAt: 1 };
}

function tool(id: string, group: string, status: "preparing" | "running" = "running"): TimelineViewItem {
  const partial: TimelinePartial = { protocol_version: 2, type: "timeline_partial", ...scope, group_id: group, partial_id: `tool:${id}`, kind: "tool", tool_call_id: id, tool: "bash", args: { command: id }, status };
  return { kind: "partial", partial, createdAt: 1 };
}

function toolDone(id: string, group: string): TimelineViewItem {
  const event: TimelineEvent = { ...scope, event_id: `event-${id}`, timestamp: 2, group_id: group, kind: "tool", tool_call_id: id, tool: "bash", args: { command: id }, truncated: false, status: "complete", result: "ok" };
  return { kind: "event", event };
}

function summaryToolFields(callEntryId: string, toolCallId: string) {
  return {
    ...scope, group_id: "g", kind: "tool", tool: "bash", tool_call_id: toolCallId, representation: "summary",
    tool_ref: { call_entry_id: callEntryId, tool_call_id: toolCallId }, summary: { action: "execute", command: `echo ${callEntryId}` },
  } as const;
}

function summaryTool(callEntryId: string, toolCallId: string, status: "preparing" | "running" = "running") {
  const partial = { ...summaryToolFields(callEntryId, toolCallId), protocol_version: 2, type: "timeline_partial", partial_id: `tool:${callEntryId}`, status } as const;
  return { kind: "partial", partial, createdAt: 1 } as const;
}

function summaryDone(callEntryId: string, toolCallId: string) {
  const event = { ...summaryToolFields(callEntryId, toolCallId), event_id: `event-${callEntryId}`, timestamp: 2, status: "complete" } as const;
  return { kind: "event", event } as const;
}

function runEnd(group: string): TimelineViewItem {
  const event: TimelineEvent = { ...scope, event_id: `end-${group}`, timestamp: 3, group_id: group, kind: "run_end", status: "complete" };
  return { kind: "event", event };
}

function ids(items: readonly TimelineViewItem[]): string[] {
  return items.map(item => item.kind === "event" ? item.event.event_id : item.kind === "partial" ? item.partial.partial_id : item.id);
}

/** 先显示用户消息，使该轮成为正在观看的一轮。 */
function watching(group = "g"): StreamDisplayBuffer {
  const buffer = new StreamDisplayBuffer();
  buffer.ingest([user(group)]);
  return buffer;
}

test("initial content and catch-up of an unwatched turn appear at once", () => {
  const buffer = new StreamDisplayBuffer();
  const first = buffer.ingest([user("g"), tool("a", "g"), tool("b", "g")]);
  expect(ids(first.items)).toEqual(["user-g", "tool:a", "tool:b"]);
  // 另一轮的全部内容随同一次到达：用户消息属于新轮，不排队。
  const next = buffer.ingest([user("g"), tool("a", "g"), tool("b", "g"), user("h"), tool("c", "h")]);
  expect(ids(next.items)).toContain("tool:c");
});

test("new rows of the watched turn appear one by one with the structure gap", () => {
  const buffer = watching();
  const items = [user("g"), tool("a", "g"), tool("b", "g")];
  expect(ids(buffer.ingest(items).items)).toEqual(["user-g", "tool:a"]);
  expect(buffer.hasPending()).toBe(true);
  expect(ids(buffer.advance(STRUCTURE_GAP_MS / 2).items)).toEqual(["user-g", "tool:a"]);
  expect(ids(buffer.advance(STRUCTURE_GAP_MS / 2).items)).toEqual(["user-g", "tool:a", "tool:b"]);
});

test("a following row waits until the text before it has been revealed", () => {
  const buffer = watching();
  const long = "a reply long enough to need several frames before it is fully shown";
  buffer.ingest([user("g"), text("m1", "g", long)]);
  const withTool = buffer.ingest([user("g"), text("m1", "g", long), tool("a", "g")]);
  expect(ids(withTool.items)).not.toContain("tool:a");
  let items = withTool.items;
  for (let frame = 0; frame < 120 && !ids(items).includes("tool:a"); frame += 1) items = buffer.advance(16).items;
  const shown = items.find(item => item.kind === "partial" && item.partial.kind === "assistant");
  expect(shown?.kind === "partial" && "delta" in shown.partial ? shown.partial.delta : undefined).toBe(long);
  expect(ids(items)).toContain("tool:a");
});

test("a gated text lane does not consume its text before it is shown", () => {
  const buffer = watching();
  const body = "queued text that must start from the first graphemes once shown";
  expect(ids(buffer.ingest([user("g"), tool("a", "g"), text("m1", "g", body)]).items)).toEqual(["user-g", "tool:a"]);
  // 门控期间推进的时间不能提前放出排队正文；在结构间隔到点后从起步字素继续。
  expect(reply(buffer.advance(STRUCTURE_GAP_MS - 1).items)).toBeUndefined();
  expect(reply(buffer.advance(1).items)?.partial).toMatchObject({ delta: "qu" });
  const next = reply(buffer.advance(16).items)?.partial;
  expect(next).toMatchObject({ delta: expect.stringMatching(/^que/) });
  expect(next).not.toMatchObject({ delta: body });
});

test("run_end follows a quick tool result at the next structure gap", () => {
  const buffer = watching();
  const message = user("g");
  const done = toolDone("a", "g");
  const end = runEnd("g");
  expect(buffer.ingest([message, tool("a", "g")]).items.at(-1)).toMatchObject({ kind: "partial", partial: { status: "running" } });
  expect(buffer.ingest([message, done, end])).toMatchObject({ items: [message, done], hasPending: true });
  expect(buffer.advance(STRUCTURE_GAP_MS - 1).items).toEqual([message, done]);
  expect(buffer.advance(1)).toMatchObject({ items: [message, done, end], hasPending: true });
  // 完成时间放出后，仍留一个结构间隔给轮次交接。
  expect(buffer.advance(STRUCTURE_GAP_MS - 1).hasPending).toBe(true);
  expect(buffer.advance(1)).toMatchObject({ items: [message, done, end], hasPending: false });
});

test("a tool first seen as complete is not shown as running", () => {
  const buffer = watching();
  const change = buffer.ingest([user("g"), toolDone("a", "g")]);
  expect(ids(change.items)).toEqual(["user-g", "event-a"]);
});

test.each(["preparing", "running"] as const)("a visible %s tool hands over without waiting for a tick", status => {
  const buffer = watching();
  const message = user("g");
  const partial = tool("a", "g", status);
  const done = toolDone("a", "g");
  expect(buffer.ingest([message, partial]).items).toMatchObject([message, partial]);
  expect(buffer.ingest([message, done])).toMatchObject({ items: [message, done], shouldRender: true, urgent: true, hasPending: false });
});

test("tools sharing a call ID hand over independently for each call entry", () => {
  const buffer = watching();
  const message = user("g");
  const first = summaryTool("first", "reused-call");
  const second = summaryTool("second", "reused-call");
  const firstDone = summaryDone("first", "reused-call");
  const secondDone = summaryDone("second", "reused-call");
  buffer.ingest([message, first, second]);
  expect(buffer.advance(STRUCTURE_GAP_MS).items).toEqual([message, first, second]);
  expect(buffer.ingest([message, firstDone, second]).items).toEqual([message, firstDone, second]);
  expect(buffer.ingest([message, firstDone, secondDone])).toMatchObject({ items: [message, firstDone, secondDone], hasPending: false });
});

test.each([{ session_id: "other-session" }, { group_id: "other-turn" }])(
  "a tool result does not borrow a running view from %j",
  location => {
    const buffer = watching();
    const message = user("g");
    const running = summaryTool("entry", "call");
    const stale = { ...running, partial: { ...running.partial, ...location } };
    const done = summaryDone("entry", "call");
    buffer.reset([message, stale]);
    expect(buffer.ingest([message, done, stale])).toMatchObject({ items: [message, done, stale], hasPending: false });
  },
);

test("staggered results stay settled across frames despite two lingering partials for other call entries", () => {
  const buffer = watching();
  const message = user("g");
  const staleFirst = summaryTool("stale-first", "call-a");
  const staleSecond = summaryTool("stale-second", "call-b");
  const firstDone = summaryDone("first", "call-a");
  const secondDone = summaryDone("second", "call-b");
  buffer.ingest([message, staleFirst]);
  buffer.advance(STRUCTURE_GAP_MS);
  buffer.ingest([message, staleFirst, staleSecond]);
  buffer.advance(STRUCTURE_GAP_MS);
  const afterFirst = buffer.ingest([message, firstDone, staleFirst, staleSecond]);
  buffer.advance(STRUCTURE_GAP_MS / 3);
  const settled = [message, firstDone, secondDone, staleFirst, staleSecond];
  const afterSecond = buffer.ingest(settled);

  expect(afterFirst.items).toEqual([message, firstDone, staleFirst, staleSecond]);
  expect(afterSecond).toMatchObject({ items: settled, hasPending: false });
  expect(buffer.advance(STRUCTURE_GAP_MS)).toMatchObject({ items: settled, shouldRender: false, hasPending: false });
});

test("a tool summary keeps its row identity across preparing, argument changes and leaf advances", () => {
  const buffer = watching();
  const message = user("g");
  const preparing = summaryTool("entry", "call", "preparing");
  const running = {
    ...preparing, partial: { ...preparing.partial, status: "running", leaf_id: "next-leaf", summary: { action: "execute", command: "echo updated" } },
  } as const;
  const result = summaryDone("entry", "call");
  const done = { ...result, event: { ...result.event, leaf_id: "result-leaf" } };
  const first = projectTimeline(buffer.ingest([message, preparing]).items);
  const update = buffer.ingest([message, running]);
  expect(update.items).toEqual([message, running]);
  const active = projectTimeline(update.items, first);
  const settled = buffer.ingest([message, done]);
  expect(settled).toMatchObject({ items: [message, done], shouldRender: true, hasPending: false });
  const finished = projectTimeline(settled.items, active);
  const toolKey = first.entries.find(entry => entry.kind === "tool")!.key;
  expect(active.entries.find(entry => entry.kind === "tool")).toMatchObject({ key: toolKey, value: { status: "running" } });
  expect(finished.entries.find(entry => entry.kind === "tool")).toMatchObject({ key: toolKey, value: { status: "complete" } });
});

test("a result for another call entry waits as a new row but does not hold run_end", () => {
  const buffer = watching();
  const message = user("g");
  const stale = summaryTool("stale", "call");
  const done = summaryDone("actual", "call");
  const end = runEnd("g");
  buffer.ingest([message, stale]);
  expect(buffer.ingest([message, stale, done, end]).items).toEqual([message, stale]);
  expect(buffer.advance(STRUCTURE_GAP_MS).items).toEqual([message, stale, done]);
  expect(buffer.advance(STRUCTURE_GAP_MS).items).toEqual([message, stale, done, end]);
});

test("a withdrawn partial is not kept for takeover by a result for another call entry", () => {
  const buffer = watching();
  const message = user("g");
  const running = summaryTool("first", "call");
  const mismatch = summaryDone("other", "call");
  const done = summaryDone("first", "call");
  buffer.ingest([message, running]);
  buffer.ingest([message, mismatch]);
  // 错配快照已撤回原 partial；之后到达的结果不能借这条残留的登记绕过结构间隔或重播运行态。
  expect(buffer.ingest([message, done]).items).toEqual([message]);
  expect(buffer.advance(STRUCTURE_GAP_MS).items).toEqual([message, done]);
});

test("a burst larger than the bulk limit is treated as catch-up", () => {
  const buffer = watching();
  const tools = Array.from({ length: STRUCTURE_BULK_LIMIT + 1 }, (_, index) => tool(`t${index}`, "g"));
  expect(buffer.ingest([user("g"), ...tools]).items).toHaveLength(tools.length + 1);
});

test("rows waiting longer than the lag limit catch up without the gap", () => {
  const buffer = watching();
  const long = "x".repeat(400);
  buffer.ingest([user("g"), text("m1", "g", long), tool("a", "g"), tool("b", "g")]);
  let items: TimelineViewItem[] = [];
  let elapsed = 0;
  while (!ids(items).includes("tool:b") && elapsed < STRUCTURE_MAX_LAG_MS * 3) {
    items = buffer.advance(16).items;
    elapsed += 16;
  }
  expect(ids(items)).toContain("tool:b");
  // 积压超过上限后，两行之间不再强制间隔。
  expect(elapsed).toBeLessThan(STRUCTURE_MAX_LAG_MS * 3);
});

test("an own message entering the timeline lets the previous reply finish its tail", () => {
  const buffer = watching();
  const long = "a previous reply that is still being revealed when the next message is sent";
  buffer.ingest([user("g"), text("m1", "g", long)]);
  const pending: TimelinePending = { kind: "pending", id: "pending:r", clientRequestId: "r", requestId: "a", text: "next", createdAt: 2, delivery: "pending" };
  const change = buffer.ingest([user("g"), text("m1", "g", long), pending]);
  // 新气泡立即显示；上一条回复不被一次补完，继续按节奏放出。
  expect(ids(change.items)).toContain("pending:r");
  const reply = change.items.find(item => item.kind === "partial");
  expect(reply?.kind === "partial" && "delta" in reply.partial ? reply.partial.delta?.length : 0).toBeLessThan(long.length);
});

test("a message expected to queue does not flush the running reply", () => {
  const buffer = watching();
  const long = "a reply that keeps streaming while another message waits in the queue";
  buffer.ingest([user("g"), text("m1", "g", long)]);
  const queued: TimelinePending = { kind: "pending", id: "pending:q", clientRequestId: "q", requestId: "a", text: "later", createdAt: 2, delivery: "pending", queueExpected: true };
  const reply = buffer.ingest([user("g"), text("m1", "g", long), queued]).items.find(item => item.kind === "partial");
  expect(reply?.kind === "partial" && "delta" in reply.partial ? reply.partial.delta?.length : 0).toBeLessThan(long.length);
});

function thinking(id: string, group: string, delta: string): TimelineViewItem {
  const partial: TimelinePartial = { protocol_version: 2, type: "timeline_partial", ...scope, group_id: group, partial_id: `${id}:thinking:0`, kind: "thinking", status: "delta", delta };
  return { kind: "partial", partial, createdAt: 1 };
}

function reply(items: readonly TimelineViewItem[]): TimelinePartialView | undefined {
  return items.find((item): item is TimelinePartialView => item.kind === "partial" && item.partial.kind === "assistant");
}

test("text starts with intact graphemes as soon as the preceding formal tool result is shown", () => {
  const buffer = watching();
  buffer.ingest([user("g"), tool("a", "g")]);
  const start = "e\u0301👩‍💻";
  const items = [user("g"), toolDone("a", "g"), text("m1", "g", `${start} and the rest of the reply`)];
  expect(ids(buffer.ingest(items).items)).toEqual(["user-g", "event-a"]);
  expect(ids(buffer.advance(STRUCTURE_GAP_MS - 1).items)).toEqual(["user-g", "event-a"]);
  const released = buffer.advance(1);
  expect(ids(released.items)).toEqual(["user-g", "event-a", "m1:assistant:0"]);
  expect(reply(released.items)?.partial).toMatchObject({ delta: start });
  expect(released.hasPending).toBe(true);
});

test("text after a thinking block of the same message starts at the structure gap", () => {
  const buffer = watching();
  const plan = thinking("m1", "g", "Plan");
  buffer.ingest([user("g"), plan, text("m1", "g", "Answer")]);
  const before = buffer.advance(STRUCTURE_GAP_MS - 1).items;
  expect(before.at(-1)).toMatchObject({ kind: "partial", partial: { kind: "thinking", delta: "Plan" } });
  expect(reply(before)).toBeUndefined();
  expect(reply(buffer.advance(1).items)?.partial).toMatchObject({ delta: "An" });
});

test("text that opens a turn or follows other text starts with the same initial graphemes", () => {
  const buffer = watching();
  const first = buffer.ingest([user("g"), text("m1", "g", "First reply")]);
  expect(reply(first.items)?.partial).toMatchObject({ delta: "Fi" });
  buffer.advance(STRUCTURE_GAP_MS * 2);
  const next = buffer.ingest([user("g"), text("m1", "g", "First reply"), text("m2", "g", "Second reply")]);
  expect(next.items.at(-1)).toMatchObject({ kind: "partial", partial: { partial_id: "m2:assistant:0", delta: "Se" } });
});

test("leading whitespace does not create a presentation row; the first visible character does", () => {
  const buffer = watching();
  const preceding = [user("g"), toolDone("a", "g")];
  buffer.ingest([...preceding, text("m1", "g", "\n")]);
  const blank = buffer.advance(STRUCTURE_GAP_MS).items;
  expect(reply(blank)?.partial).toMatchObject({ delta: "\n" });
  expect(projectTimeline(blank).entries.map(entry => entry.kind)).toEqual(["record", "tool"]);
  buffer.ingest([...preceding, text("m1", "g", "\nVisible")]);
  const visible = buffer.advance(16).items;
  expect(reply(visible)?.partial).toMatchObject({ delta: "\nV" });
  expect(projectTimeline(visible).entries.at(-1)).toMatchObject({ kind: "text", text: "\nV" });
});

test("run_end waits until the text after a tool has been revealed and the structure gap has elapsed", () => {
  const buffer = watching();
  const items = [user("g"), toolDone("a", "g"), text("m1", "g", "Done"), runEnd("g")];
  buffer.ingest(items);
  const initial = buffer.advance(STRUCTURE_GAP_MS).items;
  expect(reply(initial)?.partial).toMatchObject({ delta: "Do" });
  expect(ids(initial)).not.toContain("end-g");
  const beforeEnd = buffer.advance(STRUCTURE_GAP_MS - 1).items;
  expect(reply(beforeEnd)?.partial).toMatchObject({ delta: "Done" });
  expect(ids(beforeEnd)).not.toContain("end-g");
  expect(ids(buffer.advance(1).items)).toEqual(["user-g", "event-a", "m1:assistant:0", "end-g"]);
});

test.each(["reset", "flush"] as const)("%s reveals all text behind a queued process row at once", action => {
  const buffer = watching();
  const items = [user("g"), toolDone("a", "g"), text("m1", "g", "Hello")];
  expect(reply(buffer.ingest(items).items)).toBeUndefined();
  const shown = action === "reset" ? buffer.reset(items) : buffer.flush();
  expect(ids(shown.items)).toEqual(["user-g", "event-a", "m1:assistant:0"]);
  expect(reply(shown.items)?.partial).toMatchObject({ delta: "Hello" });
  expect(shown.hasPending).toBe(false);
});

function assistant(id: string, group: string, body: string): TimelineViewItem {
  const event: TimelineEvent = { ...scope, event_id: id, timestamp: 2, group_id: group, kind: "assistant", status: "complete", blocks: [{ type: "text", text: body }] };
  return { kind: "event", event };
}

test("a tool completing behind a text tail appears complete without replaying its queued running row", () => {
  const buffer = watching();
  const message = user("g");
  const body = "a long reply whose tail was already queued before the quick tool ".repeat(4);
  const running = tool("a", "g");
  const done = toolDone("a", "g");
  const formal = assistant("m1", "g", body);
  const end = runEnd("g");
  expect(ids(buffer.ingest([message, text("m1", "g", body), running]).items)).toEqual(["user-g", "m1:assistant:0"]);
  expect(ids(buffer.ingest([message, formal, done, end]).items)).toEqual(["user-g", "m1:assistant:0"]);
  let shown = buffer.advance(STRUCTURE_GAP_MS).items;
  expect(ids(shown)).toEqual(["user-g", "m1:assistant:0"]);
  expect(reply(shown)?.partial).not.toMatchObject({ delta: body });
  for (let frame = 0; frame < 40 && !shown.includes(done); frame += 1) {
    shown = buffer.advance(16).items;
    expect(ids(shown)).not.toContain("tool:a");
  }
  expect(shown).toEqual([message, formal, done]);
  expect(buffer.advance(STRUCTURE_GAP_MS - 1).items).toEqual([message, formal, done]);
  expect(buffer.advance(1).items).toEqual([message, formal, done, end]);
});

function nextUser(group: string, messageId: string): TimelineViewItem {
  const event: TimelineEvent = { ...scope, event_id: `user-${group}`, timestamp: 4, group_id: group, kind: "user", message_id: messageId, blocks: [{ type: "text", text: "again" }], origin: "extension", delivery: "normal", status: "committed" };
  return { kind: "event", event };
}

function queuedMessage(patch: Partial<TimelinePending> = {}): TimelinePending {
  return { kind: "pending", id: "pending:q", clientRequestId: "q", requestId: "a", text: "again", createdAt: 2, delivery: "accepted", queued: true, cancelable: true, ...patch };
}

/** 上一轮回复仍在放尾巴时，权威快照里同时到达正式回复、run_end 与下一轮（排队消息出队）。 */
function handoffRun() {
  const buffer = watching("g1");
  const body = "a long reply whose tail is still being revealed when the next turn starts ".repeat(4);
  buffer.ingest([user("g1"), text("m1", "g1", body.slice(0, 40)), queuedMessage()]);
  for (let frame = 0; frame < 3; frame += 1) buffer.advance(16);
  return { buffer, body };
}

const pendingOf = (items: readonly TimelineViewItem[]) => items.filter((item): item is TimelinePending => item.kind === "pending");

test("the next turn waits until the previous reply and its run_end are presented, then follows after the structure gap", () => {
  const { buffer, body } = handoffRun();
  const items = [user("g1"), assistant("m1", "g1", body), runEnd("g1"), nextUser("g2", "message-q")];
  const arrived = buffer.ingest(items);
  // 上一轮尾巴未放完：完成标记与下一轮用户消息都不提前出现。
  expect(ids(arrived.items)).not.toContain("end-g1");
  expect(ids(arrived.items)).not.toContain("user-g2");
  let shown = arrived.items;
  let elapsed = 0;
  while (!ids(shown).includes("end-g1") && elapsed < 2000) { shown = buffer.advance(16).items; elapsed += 16; }
  expect(ids(shown)).not.toContain("user-g2");
  const endedAt = elapsed;
  while (!ids(shown).includes("user-g2") && elapsed < 3000) { shown = buffer.advance(16).items; elapsed += 16; }
  expect(elapsed - endedAt).toBeGreaterThanOrEqual(STRUCTURE_GAP_MS);
  expect(elapsed - endedAt).toBeLessThanOrEqual(STRUCTURE_GAP_MS + 32);
});

test("a dequeued message stays in the queue as sending until the previous turn is presented, then enters once with its user message", () => {
  const { buffer, body } = handoffRun();
  // 出队：Runtime 先记下消息 ID，随后正式用户消息到达时删除 pending。
  let shown = buffer.ingest([user("g1"), assistant("m1", "g1", body), runEnd("g1"), queuedMessage({ queued: false, messageId: "message-q", delivery: "committed" })]).items;
  expect(pendingOf(shown)).toEqual([expect.objectContaining({ id: "pending:q", queued: true, cancelable: false, messageId: undefined })]);
  shown = buffer.ingest([user("g1"), assistant("m1", "g1", body), runEnd("g1"), nextUser("g2", "message-q")]).items;
  expect(pendingOf(shown)).toEqual([expect.objectContaining({ id: "pending:q", queued: true, cancelable: false })]);
  let elapsed = 0;
  while (pendingOf(shown)[0]?.queued === true && elapsed < 3000) {
    shown = buffer.advance(16).items;
    elapsed += 16;
  }
  expect(elapsed).toBeGreaterThan(0);
  // 交接结束的快照里先以已出队副本代替用户消息，同一快照不并存两者（否则显示为两个气泡）。
  expect(pendingOf(shown)).toEqual([expect.objectContaining({ id: "pending:q", queued: false, messageId: "message-q" })]);
  expect(ids(shown).filter(id => id === "user-g2" || id === "pending:q")).toEqual(["pending:q"]);
  expect(buffer.hasPending()).toBe(true);
  // 下一帧换回用户消息，展示层按消息 ID 沿用同一气泡。
  const next = buffer.advance(16).items;
  expect(pendingOf(next)).toEqual([]);
  expect(ids(next)).toContain("user-g2");
});

test("a quick tool lets completion and queue handoff follow their normal structure gaps", () => {
  const buffer = watching("g1");
  const message = user("g1");
  const done = toolDone("a", "g1");
  const end = runEnd("g1");
  buffer.ingest([message, tool("a", "g1"), queuedMessage()]);
  const dequeued = queuedMessage({ queued: false, messageId: "message-q", delivery: "committed" });
  const afterTool = buffer.ingest([message, done, end, dequeued]);
  expect(ids(afterTool.items)).toEqual(["user-g1", "event-a", "pending:q"]);
  expect(pendingOf(afterTool.items)).toMatchObject([{ queued: true, cancelable: false }]);
  const next = nextUser("g2", "message-q");
  buffer.ingest([message, done, end, next]);
  const afterEnd = buffer.advance(STRUCTURE_GAP_MS);
  expect(ids(afterEnd.items)).toEqual(["user-g1", "event-a", "end-g1", "pending:q"]);
  expect(pendingOf(afterEnd.items)).toMatchObject([{ queued: true }]);
  expect(pendingOf(buffer.advance(STRUCTURE_GAP_MS - 1).items)).toMatchObject([{ queued: true }]);
  const handoff = buffer.advance(1);
  expect(ids(handoff.items)).toEqual(["user-g1", "event-a", "end-g1", "pending:q"]);
  expect(pendingOf(handoff.items)).toMatchObject([{ queued: false, messageId: "message-q" }]);
  expect(buffer.advance()).toMatchObject({ items: [message, done, end, next], hasPending: false });
});

test("a message delivered within the same turn is not held", () => {
  const buffer = watching("g1");
  buffer.ingest([user("g1"), text("m1", "g1", "streaming reply"), queuedMessage()]);
  const shown = buffer.ingest([user("g1"), text("m1", "g1", "streaming reply"), queuedMessage({ queued: false, messageId: "message-q", delivery: "committed" })]).items;
  expect(pendingOf(shown)).toEqual([expect.objectContaining({ queued: false, messageId: "message-q" })]);
});

test("an own message taken over while its user message waits for the previous turn stays in place, then hands over directly", () => {
  const { buffer, body } = handoffRun();
  const own: TimelinePending = { kind: "pending", id: "pending:own", clientRequestId: "own", requestId: "b", text: "again", createdAt: 3, delivery: "committed", messageId: "message-own" };
  buffer.ingest([user("g1"), text("m1", "g1", body.slice(0, 40)), own]);
  // 正式用户消息到达，Runtime 删除 pending；该用户消息属于下一轮，仍在等上一轮呈现。
  let shown = buffer.ingest([user("g1"), assistant("m1", "g1", body), runEnd("g1"), nextUser("g2", "message-own")]).items;
  expect(pendingOf(shown)).toEqual([expect.objectContaining({ id: "pending:own", messageId: "message-own" })]);
  expect(ids(shown)).not.toContain("user-g2");
  let elapsed = 0;
  while (!ids(shown).includes("user-g2") && elapsed < 3000) {
    shown = buffer.advance(16).items;
    elapsed += 16;
    // 等待期间气泡一直在，且不与用户消息并存。
    expect(pendingOf(shown).length + (ids(shown).includes("user-g2") ? 1 : 0)).toBe(1);
  }
  expect(pendingOf(shown)).toEqual([]);
});
