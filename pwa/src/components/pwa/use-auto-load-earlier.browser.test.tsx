import { useCallback, useRef } from "react";
import { expect, test, vi } from "vitest";
import { render } from "vitest-browser-react";
import { renderPwa } from "@/test/browser/render";
import { AUTO_LOAD_EARLIER_THRESHOLD_PX, useAutoLoadEarlier } from "./use-auto-load-earlier";

type Geometry = { clientHeight: number; scrollTop: number; scrollHeight: number };

/** 在节点挂载时就固定几何，挂载后首帧的判断即读取这组数值。 */
function AutoLoadHarness({ geometry, nearTop, onLoad, cursor = "first", loading = false, source = "A" }: { geometry: Geometry; nearTop: boolean; onLoad: () => void; cursor?: string; loading?: boolean; source?: string }) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const attach = useCallback((list: HTMLDivElement | null) => {
    if (list) Object.defineProperties(list, {
      clientHeight: { configurable: true, value: geometry.clientHeight },
      scrollHeight: { configurable: true, value: geometry.scrollHeight },
      scrollTop: { configurable: true, writable: true, value: geometry.scrollTop },
    });
    listRef.current = list;
  }, [geometry]);
  const { manual, preparing, load } = useAutoLoadEarlier({ listRef, enabled: true, loading, nearTop, cursor, source, onLoad });
  return <div ref={attach} data-preparing={preparing || undefined}>{manual && <button onClick={load}>Continue</button>}</div>;
}

async function loadsAt(clientHeight: number, scrollTop: number, { nearTop = true, scrollHeight = clientHeight * 10 } = {}): Promise<boolean> {
  const onLoad = vi.fn();
  const screen = await renderPwa(<AutoLoadHarness geometry={{ clientHeight, scrollTop, scrollHeight }} nearTop={nearTop} onLoad={onLoad} />);
  try {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return onLoad.mock.calls.length > 0;
  } finally { await screen.unmount(); }
}

test.each([0, 4, 100])("%ipx height progress: tiny scrolls and rerenders cannot bypass the budget or trap the reader", async progress => {
  const onLoad = vi.fn();
  const view = (step: number, scrollTop: number) => <AutoLoadHarness nearTop onLoad={onLoad} cursor={`c${step}`}
    geometry={{ clientHeight: 600, scrollHeight: 3000 + step * progress, scrollTop }} />;
  const screen = await render(view(0, 8));
  try {
    await expect.poll(() => onLoad.mock.calls.length).toBe(1);
    const pages = progress === 100 ? 2 : 1;
    for (let i = 1; i <= 4; i++) {
      await screen.rerender(view(Math.min(i, pages), 8 - i * 2));
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
    await expect.element(screen.getByRole("button")).toBeVisible();
    expect(onLoad).toHaveBeenCalledTimes(pages);
    await screen.getByRole("button").click();
    expect(onLoad).toHaveBeenCalledTimes(pages + 1);
    await screen.rerender(view(pages + 1, 1600));
    await new Promise(resolve => requestAnimationFrame(resolve));
    await screen.rerender(view(pages + 1, 450));
    await expect.poll(() => onLoad.mock.calls.length).toBe(pages + 2);
  } finally { await screen.unmount(); }
});

test("an unchanged cursor ends preparation immediately; changing sources resets both the fallback and the reveal timer", async () => {
  const onLoad = vi.fn();
  const view = (source: string, loading: boolean) => <AutoLoadHarness geometry={{ clientHeight: 600, scrollHeight: 600, scrollTop: 0 }} nearTop={false} {...{ source, loading, onLoad }} />;
  const screen = await render(view("A", false));
  try {
    const hidden = () => document.querySelector("[data-preparing]");
    expect(hidden()).not.toBeNull();
    await screen.rerender(view("A", true));
    await screen.rerender(view("A", false));
    expect(hidden()).toBeNull();
    expect(screen.getByRole("button").query()).not.toBeNull();
    await screen.rerender(view("B", true));
    expect(screen.getByRole("button").query()).toBeNull();
    await screen.rerender(view("B", false));
    expect(hidden()).not.toBeNull();
    await screen.rerender(view("C", true));
    expect(hidden()).toBeNull();
    expect(onLoad).toHaveBeenCalledTimes(2);
  } finally { await screen.unmount(); }
});

test("the first deliberate scroll after a short initial fill gets its own budget inside the two-screen threshold", async () => {
  const onLoad = vi.fn();
  const view = (height: number, cursor: string, nearTop = false) => <AutoLoadHarness geometry={{ clientHeight: 600, scrollHeight: height, scrollTop: height - 600 - (nearTop ? 20 : 0) }} {...{ nearTop, onLoad, cursor }} />;
  const screen = await render(view(600, "last"));
  try {
    expect(onLoad).toHaveBeenCalledTimes(1);
    await screen.rerender(view(1200, "middle"));
    await new Promise(resolve => setTimeout(resolve, 1550));
    expect(onLoad).toHaveBeenCalledTimes(1);
    await screen.rerender(view(1200, "middle", true));
    await expect.poll(() => onLoad.mock.calls.length).toBe(2);
  } finally { await screen.unmount(); }
});

test("slow fill reveals the available content and does not chain requests after the time budget", async () => {
  const onLoad = vi.fn();
  const view = (loading: boolean, cursor: string, height: number) => <AutoLoadHarness geometry={{ clientHeight: 600, scrollHeight: height, scrollTop: 0 }} nearTop={height > 600} {...{ onLoad, loading, cursor }} />;
  const screen = await render(view(false, "first", 600));
  try {
    await screen.rerender(view(true, "first", 600));
    await expect.poll(() => document.querySelector("[data-preparing]"), { timeout: 1000 }).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 1550));
    await screen.rerender(view(false, "next", 900));
    await expect.element(screen.getByRole("button")).toBeVisible();
    expect(onLoad).toHaveBeenCalledTimes(1);
  } finally { await screen.unmount(); }
});

test("loads earlier records two screens before the top on tall viewports", async () => {
  expect(await loadsAt(600, 1200)).toBe(true);
  expect(await loadsAt(600, 1201)).toBe(false);
});

test("keeps the minimum distance on short viewports", async () => {
  expect(await loadsAt(100, AUTO_LOAD_EARLIER_THRESHOLD_PX)).toBe(true);
  expect(await loadsAt(100, AUTO_LOAD_EARLIER_THRESHOLD_PX + 1)).toBe(false);
});

test("while following the latest output only a list shorter than one screen is filled", async () => {
  expect(await loadsAt(600, 0, { nearTop: false })).toBe(false);
  expect(await loadsAt(600, 0, { nearTop: false, scrollHeight: 600 })).toBe(true);
});
