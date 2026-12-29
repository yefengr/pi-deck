import { expect, test, vi } from "vitest";
import { HistoryReadBudget } from "./history-read-budget";
import { positionKey } from "./session-position-store";
import type { TimelineHistoryLoader } from "./timeline-history-loader";
import { TimelineReadingWindow } from "./timeline-reading-window";
import { TimelineRuntime } from "./timeline-runtime";
import type { TimelineViewport } from "./use-timeline-viewport";

const scope = { deviceId: "device", endpointId: "slot", sessionId: "session", runtimeInstanceId: "runtime",
  channelId: "channel", leafId: null, selfSenderRef: "self" };
const other = { ...scope, sessionId: "other" };
const saved = { following: false as const, row: "row", block: null, rowOffsetTop: 0, offsetTop: 32,
  anchorEvent: { eventSeq: 3, eventId: "anchor" } };

function setup() {
  const showLatest = vi.fn();
  const viewport = { showLatest, reset: vi.fn(), restoreSessionPosition: vi.fn() } as unknown as TimelineViewport;
  const reading = new TimelineReadingWindow(new TimelineRuntime(), viewport, vi.fn());
  for (const target of [scope, other]) reading.positions.set(positionKey(target), saved);
  return { reading, showLatest };
}

test("a notification discards only its own history landing, without permanently disabling ordinary restoration", () => {
  const { reading, showLatest } = setup();
  expect(reading.history(other, false)).toBe(true);
  reading.forceLatest(positionKey(scope));
  expect(showLatest).not.toHaveBeenCalled();
  expect(reading.positions.get(positionKey(other))).toEqual(saved);
  reading.leave();
  expect(reading.history(scope, false)).toBe(false);
  reading.positions.set(positionKey(scope), saved);
  expect(reading.history(scope, false)).toBe(true);
  reading.forceLatest(positionKey(scope));
  expect(showLatest).toHaveBeenCalledOnce();
  expect(reading.history(scope, true)).toBe(false);
});

test("a notification during live reconnect invalidates the bookmark already taken by begin", async () => {
  const { reading, showLatest } = setup();
  const pending = reading.begin(scope, false);
  expect(pending.saved).toEqual(saved);
  reading.forceLatest(positionKey(scope));
  const connection = { loader: {} as TimelineHistoryLoader, head: 4, mismatch: vi.fn(), current: () => true };
  expect(await reading.prepare(connection, pending, false, new HistoryReadBudget())).toBe(true);
  reading.finish();
  expect(showLatest).toHaveBeenCalledOnce();
  expect(reading.history(scope, true)).toBe(false);
  expect(reading.positions.get(positionKey(other))).toEqual(saved);
});
