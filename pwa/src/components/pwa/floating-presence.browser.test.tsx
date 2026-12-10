import { useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, test, vi } from "vitest";
import { cdp } from "vitest/browser";
import { renderPwa } from "@/test/browser/render";
import { readPwaMotionDuration } from "@/lib/ui/motion-duration";
import { PwaMessageActions, PwaStatusError } from "./pwa-app-actions";
import { ComposerHint } from "./composer-hint";
import type { OperationHint } from "@/lib/pwa/operation-feedback";

type ActionsState = { latest: boolean; retry: boolean; unread: number };

let setActions!: (state: ActionsState) => void;
function Actions({ onLatest }: { onLatest: () => void }) {
  const [state, setState] = useState<ActionsState>({ latest: false, retry: false, unread: 0 });
  useLayoutEffect(() => { setActions = setState; }, []);
  return <div style={{ position: "relative", marginTop: 200 }}><PwaMessageActions show={state.latest || state.retry} showRetry={state.retry} showLatest={state.latest} unreadOutput={state.unread} onRetry={() => {}} onLatest={onLatest} /></div>;
}

afterEach(async () => { await cdp().send("Emulation.setEmulatedMedia", { features: [] }); });

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const latestWrapper = () => document.querySelector<HTMLElement>(".pwa-message-action:has(button svg.lucide-arrow-down-to-line)");
const opacity = (element: Element) => Number(getComputedStyle(element).opacity);
const fadeMs = () => readPwaMotionDuration("--pwa-duration-fade");
/** 指针命中测试：inert 元素不接收用户点击（脚本调用 click() 不受 inert 限制，不能用来验证）。 */
function hitsInside(element: Element): boolean {
  const rect = element.getBoundingClientRect();
  const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
  return hit !== null && element.contains(hit);
}

test("Latest fades and rises in, then fades out without accepting clicks before it is removed", async () => {
  const onLatest = vi.fn();
  const screen = await renderPwa(<Actions onLatest={onLatest} />);
  try {
    flushSync(() => setActions({ latest: true, retry: false, unread: 0 }));
    const wrapper = latestWrapper()!;
    await frame();
    // 出现从透明与下方开始过渡，而不是直接显示。
    expect(opacity(wrapper)).toBeLessThan(1);
    expect(getComputedStyle(wrapper).transform).not.toBe("none");
    await expect.poll(() => opacity(wrapper)).toBe(1);
    await expect.poll(() => getComputedStyle(wrapper).transform).toMatch(/^(none|matrix\(1, 0, 0, 1, 0, 0\))$/);
    expect(hitsInside(wrapper)).toBe(true);

    flushSync(() => setActions({ latest: false, retry: false, unread: 0 }));
    expect(latestWrapper()).toBe(wrapper);
    expect(wrapper.dataset.presence).toBe("leaving");
    expect(wrapper.inert).toBe(true);
    expect(wrapper.getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByRole("button", { name: "Latest" }).query()).toBeNull();
    expect(hitsInside(wrapper)).toBe(false);
    await expect.poll(() => latestWrapper(), { timeout: fadeMs() + 1000 }).toBeNull();
    expect(document.querySelector(".pwa-message-actions")).toBeNull();
  } finally { await screen.unmount(); }
});

test("a reappearing entry reverses from where it is, and the unread count stays put while it fades", async () => {
  const screen = await renderPwa(<Actions onLatest={() => {}} />);
  try {
    flushSync(() => setActions({ latest: true, retry: false, unread: 3 }));
    const wrapper = latestWrapper()!;
    await expect.poll(() => opacity(wrapper)).toBe(1);

    flushSync(() => setActions({ latest: false, retry: false, unread: 0 }));
    expect(wrapper.textContent).toBe("3 new output");
    await frame();
    flushSync(() => setActions({ latest: true, retry: false, unread: 0 }));
    // 同一个节点直接反向，不卸载重来；文字原位更新。
    expect(latestWrapper()).toBe(wrapper);
    expect(wrapper.dataset.presence).toBeUndefined();
    expect(wrapper.inert).toBe(false);
    expect(wrapper.textContent).toBe("Latest");
    await new Promise((resolve) => setTimeout(resolve, fadeMs() + 100));
    expect(latestWrapper()).toBe(wrapper);
    await expect.poll(() => opacity(wrapper)).toBe(1);
  } finally { await screen.unmount(); }
});

