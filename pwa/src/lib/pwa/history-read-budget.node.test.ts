import { afterEach, expect, test, vi } from "vitest";
import { HistoryBudgetExceeded, HistoryReadBudget, readThroughFragments } from "./history-read-budget";

afterEach(() => vi.useRealTimers());

test("shares the 320-event allowance between local and network reads without resetting it", async () => {
  const budget = new HistoryReadBudget();
  expect(await budget.run(async () => 200)).toBe(200);
  budget.consumeEvents(200);
  budget.beginRequest();
  budget.consumeEvents(120);
  expect(budget.remainingEvents).toBe(0);
  expect(budget.requests).toBe(1);
  expect(budget.exhausted).toBe(true);
  expect(() => budget.consumeEvents(1)).toThrow(HistoryBudgetExceeded);
  expect(() => budget.beginRequest()).toThrow(HistoryBudgetExceeded);
  expect(budget.remainingEvents).toBe(0);
});

test.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("rejects invalid event counts %s without changing allowance", count => {
  const budget = new HistoryReadBudget();
  expect(() => budget.consumeEvents(count)).toThrow(RangeError);
  expect(budget.remainingEvents).toBe(320);
});

test("caps ordinary requests at eight and counts failures", async () => {
  const budget = new HistoryReadBudget();
  for (let index = 0; index < 8; index += 1) {
    budget.beginRequest();
    await expect(budget.run(async () => { throw new Error("transport"); })).rejects.toThrow("transport");
  }
  expect(budget.requests).toBe(8);
  expect(budget.exhausted).toBe(true);
  expect(() => budget.beginRequest()).toThrow(HistoryBudgetExceeded);
  expect(() => budget.beginRequest({})).toThrow(HistoryBudgetExceeded);
  expect(budget.requests).toBe(8);
  expect(await budget.run(async () => "local")).toBe("local");
});

test("allows only two extra requests for the same unfinished event started this round", () => {
  const budget = new HistoryReadBudget();
  const fragment = {};
  budget.beginRequest();
  budget.retainFragment(fragment);
  for (let index = 1; index < 8; index += 1) budget.beginRequest(fragment);
  budget.beginRequest(fragment);
  expect(() => budget.beginRequest({})).toThrow(HistoryBudgetExceeded);
  budget.beginRequest(fragment);
  expect(() => budget.beginRequest(fragment)).toThrow(HistoryBudgetExceeded);
  expect(budget.requests).toBe(10);
});

test("finishing an event cannot unlock extra requests for the next event", () => {
  const budget = new HistoryReadBudget();
  const first = {};
  const second = {};
  budget.beginRequest(first);
  budget.beginRequest(second);
  for (let index = 2; index < 8; index += 1) budget.beginRequest(first);
  budget.beginRequest(first);
  budget.completeFragment(first);
  expect(() => budget.beginRequest(first)).toThrow(HistoryBudgetExceeded);
  expect(() => budget.beginRequest(second)).toThrow(HistoryBudgetExceeded);
  expect(budget.requests).toBe(9);
});

test("waiting is bounded by the original five-second deadline and aborts an uncooperative operation", async () => {
  vi.useFakeTimers();
  const budget = new HistoryReadBudget();
  await vi.advanceTimersByTimeAsync(4_500);
  let signal!: AbortSignal;
  let resolve!: (value: number) => void;
  const operation = vi.fn((value: AbortSignal) => {
    signal = value;
    return new Promise<number>(done => { resolve = done; });
  });
  const result = budget.run(operation);
  const rejection = expect(result).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  await vi.advanceTimersByTimeAsync(499);
  expect(signal.aborted).toBe(false);
  expect(budget.exhausted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await rejection;
  expect(signal.aborted).toBe(true);
  expect(budget.exhausted).toBe(true);
  resolve(42);
  await Promise.resolve();
  await expect(result).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  expect(budget.requests).toBe(0);
  expect(budget.remainingEvents).toBe(320);
  expect(vi.getTimerCount()).toBe(0);
  await expect(budget.run(operation)).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  expect(operation).toHaveBeenCalledTimes(1);
  expect(() => budget.consumeEvents(0)).toThrow(HistoryBudgetExceeded);
});

test("a rounded timer firing just before the clock deadline cannot start another fragment round", async () => {
  vi.useFakeTimers();
  const budget = new HistoryReadBudget();
  const read = vi.fn(async (round: HistoryReadBudget) => {
    if (round !== budget) return "unexpected continuation";
    round.retainFragment({});
    return round.run(() => new Promise<string>(() => {}));
  });
  // 浏览器的定时器按整数毫秒调度，回调触发时 performance.now() 可能还差不到 1ms。
  const now = vi.spyOn(performance, "now").mockReturnValue(0.25);
  try {
    const result = readThroughFragments(budget, read);
    now.mockReturnValue(4_999.75);
    await Promise.all([
      expect(result).rejects.toBeInstanceOf(HistoryBudgetExceeded),
      vi.advanceTimersByTimeAsync(5_000),
    ]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(budget.exhausted).toBe(true);
  } finally { now.mockRestore(); }
});

test("checks the deadline even if the timeout callback has not run yet", async () => {
  vi.useFakeTimers();
  const budget = new HistoryReadBudget();
  const result = budget.run(async () => {
    vi.advanceTimersByTime(5_000);
    return "late";
  });
  await expect(result).rejects.toBeInstanceOf(HistoryBudgetExceeded);
  expect(vi.getTimerCount()).toBe(0);
});

test("clears timers on success, rejection and synchronous errors", async () => {
  vi.useFakeTimers();
  const budget = new HistoryReadBudget();
  expect(await budget.run(async () => 1)).toBe(1);
  await expect(budget.run(async () => { throw new Error("async"); })).rejects.toThrow("async");
  await expect(budget.run(() => { throw new Error("sync"); })).rejects.toThrow("sync");
  expect(vi.getTimerCount()).toBe(0);
  expect(budget.requests).toBe(0);
  expect(budget.remainingEvents).toBe(320);
});
