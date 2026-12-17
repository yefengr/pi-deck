import { useRef } from "react";
import { expect, test, vi } from "vitest";
import { render } from "vitest-browser-react";
import { HistoryReadBudget } from "@/lib/pwa/history-read-budget";
import { CHAT_FOOTER_SPACE_PROPERTY, syncChatFooterSpace } from "@/lib/pwa/chat-footer-space";
import { TIMELINE_GEOMETRY_EVENT } from "@/lib/pwa/timeline-viewport-observers";
import { AUTO_LOAD_EARLIER_THRESHOLD_PX, EARLIER_RETRY_INTERVAL_MS, useAutoLoadEarlier } from "./use-auto-load-earlier";

type Props = Partial<Omit<Parameters<typeof useAutoLoadEarlier>[0], "listRef">> & {
  onLoad: (budget: HistoryReadBudget) => void;
  height?: number;
  viewport?: number;
};
function Harness({ height = 3000, viewport = 600, ...options }: Props) {
  const listRef = useRef<HTMLDivElement>(null);
  const state = useAutoLoadEarlier({ listRef, enabled: true, opening: false, loading: false, cursor: "first", ...options });
  return <div ref={listRef} data-list="" data-failed={state.failed || undefined} data-preparing={state.preparing || undefined} style={{ height: viewport, overflowY: "auto" }}>
    <div data-viewport-row="body" style={{ height }} />
  </div>;
}
const list = () => document.querySelector<HTMLDivElement>("[data-list]")!;
const preparing = () => list().hasAttribute("data-preparing");
const failed = () => list().hasAttribute("data-failed");
const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
const wheel = (deltaY = -120) => list().dispatchEvent(new WheelEvent("wheel", { deltaY }));
const key = (key: string, repeat = false) => list().dispatchEvent(new KeyboardEvent("keydown", { key, repeat }));
const touch = (type: string, clientY?: number) => list().dispatchEvent(new TouchEvent(type, {
  touches: clientY === undefined ? [] : [new Touch({ identifier: 1, target: list(), clientY })],
}));

test.each([[600, 1200], [100, AUTO_LOAD_EARLIER_THRESHOLD_PX]])("requires upward intent within the threshold at %ipx", async (viewport, threshold) => {
  const onLoad = vi.fn();
  await render(<Harness {...{ viewport, onLoad }} />);
  list().scrollTop = threshold + 1;
  wheel();
  await frame();
  expect(onLoad).not.toHaveBeenCalled();
  list().scrollTop = threshold;
  await frame();
  expect(onLoad).toHaveBeenCalledOnce();
});

test("a desktop scrollbar drag can enter the prefetch zone without a wheel or key event", async () => {
  const onLoad = vi.fn();
  await render(<Harness onLoad={onLoad} />);
  const el = list();
  const pointer = (type: string) => new PointerEvent(type, { pointerType: "mouse", pointerId: 7, bubbles: true });
  el.scrollTop = 1800;
  await frame();
  el.dispatchEvent(pointer("pointerdown"));
  el.scrollTop = 1500;
  await frame();
  expect(onLoad).not.toHaveBeenCalled();
  el.scrollTop = 800;
  await frame();
  el.scrollTop = 0;
  window.dispatchEvent(pointer("pointerup"));
  await frame();
  expect(onLoad).toHaveBeenCalledOnce();
});

test("downward dragging, clicks and scroll writes after release or cancellation do not load history", async () => {
  const onLoad = vi.fn();
  await render(<Harness onLoad={onLoad} />);
  const el = list();
  for (const end of ["pointerup", "pointercancel"]) {
    el.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse" }));
    el.scrollTop = 600;
    await frame();
    window.dispatchEvent(new PointerEvent(end, { pointerType: "mouse" }));
    el.scrollTop = 0;
    await frame();
  }
  expect(onLoad).not.toHaveBeenCalled();
});