test("Retry enters on its own without replaying Latest", async () => {
  const screen = await renderPwa(<Actions onLatest={() => {}} />);
  try {
    flushSync(() => setActions({ latest: true, retry: false, unread: 0 }));
    const wrapper = latestWrapper()!;
    await expect.poll(() => opacity(wrapper)).toBe(1);
    flushSync(() => setActions({ latest: true, retry: true, unread: 0 }));
    expect(latestWrapper()).toBe(wrapper);
    await frame();
    expect(opacity(wrapper)).toBe(1);
    const retry = screen.getByRole("button", { name: "Try again" }).element().parentElement!;
    expect(opacity(retry)).toBeLessThan(1);
  } finally { await screen.unmount(); }
});

let setHint!: (hint: OperationHint | null) => void;
const RETRYING_HINT: OperationHint = { text: "Can't reach Relay. Retrying automatically…", tone: "neutral", busy: true, action: { label: "Retry now", onAction: () => {} } };
function ConnectionHint({ initial = RETRYING_HINT, instant = false }: { initial?: OperationHint; instant?: boolean }) {
  const [hint, setState] = useState<OperationHint | null>(initial);
  useLayoutEffect(() => { setHint = setState; }, []);
  return <div className="pwa-root"><div className="pwa-composer-card"><ComposerHint hint={hint} instant={instant} /></div></div>;
}

// 连接问题已移入输入框提示行（ADR-20261105）：恢复后提示行收拢并淡出，期间保留断线时的文字与操作外观，但不可再操作。
test("the connection hint keeps its reconnecting text while it collapses after recovery", async () => {
  const screen = await renderPwa(<ConnectionHint />);
  try {
    const line = document.querySelector<HTMLElement>(".pwa-composer-hint-line")!;
    await expect.poll(() => opacity(line)).toBe(1);
    flushSync(() => setHint(null));
    expect(document.querySelector(".pwa-composer-hint-line")).toBe(line);
    expect(line.textContent).toContain("Can't reach Relay. Retrying automatically…");
    expect(line.dataset.presence).toBe("leaving");
    expect(line.closest<HTMLElement>(".pwa-composer-hint-slot")!.inert).toBe(true);
    expect(line.querySelector(".pwa-composer-hint-action")).toBeNull();
    await expect.poll(() => document.querySelector(".pwa-composer-hint-line"), { timeout: 2000 }).toBeNull();
  } finally { await screen.unmount(); }
});

const liveHint = () => document.querySelector<HTMLElement>(".pwa-composer-hint")!;
const retiringHints = () => Array.from(document.querySelectorAll<HTMLElement>(".pwa-composer-hint-visual"));
const hintPart = (row: Element, part: "text" | "icon" | "action") => row.querySelector(`[data-hint-part="${part}"]`)!;
function pauseFadesAt(row: Element, fraction: number) {
  for (const animation of row.getAnimations({ subtree: true })) {
    if (!(animation.effect instanceof KeyframeEffect) || !animation.effect.getKeyframes().some(frame => "opacity" in frame)) continue;
    animation.pause();
    animation.currentTime = fadeMs() * fraction;
  }
}

