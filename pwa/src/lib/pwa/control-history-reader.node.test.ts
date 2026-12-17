import { afterEach, expect, test, vi } from "vitest";
import {
  CONTROL_HISTORY_FRAGMENT_BYTES,
  sessionHistoryPageSchema,
  type SessionHistoryPage,
} from "@pi-deck/protocol/control";
import type { TimelineEvent } from "@pi-deck/protocol/session";
import { ControlClientError, ControlResponseError } from "../control/control-client";
import { ControlHistoryReader, type HistoryQuery } from "./control-history-reader";
import { HistoryBudgetExceeded, HistoryReadBudget } from "./history-read-budget";
import { TimelineEventFragmentAssembler } from "./timeline-transfer";

const sessionId = "10000000-0000-4000-8000-000000000001";
const slotId = "20000000-0000-4000-8000-000000000002";
const checkpoint = { event_seq: 20, event_id: "event-20" };
const original: HistoryQuery = { anchor_seq: 20, checkpoint };

type AssistantEvent = Extract<TimelineEvent, { kind: "assistant" }>;

function event(sequence = 20): AssistantEvent {
  return {
    event_id: `event-${sequence}`, event_seq: sequence,
    session_id: sessionId, leaf_id: "leaf", timestamp: sequence,
    group_id: "group", kind: "assistant", status: "complete",
    blocks: [{ type: "text", text: "complete" }],
  };
}

function sizedEvent(bytes: number): AssistantEvent {
  const value = event();
  value.blocks = [{ type: "text", text: "" }];
  const overhead = new TextEncoder().encode(JSON.stringify(value)).byteLength;
  value.blocks = [{ type: "text", text: "x".repeat(bytes - overhead) }];
  expect(new TextEncoder().encode(JSON.stringify(value)).byteLength).toBe(bytes);
  return value;
}

function fullPage(events: TimelineEvent[] = [event()]): SessionHistoryPage {
  const start = events[0]?.event_seq ?? 0;
  const end = events.at(-1)?.event_seq ?? 0;
  return {
    slot_id: slotId, session_id: sessionId, snapshot_id: "snapshot", leaf_id: "leaf",
    start_seq: start, end_seq: end, head_seq: end, events, fragments: [],
    ...(start > 1 ? { earlier_cursor: "earlier" } : {}),
  };
}

function fragmentPages(value: TimelineEvent, withCheckpoint = true): SessionHistoryPage[] {
  const encoded = new TextEncoder().encode(JSON.stringify(value));
  const pages: SessionHistoryPage[] = [];
  for (let offset = 0; offset < encoded.length; offset += CONTROL_HISTORY_FRAGMENT_BYTES) {
    const index = offset / CONTROL_HISTORY_FRAGMENT_BYTES;
    const bytes = encoded.slice(offset, offset + CONTROL_HISTORY_FRAGMENT_BYTES);
    const final = offset + bytes.length === encoded.length;
    const page: SessionHistoryPage = {
      ...fullPage([value]), events: [],
      fragments: [{ event_id: value.event_id, index, data_base64: Buffer.from(bytes).toString("base64"), final }],
      ...(final ? {} : { fragment_cursor: `fragment-${index + 1}` }),
      ...(withCheckpoint ? { checkpoint_match: true } : {}),
    };
    expect(sessionHistoryPageSchema.safeParse(page).success).toBe(true);
    pages.push(page);
  }
  return pages;
}