test.each([0, 4, 100])("%ipx progress shares a bounded round, renews automatically and stops once the reader is clear of the edge", async progress => {
  const budgets: HistoryReadBudget[] = [];
  const onLoad = (budget: HistoryReadBudget) => { budgets.push(budget); budget.consumeEvents(160); };
  const view = (step: number) => <Harness onLoad={onLoad} cursor={`c${step}`} height={3000 + step * progress} />;
  const screen = await render(view(0));
  await frame();
  expect(budgets).toHaveLength(0);
  list().scrollTop = 2200;
  wheel();
  list().scrollTop = 0;
  await frame();
  expect(budgets).toHaveLength(1);
  for (let step = 1; step <= 2; step++) {
    await screen.rerender(view(step));
    await expect.poll(() => budgets.length).toBe(step + 1);
  }
  expect(budgets[0]).toBe(budgets[1]);
  expect(budgets[0]!.remainingEvents).toBe(0);
  expect(budgets[2]).not.toBe(budgets[0]);
  list().scrollTop = 1600;
  await screen.rerender(view(3));
  await frame();
  for (const top of [8, 4, 0]) {
    list().scrollTop = top;
    await screen.rerender(view(3));
    await frame();
  }
  expect(budgets).toHaveLength(3);
  key("PageUp");
  await frame();
  expect(budgets).toHaveLength(4);
  expect(budgets[3]).not.toBe(budgets[2]);
});

test.each(["budget", "intent", "round"])("verified takeover drops stale preview %s but accepts fresh input", async pending => {
  const onLoad = vi.fn();
  const initialBudget = new HistoryReadBudget();
  const screen = await render(<Harness preserve cachedPreview {...{ initialBudget, onLoad }} />);
  list().scrollTop = pending === "round" ? 10 : 1800;
  wheel();
  await frame();
  const previewLoads = pending === "round" ? 1 : 0;
  expect(onLoad).toHaveBeenCalledTimes(previewLoads);
  const verified = pending === "budget" ? new HistoryReadBudget() : initialBudget;
  await screen.rerender(<Harness preserve cursor="verified" height={3100} initialBudget={verified} onLoad={onLoad} />);
  list().scrollTop = 10;
  await frame();
  expect(onLoad).toHaveBeenCalledTimes(previewLoads);
  key("PageUp");
  await frame();
  expect(onLoad).toHaveBeenCalledTimes(previewLoads + 1);
  expect(onLoad.mock.calls.at(-1)![0]).not.toBe(verified);
});

test("reversing direction during an in-flight page cancels the next prefetch even near the top", async () => {
  const onLoad = vi.fn();
  const screen = await render(<Harness onLoad={onLoad} />);
  wheel();
  await frame();
  expect(onLoad).toHaveBeenCalledOnce();
  await screen.rerender(<Harness onLoad={onLoad} loading />);
  wheel(80);
  list().scrollTop = 80;
  await screen.rerender(<Harness onLoad={onLoad} cursor="next" />);
  await frame();
  expect(onLoad).toHaveBeenCalledOnce();
});

test("completed fragment progress starts a fresh round without treating the previous source error as a new failure", async () => {
  const first = new HistoryReadBudget();
  const onLoad = vi.fn();
  const screen = await render(<Harness height={100} initialBudget={first} onLoad={onLoad} />);
  for (let index = 0; index < 8; index++) first.beginRequest();
  first.retainFragment({});
  await screen.rerender(<Harness height={100} initialBudget={first} onLoad={onLoad} failed earlierAttempt={1} />);
  await expect.poll(() => onLoad.mock.calls.length, { timeout: EARLIER_RETRY_INTERVAL_MS / 2 }).toBe(2);
  expect(onLoad.mock.calls[1]![0]).not.toBe(first);
  expect(failed()).toBe(false);
  expect(preparing()).toBe(true);
});