test.each(["no-preference", "reduce"])("replaces the hint on the same line with an inert visual-only copy (%s)", async preference => {
  await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: preference }] });
  const retry = vi.fn();
  const initial = { ...RETRYING_HINT, transitionKey: "connection:auto-retry", action: { label: "Retry now", onAction: retry } };
  const screen = await renderPwa(<ConnectionHint initial={initial} />);
  try {
    const line = liveHint();
    await expect.poll(() => opacity(line)).toBe(1);
    const height = line.closest(".pwa-composer-card")!.getBoundingClientRect().height;
    flushSync(() => setHint({ text: "Waiting for network", tone: "neutral", busy: false, transitionKey: "connection:network" }));
    expect(liveHint()).toBe(line);
    expect(screen.getByRole("status").element().textContent).toBe("Waiting for network");
    expect(line.closest(".pwa-composer-card")!.getBoundingClientRect().height).toBe(height);
    const [retiring] = retiringHints();
    const layer = retiring.parentElement!;
    expect(layer.inert).toBe(true);
    expect(layer.getAttribute("aria-hidden")).toBe("true");
    expect(retiring.querySelector("button")).toBeNull();
    expect(screen.getByRole("button", { name: "Retry now" }).query()).toBeNull();
    const oldAction = hintPart(retiring, "action");
    expect(oldAction.textContent).toBe("Retry now");
    expect(hitsInside(oldAction)).toBe(false);
    expect(retry).not.toHaveBeenCalled();
    await frame();
    expect(opacity(hintPart(line, "text"))).toBeLessThan(1);
    expect(opacity(hintPart(retiring, "icon"))).toBeGreaterThan(0);
    expect(opacity(oldAction)).toBe(opacity(hintPart(retiring, "text")));
    expect(getComputedStyle(hintPart(line, "text")).transform).toBe("none");
    await expect.poll(retiringHints).toEqual([]);
    expect(opacity(hintPart(line, "text"))).toBe(1);
    expect(line.closest(".pwa-composer-card")!.getBoundingClientRect().height).toBe(height);
  } finally { await screen.unmount(); }
});

test.each([undefined, "agent-retry:cancelable"])("updates a countdown and its live callback without replaying a state (%s)", async transitionKey => {
  const oldCallback = vi.fn();
  const currentCallback = vi.fn();
  const initial = { ...RETRYING_HINT, text: "Retry in 3s", transitionKey, action: { label: "Retry now", onAction: oldCallback } };
  const screen = await renderPwa(<ConnectionHint initial={initial} />);
  try {
    const line = liveHint();
    const button = screen.getByRole("button", { name: "Retry now" });
    const element = button.element();
    (element as HTMLElement).focus();
    const text = hintPart(line, "text");
    flushSync(() => setHint({ ...initial, text: "Retry in 2s", action: { label: "Retry now", onAction: currentCallback } }));
    expect(retiringHints()).toEqual([]);
    expect(hintPart(line, "text")).toBe(text);
    expect(text.textContent).toBe("Retry in 2s");
    expect(text.getAnimations()).toEqual([]);
    expect(button.element()).toBe(element);
    expect(document.activeElement).toBe(element);
    await button.click();
    expect(oldCallback).not.toHaveBeenCalled();
    expect(currentCallback).toHaveBeenCalledOnce();
  } finally { await screen.unmount(); }
});

test("rapid replacement picks up the current opacity and removes stale visuals before collapsing", async () => {
  const initial = { ...RETRYING_HINT, transitionKey: "connection:auto-retry" };
  const offline = { text: "Waiting for network", tone: "neutral", busy: false, transitionKey: "connection:network" } as const;
  const screen = await renderPwa(<ConnectionHint initial={initial} />);
  try {
    const line = liveHint();
    await expect.poll(() => opacity(line)).toBe(1);
    flushSync(() => setHint(offline));
    const [old] = retiringHints();
    pauseFadesAt(old, 0.25);
    pauseFadesAt(line, 0.25);
    const oldOpacity = opacity(hintPart(old, "text"));
    expect(oldOpacity).toBeGreaterThan(0);
    expect(oldOpacity).toBeLessThan(1);
    flushSync(() => setHint(initial));
    expect(old.isConnected).toBe(false);
    expect(opacity(hintPart(line, "text"))).toBeCloseTo(oldOpacity, 2);
    for (const [index, text] of ["Checking", "Disconnected", "Reconnecting", "Retry available"].entries()) {
      pauseFadesAt(line, 0.25);
      flushSync(() => setHint({ ...offline, text, transitionKey: `test-state:${index}` }));
      expect(retiringHints().length).toBeLessThanOrEqual(2);
    }
    expect(screen.getByRole("status").element().textContent).toBe("Retry available");
    pauseFadesAt(line, 0.25);
    const currentOpacity = opacity(hintPart(line, "text"));
    flushSync(() => setHint(null));
    expect(retiringHints()).toEqual([]);
    expect(screen.getByRole("status").query()).toBeNull();
    expect(hintPart(line, "text").textContent).toBe("Retry available");
    expect(opacity(hintPart(line, "text"))).toBeCloseTo(currentOpacity, 2);
    await expect.poll(() => line.isConnected).toBe(false);
  } finally { await screen.unmount(); }
});

