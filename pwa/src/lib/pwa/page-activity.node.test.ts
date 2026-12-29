import { afterEach, expect, test, vi } from "vitest";
import type { PageActivityResult } from "@pi-air/protocol/control";
import { ControlResponseError } from "../control/control-client";
import { PAGE_IDLE_MS, PageActivityClock, PageActivityReporter } from "./page-activity";

const initial = { wall: 1_000_000, monotonic: 20_000 };
const stamp = (wall: number, monotonic = wall) => ({ wall: initial.wall + wall, monotonic: initial.monotonic + monotonic });
const result = (pairing_id = "generation-a", revision = 0): PageActivityResult => ({ pairing_id, revision });

afterEach(() => { vi.useRealTimers(); });

test("focus and wake do not create activity; the exact five-minute wall boundary survives sleep and rollback", () => {
  const clock = new PageActivityClock();
  expect(clock.sample(initial, true)).toEqual({ active: false, idle_ms: PAGE_IDLE_MS });
  clock.operate(initial);
  expect(clock.sample(stamp(10), false)).toEqual({ active: false, idle_ms: 10 });
  expect(clock.sample(stamp(PAGE_IDLE_MS - 1, 20), true)).toEqual({ active: true, idle_ms: PAGE_IDLE_MS - 1 });
  expect(clock.sample(stamp(PAGE_IDLE_MS, 21), true)).toEqual({ active: false, idle_ms: PAGE_IDLE_MS });
  expect(clock.sample(stamp(-1000, 22), true)).toEqual({ active: false, idle_ms: PAGE_IDLE_MS });
  clock.operate(stamp(-1000, 23));
  expect(clock.sample(stamp(-1000, 24), true)).toEqual({ active: true, idle_ms: 1 });
});

test("notification activity uses the original time and cannot replace newer input, extend via replay or accept a future time", () => {
  const clock = new PageActivityClock();
  expect(clock.notificationClick(initial.wall + 1, initial)).toBe(false);
  expect(clock.notificationClick(initial.wall - PAGE_IDLE_MS, initial)).toBe(false);
  const click = initial.wall - 499;
  expect(clock.notificationClick(click, initial)).toBe(true);
  expect(clock.sample(initial, false)).toEqual({ active: false, idle_ms: 499 });
  expect(clock.sample(stamp(10), true)).toEqual({ active: true, idle_ms: 509 });
  expect(clock.notificationClick(click, stamp(20))).toBe(false);
  clock.operate(stamp(30));
  expect(clock.notificationClick(initial.wall + 29, stamp(40))).toBe(false);
  expect(clock.sample(stamp(40), true)).toEqual({ active: true, idle_ms: 10 });
});

test("a delayed probe cannot mark an already unfocused page active, and releases never wait on an older active request", async () => {
  let active = true;
  let reply!: (result: PageActivityResult) => void;
  const send = vi.fn<ConstructorParameters<typeof PageActivityReporter>[0]>(async () => result())
    .mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  const reporter = new PageActivityReporter(send, () => ({ active, idle_ms: 25 }), vi.fn());
  reporter.report();
  active = false;
  reporter.report();
  expect(send).toHaveBeenCalledExactlyOnceWith({ active: false, idle_ms: 25, sequence: 1 });
  reply(result());
  await Promise.resolve();
  expect(send).toHaveBeenCalledTimes(1);
  send.mockImplementationOnce(() => new Promise(() => {}));
  active = true;
  reporter.report();
  active = false;
  reporter.report();
  expect(send.mock.calls.slice(1)).toEqual([
    [{ active: true, idle_ms: 25, pairing_id: "generation-a", sequence: 2 }],
    [{ active: false, idle_ms: 25, pairing_id: "generation-a", sequence: 3 }],
  ]);
  reporter.close();
});

test("stale lease generation re-probes without creating a lease and preserves channel sequence across attachment", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const send = vi.fn<ConstructorParameters<typeof PageActivityReporter>[0]>(async () => result("generation-b"))
    .mockResolvedValueOnce(result())
    .mockRejectedValueOnce(new ControlResponseError("stale", "activity generation changed"));
  const current = () => ({ active: true, idle_ms: 6 });
  const sequence = { last: 0 };
  const reporter = new PageActivityReporter(send, current, vi.fn(), sequence);
  reporter.report();
  await vi.advanceTimersByTimeAsync(1000);
  expect(send.mock.calls).toEqual([
    [{ active: false, idle_ms: 6, sequence: 1 }],
    [{ active: true, idle_ms: 6, pairing_id: "generation-a", sequence: 2 }],
    [{ active: false, idle_ms: 6, sequence: 3 }],
    [{ active: true, idle_ms: 6, pairing_id: "generation-b", sequence: 4 }],
  ]);
  reporter.close(true);
  const resumed = new PageActivityReporter(send, current, vi.fn(), sequence);
  resumed.report();
  expect(send.mock.calls.slice(4)).toEqual([
    [{ active: false, idle_ms: 6, pairing_id: "generation-b", sequence: 5 }],
    [{ active: false, idle_ms: 6, sequence: 6 }],
  ]);
  resumed.close();
});