test("coalesces a wheel burst, a single pull and key repeats at zero and ignores release bounce", async () => {
  const onLoad = vi.fn();
  await render(<Harness onLoad={onLoad} />);
  for (let i = 0; i < 5; i++) wheel();
  await frame();
  expect(onLoad).toHaveBeenCalledOnce();
  await new Promise(resolve => setTimeout(resolve, 220));
  wheel();
  await frame();
  expect(onLoad).toHaveBeenCalledTimes(2);
  for (const round of [3, 4]) {
    touch("touchstart", 12);
    touch("touchmove", 40);
    await frame();
    touch("touchmove", 60);
    touch("touchend");
    for (const value of [-30, -8, 0]) {
      Object.defineProperty(list(), "scrollTop", { configurable: true, value });
      list().dispatchEvent(new Event("scroll"));
      await frame();
    }
    expect(onLoad).toHaveBeenCalledTimes(round);
  }
  for (const round of [5, 6]) {
    key("ArrowUp");
    await frame();
    key("ArrowUp", true);
    await frame();
    expect(onLoad).toHaveBeenCalledTimes(round);
  }
});

test("footer, notice padding and row resize do not trigger an observer loop or count as readable content", async () => {
  const onLoad = vi.fn();
  const screen = await render(<Harness preserve height={700} onLoad={onLoad} />);
  const container = list();
  const row = container.querySelector<HTMLElement>("[data-viewport-row]")!;
  const errors: string[] = [];
  const record = (event: ErrorEvent) => { if (event.message.includes("ResizeObserver")) errors.push(event.message); };
  const footer = document.createElement("div");
  footer.className = "pwa-chat-footer";
  footer.style.height = "190px";
  container.after(footer);
  container.style.boxSizing = "border-box";
  container.style.paddingBottom = `var(${CHAT_FOOTER_SPACE_PROPERTY}, 0px)`;
  container.style.paddingTop = "var(--pwa-top-notices-space, 0px)";
  const observer = new ResizeObserver(() => syncChatFooterSpace(container, footer));
  window.addEventListener("error", record);
  try {
    observer.observe(footer, { box: "border-box" });
    await expect.poll(() => getComputedStyle(container).paddingBottom).toBe("190px");
    row.style.height = "460px";
    await frame();
    expect(onLoad).not.toHaveBeenCalled();
    container.parentElement!.style.setProperty("--pwa-top-notices-space", "130px");
    container.dispatchEvent(new Event(TIMELINE_GEOMETRY_EVENT));
    footer.style.height = "60px";
    await expect.poll(() => onLoad.mock.calls.length).toBe(1);
    row.style.height = "700px";
    container.style.height = "400px";
    await frame();
    expect(errors).toEqual([]);
    expect(onLoad).toHaveBeenCalledOnce();
  } finally {
    observer.disconnect();
    window.removeEventListener("error", record);
    container.parentElement!.style.removeProperty("--pwa-top-notices-space");
    footer.remove();
    await screen.unmount();
  }
});

test("only fresh input reopens a request that never became busy or advanced its cursor", async () => {
  const onLoad = vi.fn();
  const screen = await render(<Harness onLoad={onLoad} />);
  key("PageUp");
  await frame();
  expect(onLoad).toHaveBeenCalledOnce();
  key("PageUp", true);
  await screen.rerender(<Harness onLoad={onLoad} viewport={550} height={2900} />);
  await frame();
  expect(onLoad).toHaveBeenCalledOnce();
  key("PageUp");
  await frame();
  expect(onLoad).toHaveBeenCalledTimes(2);
  touch("touchstart", 10);
  touch("touchmove", 40);
  await frame();
  touch("touchmove", 65);
  touch("touchend");
  await frame();
  expect(onLoad).toHaveBeenCalledTimes(3);
  expect(new Set(onLoad.mock.calls.map(([budget]) => budget)).size).toBe(3);
});

