import { useRef } from "react";
import { expect, test, vi } from "vitest";
import { render } from "vitest-browser-react";
import { HistoryReadBudget } from "@/lib/pwa/history-read-budget";
import { CHAT_FOOTER_SPACE_PROPERTY, syncChatFooterSpace } from "@/lib/pwa/chat-footer-space";
import { TIMELINE_GEOMETRY_EVENT } from "@/lib/pwa/timeline-viewport-observers";
import { AUTO_LOAD_EARLIER_THRESHOLD_PX, useAutoLoadEarlier } from "./use-auto-load-earlier";

type Props = Pick<Parameters<typeof useAutoLoadEarlier>[0], "onLoad" | "initialBudget" | "source" | "cachedPreview" | "preserve" | "onLoadLater"> & {
  height?: number;
  viewport?: number;
  cursor?: string;
  loading?: boolean;
};

function Harness({ height = 3000, viewport = 600, loading = false, cursor = "first", ...options }: Props) {
  const listRef = useRef<HTMLDivElement>(null);
  const { manual, preparing, stalled, load } = useAutoLoadEarlier({ listRef, enabled: true, opening: false, loading, cursor, ...options });
  return <div ref={listRef} data-list="" data-preparing={preparing || undefined} style={{ height: viewport, overflowY: "auto" }}>
    {(manual || stalled) && <button onClick={load}>{stalled ? "Retry" : "Continue"}</button>}
    <div data-viewport-row="body" style={{ height }} />
  </div>;
}
const list = () => document.querySelector<HTMLDivElement>("[data-list]")!;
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

test.each([0, 4, 100])("%ipx progress keeps one round bounded and permits new intent at zero", async progress => {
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
  const pages = progress === 100 ? 2 : 1;
  for (let step = 1; step <= pages; step++) {
    await screen.rerender(view(step));
    await frame();
  }
  expect(budgets).toHaveLength(pages);
  expect(new Set(budgets).size).toBe(1);
  expect(budgets[0]!.remainingEvents).toBe(320 - pages * 160);
  for (const top of [8, 4, 0]) {
    list().scrollTop = top;
    await screen.rerender(view(pages));
    await frame();
  }
  expect(screen.getByRole("button").query()).toBeNull();
  expect(budgets).toHaveLength(pages);
  key("PageUp");
  await frame();
  expect(budgets).toHaveLength(pages + 1);
  expect(budgets.at(-1)).not.toBe(budgets[0]);
});

test("verified takeover drops unfinished preview input without losing the next gesture", async () => {
  const onLoad = vi.fn();
  const preview = new HistoryReadBudget();
  const verified = new HistoryReadBudget();
  const screen = await render(<Harness preserve onLoad={onLoad} initialBudget={preview} />);
  list().scrollTop = 1800;
  wheel();
  await frame();
  expect(onLoad).not.toHaveBeenCalled();
  await screen.rerender(<Harness onLoad={onLoad} initialBudget={verified} />);
  list().scrollTop = 10;
  await frame();
  expect(onLoad).not.toHaveBeenCalled();
  key("PageUp");
  await frame();
  expect(onLoad).toHaveBeenCalledOnce();
  expect(onLoad.mock.calls[0]![0]).not.toBe(verified);
});

test.each(["intent", "round"])("verified takeover with a shared budget drops the preview %s but accepts fresh input", async pending => {
  const onLoad = vi.fn();
  const initialBudget = new HistoryReadBudget();
  const screen = await render(<Harness preserve cachedPreview {...{ initialBudget, onLoad }} />);
  list().scrollTop = pending === "intent" ? 1800 : 10;
  wheel();
  await frame();
  const previewLoads = pending === "intent" ? 0 : 1;
  expect(onLoad).toHaveBeenCalledTimes(previewLoads);
  // 接管后仍在阅读切片中，保持 preserve，只有预览阶段结束。
  await screen.rerender(<Harness preserve cachedPreview={false} cursor="verified" height={3100} {...{ initialBudget, onLoad }} />);
  list().scrollTop = 10;
  await frame();
  expect(onLoad).toHaveBeenCalledTimes(previewLoads);
  key("PageUp");
  await frame();
  expect(onLoad).toHaveBeenCalledTimes(previewLoads + 1);
  expect(onLoad.mock.calls.at(-1)![0]).not.toBe(initialBudget);
});

test("coalesces wheel bursts, a single pull and key repeats at zero and ignores release bounce", async () => {
  const onLoad = vi.fn((budget: HistoryReadBudget) => budget.consumeEvents(320));
  const view = (page: number) => <Harness onLoad={onLoad} cursor={`page-${page}`} />;
  const screen = await render(view(0));
  for (let i = 0; i < 5; i++) wheel();
  await frame();
  await screen.rerender(view(1));
  await frame();
  expect(onLoad).toHaveBeenCalledTimes(1);
  await new Promise(resolve => setTimeout(resolve, 220));
  wheel();
  await frame();
  await screen.rerender(view(2));
  await frame();
  expect(onLoad).toHaveBeenCalledTimes(2);
  for (const round of [3, 4]) {
    touch("touchstart", 12);
    touch("touchmove", 40);
    await frame();
    await screen.rerender(view(round));
    await frame();
    touch("touchmove", 60);
    touch("touchend");
    // 模拟 WebKit 松手后回到 0 的滚动事件，Chromium 本身会把负值钳到 0。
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
    await screen.rerender(view(round));
    await frame();
    key("ArrowUp", true);
    await frame();
    expect(onLoad).toHaveBeenCalledTimes(round);
  }
});