test("a fixed hint skips replacements even when its semantic state changes", async () => {
  const screen = await renderPwa(<ConnectionHint instant />);
  try {
    const line = liveHint();
    flushSync(() => setHint({ text: "Read only", tone: "neutral", busy: false, transitionKey: "read-only" }));
    expect(screen.getByRole("status").element()).toBe(line);
    expect(line.textContent).toBe("Read only");
    expect(retiringHints()).toEqual([]);
    expect(hintPart(line, "text").getAnimations()).toEqual([]);
  } finally { await screen.unmount(); }
});

let setError!: (message: string | null) => void;
function StatusError({ onDismiss }: { onDismiss: () => void }) {
  const [message, setMessage] = useState<string | null>("Could not update local history.");
  useLayoutEffect(() => { setError = setMessage; }, []);
  return <PwaStatusError message={message} onDismiss={() => { onDismiss(); setMessage(null); }} />;
}

test("a dismissed error fades out with its text, and its dismiss button cannot be pressed again", async () => {
  const onDismiss = vi.fn();
  const screen = await renderPwa(<StatusError onDismiss={onDismiss} />);
  try {
    const error = document.querySelector<HTMLElement>(".pwa-status-error")!;
    await expect.poll(() => opacity(error)).toBe(1);
    await screen.getByRole("button", { name: "Dismiss" }).click();
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(document.querySelector(".pwa-status-error")).toBe(error);
    expect(error.textContent).toContain("Could not update local history.");
    expect(error.inert).toBe(true);
    expect(hitsInside(error.querySelector("button")!)).toBe(false);
    await expect.poll(() => document.querySelector(".pwa-status-error"), { timeout: fadeMs() + 1000 }).toBeNull();

    // 新的错误照常出现。
    flushSync(() => setError("Could not update local history."));
    await expect.poll(() => document.querySelector(".pwa-status-error")).not.toBeNull();
  } finally { await screen.unmount(); }
});

// 与 Toast 同族：单行为 Toast 圆角，正文换行后改为 16（ADR-20261105）。
test("a local error card switches between the toast radius and 16 as its text wraps", async () => {
  const screen = await renderPwa(<StatusError onDismiss={() => {}} />);
  const radius = () => getComputedStyle(document.querySelector(".pwa-status-error")!).borderTopLeftRadius;
  try {
    await expect.poll(radius).toBe("22px");
    flushSync(() => setError("Too many queued messages or attachments. Existing messages were kept. Reconnect after the queue gets smaller."));
    await expect.poll(radius).toBe("16px");
    flushSync(() => setError("Could not update local history."));
    await expect.poll(radius).toBe("22px");
  } finally { await screen.unmount(); }
});

test("reduced motion keeps only the fade, without the shift", async () => {
  await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  const screen = await renderPwa(<Actions onLatest={() => {}} />);
  try {
    flushSync(() => setActions({ latest: true, retry: false, unread: 0 }));
    const wrapper = latestWrapper()!;
    await frame();
    expect(getComputedStyle(wrapper).transform).toMatch(/^(none|matrix\(1, 0, 0, 1, 0, 0\))$/);
    expect(opacity(wrapper)).toBeLessThan(1);
    await expect.poll(() => opacity(wrapper)).toBe(1);
    flushSync(() => setActions({ latest: false, retry: false, unread: 0 }));
    await frame();
    expect(getComputedStyle(wrapper).transform).toMatch(/^(none|matrix\(1, 0, 0, 1, 0, 0\))$/);
    await expect.poll(() => latestWrapper(), { timeout: fadeMs() + 1000 }).toBeNull();
  } finally { await screen.unmount(); }
});