test("initial round fills through collapsed and tiny pages up to a screen and a half", async () => {
  const initialBudget = new HistoryReadBudget();
  initialBudget.consumeEvents(30);
  const onLoad = vi.fn((budget: HistoryReadBudget) => budget.consumeEvents(60));
  const view = (height: number, cursor: string) => <Harness {...{ height, cursor, onLoad, initialBudget }} />;
  const screen = await render(view(40, "a"));
  for (const [height, cursor] of [[40, "b"], [44, "c"], [899, "d"]] as const) {
    await screen.rerender(view(height, cursor));
    expect(preparing()).toBe(true);
  }
  await screen.rerender(view(900, "e"));
  expect(preparing()).toBe(false);
  expect(onLoad).toHaveBeenCalledTimes(4);
  expect(onLoad.mock.calls.every(([budget]) => budget === initialBudget)).toBe(true);
  expect(initialBudget.remainingEvents).toBe(50);
  wheel();
  await frame();
  expect(onLoad).toHaveBeenCalledTimes(5);
  expect(onLoad.mock.calls[4]![0]).not.toBe(initialBudget);
});

test("a transient error after one screen keeps the initial landing pending and resumes to one and a half", async () => {
  const onLoad = vi.fn();
  const initialBudget = new HistoryReadBudget();
  const screen = await render(<Harness height={700} {...{ initialBudget, onLoad }} />);
  expect(onLoad).toHaveBeenCalledOnce();
  initialBudget.consumeEvents(initialBudget.remainingEvents);
  await screen.rerender(<Harness height={700} earlierAttempt={1} failed {...{ initialBudget, onLoad }} />);
  expect(preparing()).toBe(true);
  await expect.poll(() => onLoad.mock.calls.length).toBe(2);
  expect(onLoad.mock.calls[1]![0]).not.toBe(initialBudget);
  expect(preparing()).toBe(true);
  await screen.rerender(<Harness height={900} earlierAttempt={2} cursor="advanced" {...{ initialBudget, onLoad }} />);
  await frame();
  expect(preparing()).toBe(false);
  expect(failed()).toBe(false);
  expect(onLoad).toHaveBeenCalledTimes(2);
});

test.each([true, false])("repeat cursor with failure=%s stops after three retries, then fresh input and source changes reset it", async error => {
  const onLoad = vi.fn();
  const view = (source: string, earlierAttempt: number, enabled = true) => <Harness height={40} failed={error && earlierAttempt > 0} {...{ source, earlierAttempt, enabled, onLoad }} />;
  const screen = await render(view("A", 0));
  expect(preparing()).toBe(true);
  for (let i = 1; i <= 4; i++) {
    await screen.rerender(view("A", i));
    expect(onLoad).toHaveBeenCalledTimes(i);
    expect(failed()).toBe(i === 4);
    if (i < 4) await expect.poll(() => onLoad.mock.calls.length).toBe(i + 1);
  }
  expect(preparing()).toBe(false);
  key("PageUp", true);
  await new Promise(resolve => setTimeout(resolve, EARLIER_RETRY_INTERVAL_MS + 40));
  expect(onLoad).toHaveBeenCalledTimes(4);
  key("PageUp");
  await frame();
  expect(onLoad).toHaveBeenCalledTimes(5);
  await screen.rerender(view("A", 5));
  await screen.rerender(view("A", 5, false));
  await new Promise(resolve => setTimeout(resolve, EARLIER_RETRY_INTERVAL_MS + 40));
  expect(onLoad).toHaveBeenCalledTimes(5);
  await screen.rerender(view("B", 0));
  expect(failed()).toBe(false);
  expect(preparing()).toBe(true);
  expect(onLoad).toHaveBeenCalledTimes(6);
});

test("the deadline includes time before mount and during the read; only a real advance permits an automatic new round", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() - 4700);
  const initialBudget = new HistoryReadBudget();
  clock.mockRestore();
  const onLoad = vi.fn();
  const screen = await render(<Harness height={20} {...{ onLoad, initialBudget }} />);
  await screen.rerender(<Harness height={20} loading {...{ onLoad, initialBudget }} />);
  await new Promise(resolve => setTimeout(resolve, 350));
  expect(preparing()).toBe(true);
  await screen.rerender(<Harness height={20} cursor="progress" {...{ onLoad, initialBudget }} />);
  await expect.poll(() => onLoad.mock.calls.length).toBe(2);
  expect(preparing()).toBe(true);
  expect(onLoad.mock.calls[1]![0]).not.toBe(initialBudget);
});