test("footer padding updates the short-list entry without a ResizeObserver loop or a new request", async () => {
  const onLoad = vi.fn();
  const screen = await render(<Harness preserve height={460} onLoad={onLoad} />);
  const container = list();
  const row = container.querySelector<HTMLElement>("[data-viewport-row]")!;
  const button = screen.getByRole("button", { name: "Continue" });
  const errors: string[] = [];
  const record = (event: ErrorEvent) => { if (event.message.includes("ResizeObserver")) errors.push(event.message); };
  const footer = document.createElement("div");
  footer.className = "pwa-chat-footer";
  footer.style.height = "60px";
  container.after(footer);
  container.style.boxSizing = "border-box";
  container.style.paddingBottom = `var(${CHAT_FOOTER_SPACE_PROPERTY}, 0px)`;
  container.style.paddingTop = "var(--pwa-top-notices-space, 0px)";
  // 与视口协调器同序：原生观察器在输入区变化的同一轮内写回列表留白。
  const observer = new ResizeObserver(() => syncChatFooterSpace(container, footer));
  window.addEventListener("error", record);
  try {
    observer.observe(footer, { box: "border-box" });
    await expect.poll(() => getComputedStyle(container).paddingBottom).toBe("60px");
    await expect.element(button).toBeVisible();
    footer.style.height = "190px";
    await expect.poll(() => getComputedStyle(container).paddingBottom).toBe("190px");
    await expect.element(button).not.toBeInTheDocument();
    footer.style.height = "60px";
    await expect.element(button).toBeVisible();
    container.parentElement!.style.setProperty("--pwa-top-notices-space", "130px");
    container.dispatchEvent(new Event(TIMELINE_GEOMETRY_EVENT));
    await expect.element(button).not.toBeInTheDocument();
    container.parentElement!.style.removeProperty("--pwa-top-notices-space");
    container.dispatchEvent(new Event(TIMELINE_GEOMETRY_EVENT));
    await expect.element(button).toBeVisible();
    row.style.height = "700px";
    await expect.element(button).not.toBeInTheDocument();
    row.style.height = "460px";
    await expect.element(button).toBeVisible();
    container.style.height = "400px";
    await expect.element(button).not.toBeInTheDocument();
    await frame();
    expect(errors).toEqual([]);
    expect(onLoad).not.toHaveBeenCalled();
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
  await screen.rerender(<Harness onLoad={onLoad} loading />);
  await screen.rerender(<Harness onLoad={onLoad} />);
  await expect.element(screen.getByRole("button", { name: "Retry" })).toBeVisible();
  key("PageUp");
  await frame();
  expect(onLoad).toHaveBeenCalledTimes(3);
});

test("only the initial round fills through collapsed and tiny pages up to a screen and a half", async () => {
  const initialBudget = new HistoryReadBudget();
  initialBudget.consumeEvents(30);
  const onLoad = vi.fn((budget: HistoryReadBudget) => budget.consumeEvents(60));
  const view = (height: number, cursor: string) => <Harness {...{ height, cursor, onLoad, initialBudget }} />;
  const screen = await render(view(40, "a"));
  for (const [height, cursor] of [[40, "b"], [44, "c"], [899, "d"]] as const) {
    await screen.rerender(view(height, cursor));
    expect(list().hasAttribute("data-preparing")).toBe(true);
  }
  await screen.rerender(view(900, "e"));
  expect(list().hasAttribute("data-preparing")).toBe(false);
  expect(onLoad).toHaveBeenCalledTimes(4);
  expect(onLoad.mock.calls.every(([budget]) => budget === initialBudget)).toBe(true);
  expect(initialBudget.remainingEvents).toBe(50);
  wheel();
  await frame();
  expect(onLoad).toHaveBeenCalledTimes(5);
  expect(onLoad.mock.calls[4]![0]).not.toBe(initialBudget);
});

test("unchanged cursor offers retry and source switches discard stale requests and preparation", async () => {
  const onLoad = vi.fn();
  const view = (source: string, loading = false, preserve = false) => <Harness height={40} {...{ source, loading, preserve, onLoad }} />;
  const screen = await render(view("A"));
  expect(list().hasAttribute("data-preparing")).toBe(true);
  await screen.rerender(view("A", true));
  await screen.rerender(view("A"));
  expect(list().hasAttribute("data-preparing")).toBe(false);
  await screen.getByRole("button", { name: "Retry" }).click();
  expect(onLoad).toHaveBeenCalledTimes(2);
  await screen.rerender(view("B", true));
  expect(screen.getByRole("button").query()).toBeNull();
  await screen.rerender(view("B"));
  expect(list().hasAttribute("data-preparing")).toBe(true);
  await screen.rerender(view("C", true, true));
  expect(list().hasAttribute("data-preparing")).toBe(false);
  expect(onLoad).toHaveBeenCalledTimes(3);
});

test("the deadline includes time spent before mount and while waiting, and a short page can continue", async () => {
  const now = performance.now();
  const clock = vi.spyOn(performance, "now").mockReturnValue(now - 4700);
  const initialBudget = new HistoryReadBudget();
  clock.mockRestore();
  const onLoad = vi.fn();
  const view = (loading: boolean) => <Harness height={20} {...{ loading, onLoad, initialBudget }} />;
  const screen = await render(view(false));
  await screen.rerender(view(true));
  expect(list().hasAttribute("data-preparing")).toBe(true);
  await expect.poll(() => list().hasAttribute("data-preparing"), { timeout: 1000 }).toBe(false);
  await screen.rerender(view(false));
  await screen.getByRole("button", { name: "Continue" }).click();
  expect(onLoad).toHaveBeenCalledTimes(2);
  expect(onLoad.mock.calls[1]![0]).not.toBe(initialBudget);
});