function pageSource(pages: SessionHistoryPage[], delayMs = 0) {
  return vi.fn((query: HistoryQuery, signal: AbortSignal) => {
    expect(signal.aborted).toBe(false);
    const index = query.cursor?.startsWith("fragment-") ? Number(query.cursor.slice("fragment-".length)) : 0;
    const page = pages[index];
    if (!page) return Promise.reject(new Error("Unexpected history request"));
    return delayMs ? new Promise<SessionHistoryPage>(resolve => setTimeout(() => resolve(page), delayMs)) : Promise.resolve(page);
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test("returns a complete logical page, counting complete events only, without caching or prefetch", async () => {
  const page = fullPage(Array.from({ length: 32 }, (_, index) => event(index + 1)));
  const read = vi.fn(async () => page);
  const reader = new ControlHistoryReader(read);
  const budget = new HistoryReadBudget();
  expect(await reader.readPage({}, budget)).toEqual(page);
  expect(read).toHaveBeenCalledTimes(1);
  expect(budget.requests).toBe(1);
  expect(budget.remainingEvents).toBe(288);
  expect(budget.fragmentProgress).toBe(0);
  expect(budget.controlPageExhausted).toBe(false);
  expect(await reader.readPage({}, budget)).toEqual(page);
  expect(read).toHaveBeenCalledTimes(2);
  expect(budget.remainingEvents).toBe(256);
});

test("accepts a strictly parsed empty history without inventing events", async () => {
  const page = fullPage([]);
  const budget = new HistoryReadBudget();
  const read = vi.fn(async () => page);
  expect(await new ControlHistoryReader(read).readPage({}, budget)).toEqual(page);
  expect(budget.requests).toBe(1);
  expect(budget.remainingEvents).toBe(320);
});

test("takes exactly 8+2 actual requests for an exactly 300 KiB event and never emits half an event", async () => {
  vi.useFakeTimers();
  const value = sizedEvent(300 * 1024);
  const pages = fragmentPages(value);
  expect(pages).toHaveLength(10);
  const read = pageSource(pages, 120);
  const reader = new ControlHistoryReader(read);
  const budget = new HistoryReadBudget();
  const committed = vi.fn();
  const result = reader.readPage(original, budget).then(page => { committed(page); return page; });
  await vi.advanceTimersByTimeAsync(960);
  expect(read).toHaveBeenCalledTimes(9);
  expect(budget.requests).toBe(9);
  expect(budget.exhausted).toBe(true);
  expect(budget.remainingEvents).toBe(320);
  expect(committed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(240);
  const page = await result;
  expect(page.events).toEqual([value]);
  expect(page.fragments).toEqual([]);
  expect(page).not.toHaveProperty("fragment_cursor");
  expect(committed).toHaveBeenCalledTimes(1);
  expect(read.mock.calls.map(([query]) => query)).toEqual([
    original,
    ...Array.from({ length: 9 }, (_, index) => ({ cursor: `fragment-${index + 1}`, checkpoint })),
  ]);
  expect(read).toHaveBeenCalledTimes(10);
  expect(budget.requests).toBe(10);
  expect(budget.remainingEvents).toBe(319);
  expect(budget.fragmentProgress).toBe(9);
  await expect(reader.readPage({ anchor_seq: 19 }, budget)).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  expect(read).toHaveBeenCalledTimes(10);
  expect(vi.getTimerCount()).toBe(0);
});

test("resumes an event larger than ten fragments from its safe cursor in the next round", async () => {
  const value = sizedEvent(12 * CONTROL_HISTORY_FRAGMENT_BYTES + 100);
  const read = pageSource(fragmentPages(value));
  const reader = new ControlHistoryReader(read);
  const first = new HistoryReadBudget();
  await expect(reader.readPage(original, first)).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  expect(read).toHaveBeenCalledTimes(10);
  expect(first.requests).toBe(10);
  expect(first.remainingEvents).toBe(320);
  expect(first.fragmentProgress).toBe(10);
  await expect(reader.readPage(original, first)).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  expect(first.fragmentProgress).toBe(10);
  expect(read).toHaveBeenCalledTimes(10);
  const second = new HistoryReadBudget();
  second.consumeEvents(319);
  const page = await reader.readPage({ checkpoint: { event_id: checkpoint.event_id, event_seq: checkpoint.event_seq }, anchor_seq: 20 }, second);
  expect(read.mock.calls[10][0]).toEqual({ cursor: "fragment-10", checkpoint });
  expect(read).toHaveBeenCalledTimes(13);
  expect(second.requests).toBe(3);
  expect(second.remainingEvents).toBe(0);
  expect(second.fragmentProgress).toBe(2);
  expect(page.events).toEqual([value]);
  expect(page.fragments).toEqual([]);
  expect(page).not.toHaveProperty("fragment_cursor");
});

test("does not spend a new round's extra allowance before resuming the unfinished event in that round", async () => {
  const read = pageSource(fragmentPages(sizedEvent(12 * CONTROL_HISTORY_FRAGMENT_BYTES + 100)));
  const reader = new ControlHistoryReader(read);
  await expect(reader.readPage(original, new HistoryReadBudget())).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  const next = new HistoryReadBudget();
  for (let index = 0; index < 8; index += 1) next.beginRequest();
  await expect(reader.readPage(original, next)).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  expect(read).toHaveBeenCalledTimes(10);
  expect(next.requests).toBe(8);
  expect((await reader.readPage(original, new HistoryReadBudget())).events).toHaveLength(1);
  expect(read.mock.calls[10][0]).toEqual({ cursor: "fragment-10", checkpoint });
});

test("failed extra-fragment attempts also count, and explicit retries cannot exceed ten packets", async () => {
  const value = sizedEvent(300 * 1024);
  const source = pageSource(fragmentPages(value));
  const read = vi.fn<(query: HistoryQuery, signal: AbortSignal) => Promise<SessionHistoryPage>>();
  for (let index = 0; index < 8; index += 1) read.mockImplementationOnce(source);
  read.mockRejectedValueOnce(new ControlClientError("timeout", "transport")).mockImplementation(source);
  const reader = new ControlHistoryReader(read);
  const budget = new HistoryReadBudget();
  await expect(reader.readPage(original, budget)).rejects.toMatchObject({ code: "timeout" });
  expect(read).toHaveBeenCalledTimes(9);
  expect(budget.requests).toBe(9);
  expect(budget.fragmentProgress).toBe(8);
  await expect(reader.readPage(original, budget)).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  expect(read).toHaveBeenCalledTimes(10);
  expect(budget.requests).toBe(10);
  expect(budget.remainingEvents).toBe(320);
  expect(read.mock.calls[8][0]).toEqual({ cursor: "fragment-8", checkpoint });
  expect(read.mock.calls[9][0]).toEqual({ cursor: "fragment-8", checkpoint });
  expect(budget.fragmentProgress).toBe(9);
  expect((await reader.readPage(original, new HistoryReadBudget())).events).toEqual([value]);
  expect(read.mock.calls[10][0]).toEqual({ cursor: "fragment-9", checkpoint });
  expect(read).toHaveBeenCalledTimes(11);
});

test("stops immediately after completing an event on the ninth request", async () => {
  const read = pageSource(fragmentPages(sizedEvent(8 * CONTROL_HISTORY_FRAGMENT_BYTES + 100)));
  const reader = new ControlHistoryReader(read);
  const budget = new HistoryReadBudget();
  expect((await reader.readPage(original, budget)).events).toHaveLength(1);
  expect(budget.requests).toBe(9);
  await expect(reader.readPage({ anchor_seq: 19 }, budget)).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  expect(read).toHaveBeenCalledTimes(9);
});

test("shares local-event and network-request budgets across reader instances", async () => {
  const page = fullPage(Array.from({ length: 32 }, (_, index) => event(index + 1)));
  const read = vi.fn(async () => page);
  const first = new ControlHistoryReader(read);
  const second = new ControlHistoryReader(read);
  const events = new HistoryReadBudget();
  events.consumeEvents(100);
  for (let index = 0; index < 6; index += 1) await (index % 2 ? first : second).readPage({}, events);
  expect(events.remainingEvents).toBe(28);
  await expect(first.readPage({}, events)).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  expect(read).toHaveBeenCalledTimes(6);
  const requests = new HistoryReadBudget();
  for (let index = 0; index < 8; index += 1) await (index % 2 ? first : second).readPage({}, requests);
  expect(requests.remainingEvents).toBe(64);
  await expect(second.readPage({}, requests)).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  expect(requests.requests).toBe(8);
  expect(read).toHaveBeenCalledTimes(14);
});

test("requires 32 remaining events before a new whole-page request, even if the remote page would be small", async () => {
  const read = vi.fn(async () => fullPage());
  const budget = new HistoryReadBudget();
  budget.consumeEvents(289);
  expect(budget.exhausted).toBe(false);
  expect(budget.controlPageExhausted).toBe(true);
  const reader = new ControlHistoryReader(read);
  await expect(reader.readPage({}, budget)).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  await expect(reader.readPage({}, budget)).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  expect(read).not.toHaveBeenCalled();
  expect(budget.requests).toBe(0);
  expect(budget.fragmentProgress).toBe(0);
  const next = new HistoryReadBudget();
  expect(next.controlPageExhausted).toBe(false);
  expect((await reader.readPage({}, next)).events).toHaveLength(1);
  expect(read).toHaveBeenCalledTimes(1);
});

test("counts waiting against five seconds at 550 ms per fragment and safely resumes the last fragment", async () => {
  vi.useFakeTimers();
  const value = sizedEvent(300 * 1024);
  const read = pageSource(fragmentPages(value), 550);
  const reader = new ControlHistoryReader(read);
  const budget = new HistoryReadBudget();
  const result = reader.readPage(original, budget);
  const rejection = expect(result).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(read).toHaveBeenCalledTimes(10);
  expect(budget.remainingEvents).toBe(320);
  await vi.advanceTimersByTimeAsync(1);
  await rejection;
  expect(read.mock.calls[9][1].aborted).toBe(true);
  expect(budget.requests).toBe(10);
  expect(budget.remainingEvents).toBe(320);
  expect(budget.fragmentProgress).toBe(9);
  const nextBudget = new HistoryReadBudget();
  const next = reader.readPage(original, nextBudget);
  expect(read.mock.calls[10][0]).toEqual({ cursor: "fragment-9", checkpoint });
  await vi.advanceTimersByTimeAsync(550);
  expect((await next).events).toEqual([value]);
  expect(nextBudget.requests).toBe(1);
  expect(nextBudget.remainingEvents).toBe(319);
  expect(nextBudget.fragmentProgress).toBe(0);
  expect(read).toHaveBeenCalledTimes(11);
  expect(vi.getTimerCount()).toBe(0);
});

test("a late response cannot replace the safe continuation point or satisfy a newer read", async () => {
  vi.useFakeTimers();
  const value = sizedEvent(70 * 1024);
  const pages = fragmentPages(value);
  const old = deferred<SessionHistoryPage>();
  const current = deferred<SessionHistoryPage>();
  const source = pageSource(pages);
  const read = vi.fn<(query: HistoryQuery, signal: AbortSignal) => Promise<SessionHistoryPage>>()
    .mockImplementationOnce(source).mockImplementationOnce(() => old.promise)
    .mockImplementationOnce(() => current.promise).mockImplementation(source);
  const reader = new ControlHistoryReader(read);
  const firstBudget = new HistoryReadBudget();
  const first = reader.readPage(original, firstBudget);
  const rejection = expect(first).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  await vi.advanceTimersByTimeAsync(5_000);
  await rejection;
  expect(firstBudget.requests).toBe(2);
  const secondBudget = new HistoryReadBudget();
  const committed = vi.fn();
  const second = reader.readPage(original, secondBudget).then(page => { committed(page); return page; });
  expect(read.mock.calls[2][0]).toEqual({ cursor: "fragment-1", checkpoint });
  old.resolve({ ...pages[2], snapshot_id: "obsolete-snapshot" });
  await flush();
  expect(committed).not.toHaveBeenCalled();
  expect(secondBudget.remainingEvents).toBe(320);
  current.resolve(pages[1]);
  expect((await second).events).toEqual([value]);
  expect(read.mock.calls.map(([query]) => query.cursor)).toEqual([undefined, "fragment-1", "fragment-1", "fragment-2"]);
  expect(secondBudget.remainingEvents).toBe(319);
  expect(committed).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

test.each(["timeout", "offline", "busy"])("retains a safe continuation after retryable %s without automatically retrying", async code => {
  const value = sizedEvent(70 * 1024);
  const source = pageSource(fragmentPages(value));
  const read = vi.fn<(query: HistoryQuery, signal: AbortSignal) => Promise<SessionHistoryPage>>()
    .mockImplementationOnce(source).mockRejectedValueOnce(new ControlClientError(code, "transport"))
    .mockImplementation(source);
  const reader = new ControlHistoryReader(read);
  const budget = new HistoryReadBudget();
  await expect(reader.readPage(original, budget)).rejects.toMatchObject({ code });
  expect(read).toHaveBeenCalledTimes(2);
  expect(budget.requests).toBe(2);
  expect(budget.remainingEvents).toBe(320);
  expect((await reader.readPage(original, new HistoryReadBudget())).events).toEqual([value]);
  expect(read.mock.calls[2][0]).toEqual({ cursor: "fragment-1", checkpoint });
});

test.each([new Error("unclassified"), new ControlResponseError("invalid_cursor", "invalid"), new ControlClientError("closed", "closed")])(
  "clears partial data for terminal error $name: $message", async error => {
    const value = sizedEvent(70 * 1024);
    const source = pageSource(fragmentPages(value));
    const read = vi.fn<(query: HistoryQuery, signal: AbortSignal) => Promise<SessionHistoryPage>>()
      .mockImplementationOnce(source).mockRejectedValueOnce(error).mockImplementation(source);
    const reader = new ControlHistoryReader(read);
    await expect(reader.readPage(original, new HistoryReadBudget())).rejects.toBe(error);
    expect(read).toHaveBeenCalledTimes(2);
    expect((await reader.readPage(original, new HistoryReadBudget())).events).toEqual([value]);
    expect(read.mock.calls[2][0]).toEqual(original);
  },
);

test.each([
  { snapshot_id: "new-snapshot" },
  { slot_id: "30000000-0000-4000-8000-000000000003" },
  { session_id: "40000000-0000-4000-8000-000000000004" },
  { leaf_id: "different-leaf" },
  { head_seq: 21, later_cursor: "later" },
  { head_seq: 21, start_seq: 21, end_seq: 21 },
  { earlier_cursor: "changed-earlier" },
  { checkpoint_match: false },
])("rejects changed fragment metadata %j and releases its partial event", async changed => {
  const value = sizedEvent(70 * 1024);
  const pages = fragmentPages(value);
  const source = pageSource(pages);
  const reset = vi.spyOn(TimelineEventFragmentAssembler.prototype, "reset");
  const read = vi.fn<(query: HistoryQuery, signal: AbortSignal) => Promise<SessionHistoryPage>>()
    .mockImplementationOnce(source).mockResolvedValueOnce({ ...pages[1], ...changed }).mockImplementation(source);
  const reader = new ControlHistoryReader(read);
  const budget = new HistoryReadBudget();
  await expect(reader.readPage(original, budget)).rejects.toThrow("Invalid history page");
  expect(budget.requests).toBe(2);
  expect(budget.remainingEvents).toBe(320);
  expect(reset).toHaveBeenCalled();
  expect((await reader.readPage(original, new HistoryReadBudget())).events).toEqual([value]);
  expect(read.mock.calls[2][0]).toEqual(original);
});

test.each(["duplicate-index", "gap", "event-id", "same-cursor", "cursor-cycle", "complete-page"] as const)(
  "rejects %s during assembly without a half event or another request", async failure => {
    const pages = fragmentPages(sizedEvent(110 * 1024));
    const source = pageSource(pages);
    let bad = { ...pages[1], fragments: [{ ...pages[1].fragments[0] }] };
    if (failure === "duplicate-index") bad.fragments[0].index = 0;
    if (failure === "gap") bad.fragments[0].index = 2;
    if (failure === "event-id") bad.fragments[0].event_id = "other-event";
    if (failure === "same-cursor") bad.fragment_cursor = pages[0].fragment_cursor;
    if (failure === "complete-page") bad = { ...fullPage(), checkpoint_match: true };
    const read = vi.fn<(query: HistoryQuery, signal: AbortSignal) => Promise<SessionHistoryPage>>()
      .mockImplementationOnce(source);
    if (failure === "cursor-cycle") {
      read.mockImplementationOnce(source);
      bad = { ...pages[2], fragment_cursor: pages[0].fragment_cursor };
    }
    read.mockResolvedValueOnce(bad).mockImplementation(source);
    const budget = new HistoryReadBudget();
    await expect(new ControlHistoryReader(read).readPage(original, budget)).rejects.toThrow("Invalid history page");
    expect(read).toHaveBeenCalledTimes(failure === "cursor-cycle" ? 3 : 2);
    expect(budget.remainingEvents).toBe(320);
  },
);

test("rejects a fragment stream that starts after index zero or does not advance the original cursor", async () => {
  const pages = fragmentPages(sizedEvent(70 * 1024));
  for (const [query, page] of [[original, pages[1]], [{ cursor: "fragment-1", checkpoint }, pages[0]]] as const) {
    const read = vi.fn(async () => page);
    const budget = new HistoryReadBudget();
    await expect(new ControlHistoryReader(read).readPage(query, budget)).rejects.toThrow("Invalid history page");
    expect(read).toHaveBeenCalledTimes(1);
    expect(budget.remainingEvents).toBe(320);
  }
});

test.each(["sequence", "session", "leaf", "identity", "json"] as const)("validates reconstructed event %s before returning it", async failure => {
  const value = sizedEvent(70 * 1024);
  if (failure === "sequence") value.event_seq = 19;
  if (failure === "session") value.session_id = "wrong-session";
  if (failure === "leaf") value.leaf_id = "wrong-leaf";
  const pages = fragmentPages(event()).map(page => ({ ...page }));
  const malformed = fragmentPages(value).map(page => ({
    ...pages[0], fragments: page.fragments, ...(page.fragment_cursor ? { fragment_cursor: page.fragment_cursor } : {}),
  }));
  if (failure === "identity") for (const page of malformed) page.fragments[0].event_id = "other-id";
  if (failure === "json") malformed.at(-1)!.fragments[0].data_base64 = Buffer.from("invalid JSON").toString("base64");
  const read = pageSource(malformed);
  const budget = new HistoryReadBudget();
  await expect(new ControlHistoryReader(read).readPage(original, budget)).rejects.toThrow("Invalid history page");
  expect(budget.remainingEvents).toBe(320);
  expect(read).toHaveBeenCalledTimes(3);
});

test.each(["unknown-field", "range", "cursor", "mixed", "scope", "sequence", "duplicate-id", "fragment-size", "checkpoint"] as const)(
  "strictly parses and rejects malformed %s pages", async failure => {
    let page = fullPage();
    if (failure === "unknown-field") page = { ...page, unknown: true } as SessionHistoryPage;
    if (failure === "range") page.end_seq += 1;
    if (failure === "cursor") delete page.earlier_cursor;
    if (failure === "scope") page.events[0].leaf_id = "different-leaf";
    if (failure === "sequence") page.events[0].event_seq = 19;
    if (failure === "duplicate-id") {
      const second = { ...event(21), event_id: page.events[0].event_id };
      page = fullPage([page.events[0], second]);
    }
    if (failure === "mixed") page = { ...fragmentPages(sizedEvent(70 * 1024), false)[0], events: [event()] };
    if (failure === "fragment-size") {
      page = fragmentPages(sizedEvent(70 * 1024), false)[0];
      page.fragments[0].data_base64 = Buffer.alloc(CONTROL_HISTORY_FRAGMENT_BYTES + 1).toString("base64");
    }
    if (failure === "checkpoint") page.checkpoint_match = true;
    const read = vi.fn(async () => page);
    const budget = new HistoryReadBudget();
    await expect(new ControlHistoryReader(read).readPage({}, budget)).rejects.toThrow("Invalid history page");
    expect(read).toHaveBeenCalledTimes(1);
    expect(budget.remainingEvents).toBe(320);
  },
);

test("requires checkpoint response presence exactly when requested while leaving match decisions to the caller", async () => {
  const read = vi.fn(async () => fullPage());
  await expect(new ControlHistoryReader(read).readPage(original, new HistoryReadBudget())).rejects.toThrow("Invalid history page");
  const page = { ...fullPage(), checkpoint_match: false };
  expect(await new ControlHistoryReader(async () => page).readPage(original, new HistoryReadBudget())).toEqual(page);
});

test("changing the original query releases fragments and isolates an in-flight response", async () => {
  const pages = fragmentPages(sizedEvent(70 * 1024));
  const late = deferred<SessionHistoryPage>();
  const read = vi.fn<(query: HistoryQuery, signal: AbortSignal) => Promise<SessionHistoryPage>>()
    .mockResolvedValueOnce(pages[0]).mockImplementationOnce(() => late.promise)
    .mockResolvedValueOnce(fullPage());
  const reset = vi.spyOn(TimelineEventFragmentAssembler.prototype, "reset");
  const reader = new ControlHistoryReader(read);
  const old = reader.readPage(original, new HistoryReadBudget());
  const rejected = expect(old).rejects.toThrow("cancelled");
  await flush();
  expect(read).toHaveBeenCalledTimes(2);
  const next = reader.readPage({ anchor_seq: 19 }, new HistoryReadBudget());
  expect((await next).events).toEqual([event()]);
  await rejected;
  expect(read.mock.calls[1][1].aborted).toBe(true);
  expect(reset).toHaveBeenCalled();
  late.resolve(pages[1]);
  await flush();
  expect(read).toHaveBeenCalledTimes(3);
  const source = pageSource(pages);
  read.mockImplementation(source);
  expect((await reader.readPage(original, new HistoryReadBudget())).events).toHaveLength(1);
  expect(read.mock.calls[3][0]).toEqual(original);
});

test("coalesces the same in-flight original query rather than sending duplicate requests", async () => {
  const delayed = deferred<SessionHistoryPage>();
  const read = vi.fn(async () => delayed.promise);
  const reader = new ControlHistoryReader(read);
  const budget = new HistoryReadBudget();
  const first = reader.readPage({}, budget);
  const second = reader.readPage({}, budget);
  expect(first).toBe(second);
  expect(read).toHaveBeenCalledTimes(1);
  delayed.resolve(fullPage());
  expect(await first).toEqual(await second);
  expect(budget.requests).toBe(1);
  expect(budget.remainingEvents).toBe(319);
});

test("dispose aborts waiting, resets buffered fragments and permanently ignores late responses", async () => {
  vi.useFakeTimers();
  const pages = fragmentPages(sizedEvent(70 * 1024));
  const late = deferred<SessionHistoryPage>();
  const read = vi.fn<(query: HistoryQuery, signal: AbortSignal) => Promise<SessionHistoryPage>>()
    .mockResolvedValueOnce(pages[0]).mockImplementationOnce(() => late.promise);
  const reset = vi.spyOn(TimelineEventFragmentAssembler.prototype, "reset");
  const reader = new ControlHistoryReader(read);
  const budget = new HistoryReadBudget();
  const result = reader.readPage(original, budget);
  const rejection = expect(result).rejects.toThrow("cancelled");
  await flush();
  expect(read).toHaveBeenCalledTimes(2);
  reader.dispose();
  await rejection;
  expect(read.mock.calls[1][1].aborted).toBe(true);
  expect(reset).toHaveBeenCalled();
  late.resolve(pages[1]);
  await flush();
  await expect(reader.readPage(original, new HistoryReadBudget())).rejects.toThrow("disposed");
  expect(read).toHaveBeenCalledTimes(2);
  expect(budget.remainingEvents).toBe(320);
  expect(vi.getTimerCount()).toBe(0);
});
