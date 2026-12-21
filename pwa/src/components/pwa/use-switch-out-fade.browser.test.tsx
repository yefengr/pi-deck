import { useRef } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, test, vi } from "vitest";
import { renderPwa } from "@/test/browser/render";
import { useSwitchOutFade } from "./use-switch-out-fade";
import { CONTENT_ENTER_OPACITY } from "./use-timeline-enter-fade";

afterEach(() => { vi.useRealTimers(); });

async function renderFade() {
  let fade!: ReturnType<typeof useSwitchOutFade>;
  function Harness() {
    const ref = useRef<HTMLDivElement>(null);
    fade = useSwitchOutFade(ref);
    return <><div ref={ref} className="switch-target">Old session</div><div ref={fade.statusRef}>Old values</div></>;
  }
  const screen = await renderPwa(<Harness />);
  return { screen, fade: () => fade, target: document.querySelector<HTMLElement>(".switch-target")! };
}

test("restores the old content when no switch follows the navigation exit", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { screen, fade, target } = await renderFade();
  try {
    flushSync(() => fade().begin());
    expect(fade().switching).toBe(true);
    expect(fade().isSwitchPending()).toBe(true);
    expect(target.getAnimations()).toHaveLength(1);
    const outgoing = target.getAnimations()[0]!;
    const status = fade().statusRef.current!;
    const statusOut = status.getAnimations()[0]!;
    expect(statusOut.effect?.getTiming()).toEqual(outgoing.effect?.getTiming());
    expect((outgoing.effect as KeyframeEffect).getKeyframes().at(-1)?.opacity).toBe(String(CONTENT_ENTER_OPACITY));
    // 拒绝关闭、回弹或没有真正切换时，从当前透明度恢复，不先闪成全亮。
    outgoing.finish();
    statusOut.finish();
    flushSync(() => vi.advanceTimersByTime(2000));
    expect(fade().switching).toBe(false);
    expect(fade().isSwitchPending()).toBe(false);
    const recovery = target.getAnimations()[0]!;
    expect(recovery).not.toBe(outgoing);
    expect(status.getAnimations()[0]?.effect?.getTiming()).toEqual(recovery.effect?.getTiming());
    expect((recovery.effect as KeyframeEffect).getKeyframes().map(frame => frame.opacity)).toEqual([String(CONTENT_ENTER_OPACITY), "1"]);
    recovery.finish();
    expect(getComputedStyle(target).opacity).toBe("1");

    fade().begin();
    fade().begin();
    expect(target.getAnimations()).toHaveLength(1);
    fade().settle();
    expect(target.getAnimations()).toHaveLength(0);
    expect(status.getAnimations()).toHaveLength(0);
  } finally { await screen.unmount(); }
});

test("an entry without a navigation exit fades out first, while a navigation fade switches at once", async () => {
  const { screen, fade, target } = await renderFade();
  try {
    const switched: string[] = [];
    fade().run(() => switched.push("desktop"));
    expect(switched).toEqual([]);
    expect(target.getAnimations()).toHaveLength(1);
    await target.getAnimations()[0]!.finished;
    await expect.poll(() => switched).toEqual(["desktop"]);
    fade().settle();

    fade().begin();
    fade().run(() => switched.push("mobile"));
    expect(switched).toEqual(["desktop", "mobile"]);
    fade().settle();

    // 淡出期间改选只换回调，保留同一条 WAAPI 动画和它已经走过的时间。
    target.style.opacity = "0.6";
    fade().run(() => switched.push("first"));
    const outgoing = target.getAnimations()[0]!;
    expect((outgoing.effect as KeyframeEffect).getKeyframes().map(({ opacity }) => opacity)).toEqual(["0.6", String(CONTENT_ENTER_OPACITY)]);
    outgoing.pause();
    outgoing.currentTime = 10;
    fade().run(() => switched.push("second"));
    expect(switched).toEqual(["desktop", "mobile"]);
    expect(target.getAnimations()).toEqual([outgoing]);
    expect(outgoing.currentTime).toBe(10);
    outgoing.finish();
    await expect.poll(() => switched).toEqual(["desktop", "mobile", "second"]);
    fade().settle();

    fade().run(() => switched.push("cancelled"));
    const rejected = target.getAnimations()[0]!.finished;
    fade().settle();
    fade().run(() => switched.push("latest"));
    await expect(rejected).rejects.toMatchObject({ name: "AbortError" });
    expect(fade().isSwitchPending()).toBe(true);
    expect(switched).toEqual(["desktop", "mobile", "second"]);
    target.getAnimations()[0]!.finish();
    await expect.poll(() => switched).toEqual(["desktop", "mobile", "second", "latest"]);
    fade().settle();
    expect(target.getAnimations()).toHaveLength(0);
  } finally { await screen.unmount(); }
});

test("without WAAPI only the drawer delay holds the pending switch", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { screen, fade, target } = await renderFade();
  try {
    Object.defineProperty(target, "animate", { value: undefined });
    const desktop = vi.fn();
    fade().run(desktop);
    expect(desktop).toHaveBeenCalledOnce();
    expect(fade().isSwitchPending()).toBe(false);

    flushSync(() => {
      fade().begin();
      expect(fade().isSwitchPending()).toBe(true);
    });
    expect(fade().switching).toBe(true);
    const mobile = vi.fn();
    fade().run(mobile);
    expect(mobile).toHaveBeenCalledOnce();
    expect(fade().isSwitchPending()).toBe(true);
    flushSync(() => fade().settle());
    expect(fade().switching).toBe(false);
    expect(fade().isSwitchPending()).toBe(false);

    flushSync(() => fade().begin());
    flushSync(() => vi.advanceTimersByTime(2000));
    expect(fade().switching).toBe(false);
    expect(fade().isSwitchPending()).toBe(false);
  } finally { await screen.unmount(); }
});

test("a finished fade that does not commit cannot swallow the next selection", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { screen, fade, target } = await renderFade();
  try {
    const noChange = vi.fn();
    fade().run(noChange);
    const outgoing = target.getAnimations()[0]!;
    outgoing.finish();
    await outgoing.finished;
    expect(noChange).toHaveBeenCalledOnce();
    // 目标选择返回但不改变视图，例如同一槽位的发现行换代。
    const newTarget = vi.fn();
    fade().run(newTarget);
    expect(newTarget).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(500);
    const recovery = target.getAnimations()[0]!;
    expect(recovery).not.toBe(outgoing);
    recovery.finish();
    expect(getComputedStyle(target).opacity).toBe("1");
  } finally { await screen.unmount(); }
});
