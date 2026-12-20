import { useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, test, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { renderPwa } from "@/test/browser/render";
import { timelineActionHeight } from "@/test/browser/button-height";
import { resetTouch, touch, touchOrigin } from "@/test/browser/swipe";
import { PRESS_ROW_DELAY_MS, PRESS_ROW_SLOP_PX } from "./use-pwa-press-feedback";
import { getLanguageState } from "@/lib/i18n/locale";
import { setLanguagePreference } from "@/lib/i18n";
import { en } from "@/lib/i18n/messages/en";
import type { PresentationEntry, ThinkingEntry, ToolEntry } from "@/lib/pwa/timeline-presentation";
import { ProcessGroup as ProcessGroupView } from "./process-group";
import { processGroups, withProcessExpansion, type ProcessExpansion, type ProcessGroup } from "./process-groups";
import { processGroupState, type ProcessGroupState } from "./process-group-state";
import { observeProcessEntries, timelineActivity } from "./timeline-activity";
import { THINKING_SUMMARY_WINDOW_MS } from "./use-thinking-heading";

// 隔离的合成展示数据，不连接真实会话，也不写入历史或运行状态。
const scope = { session_id: "process-fixture", leaf_id: "leaf", group_id: "run" };
const tool = (key: string, status?: "complete" | "error" | "interrupted", command = `pnpm ${key}`): ToolEntry => ({ kind: "tool", key, value: status === undefined ? {
  ...scope, protocol_version: 2, type: "timeline_partial", kind: "tool", partial_id: key, tool_call_id: key, tool: "bash", args: { command }, status: "running",
} : {
  ...scope, kind: "tool", event_id: key, timestamp: 1, tool_call_id: key, tool: "bash", args: { command }, truncated: false,
  ...(status === "error" ? { status, error: "failed" } : status === "interrupted" ? { status } : { status, result: "done" }),
} });
const thinking = (text = "**Reviewing Pi Deck**\nDetails.", streaming = true): ThinkingEntry => ({ kind: "thinking", key: "thought", groupId: "run", text, streaming });
const body = { kind: "text", key: "answer", groupId: "run", text: "Answer.", streaming: false, interrupted: false } satisfies PresentationEntry;
type Source = {
  entries: readonly PresentationEntry[];
  live: boolean;
  running: boolean;
  ended: boolean;
  choices: ReadonlyMap<string, ProcessExpansion>;
  protectedReading?: boolean;
  supersededByText?: boolean;
};
type Snapshot = Source & {
  groups: readonly ProcessGroup[];
  observed: ReadonlyMap<string, number>;
  expanded: ReadonlyMap<string, boolean>;
  states: ReadonlyMap<string, ProcessGroupState>;
};
function project(previous: Snapshot | undefined, patch: Partial<Source>): Snapshot {
  const source: Source = { entries: [], live: true, running: true, ended: false, choices: new Map(), ...previous, ...patch };
  const groups = processGroups(source.entries, new Set(), previous?.groups);
  const observed = observeProcessEntries(source.entries, previous?.observed ?? new Map());
  const activity = timelineActivity(source.entries, source.live, source.running, () => source.ended);
  const states = new Map(groups.map(group => [group.key, processGroupState(group, {
    entries: source.entries, activity, observed, completion: source.ended ? { status: "complete", timestamp: 2 } : undefined,
    choices: source.choices, previousExpanded: previous?.expanded.get(group.key),
    protectedReading: source.protectedReading, supersededByText: source.supersededByText,
  })]));
  return { ...source, groups, observed, states, expanded: new Map([...states].map(([key, state]) => [key, state.expanded])) };
}

const language = getLanguageState().preference;
const scheme = document.documentElement.getAttribute("data-mantine-color-scheme");
afterEach(async () => {
  setLanguagePreference(language);
  if (scheme === null) document.documentElement.removeAttribute("data-mantine-color-scheme");
  else document.documentElement.setAttribute("data-mantine-color-scheme", scheme);
  document.documentElement.style.removeProperty("--pwa-text-body");
  await resetTouch();
  await cdp().send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", x: innerWidth - 1, y: innerHeight - 1 });
  await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  await page.viewport(1280, 900);
});

async function harness(options: Partial<Source> = {}) {
  setLanguagePreference("en");
  let update!: (patch: Partial<Source>) => void;
  let snapshot!: Snapshot;
  const read = vi.fn();
  const focused = vi.fn();
  const visible = vi.fn();
  function Harness() {
    const [source, setSource] = useState(() => project(undefined, { entries: [thinking(), tool("check")], ...options }));
    snapshot = source;
    update = patch => flushSync(() => setSource(previous => project(previous, patch)));
    const toggle = (key: string, expanded: boolean) => setSource(previous => {
      const group = previous.groups.find(candidate => candidate.key === key)!;
      return project(previous, { choices: withProcessExpansion(previous.choices, group.entries.map(entry => entry.key), expanded) });
    });
    return <div style={{ maxWidth: 720, width: "100%" }}>{source.groups.map(group => <ProcessGroupView key={group.key} group={group} state={source.states.get(group.key)!}
      onToggle={toggle} onRead={read} onFocusWithinChange={focused} onRunningToolsChange={visible} />)}</div>;
  }
  const screen = await renderPwa(<Harness />);
  const root = () => document.querySelector<HTMLElement>(".pwa-process-group")!;
  const head = () => root().querySelector<HTMLElement>(".pwa-process-head")!;
  return { screen, root, head, update, read, focused, visible, snapshot: () => snapshot };
}

async function finish(element: Element) {
  await Promise.allSettled(element.getAnimations({ subtree: true }).filter(animation =>
    Number.isFinite(animation.effect?.getComputedTiming().endTime ?? Infinity)).map(animation => animation.finished));
}
async function openDetails(view: Awaited<ReturnType<typeof harness>>) {
  await page.elementLocator(view.head()).click();
  await expect.poll(() => view.root().querySelector(".pwa-process-details")?.hasAttribute("data-open")).toBe(true);
  await finish(view.root());
}
const rect = (node: Element) => node.getBoundingClientRect();
const round = (value: number) => Math.round(value);
const currentCopy = (head: HTMLElement) => head.querySelector<HTMLElement>(".pwa-process-head-slot > .pwa-process-copy")!;
const currentStatus = (head: HTMLElement) => head.querySelector<HTMLElement>(".pwa-process-head-slot > .pwa-process-status-slot")!;
const outgoing = (node: HTMLElement) => node.nextElementSibling!.firstElementChild as HTMLElement | null;
const opacity = (node: Element) => Number(getComputedStyle(node).opacity);
const expectAligned = (actual: number, expected: number) => expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1);

test("running groups mount as one header with one viewport identity and no entry motion", async () => {
  // 鼠标可能仍停在前一用例的组头位置；先移出，避免把悬停反馈误认成入场动效。
  await cdp().send("Input.dispatchMouseEvent", { type: "mouseMoved", x: innerWidth - 1, y: innerHeight - 1 });
  const view = await harness();
  expect(view.head().matches(":hover")).toBe(false);
  expect(view.head().getAttribute("aria-expanded")).toBe("false");
  expect(view.root().querySelector(".pwa-process-details")).toBeNull();
  expect(view.root().getAnimations({ subtree: true }).filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime ?? Infinity))).toHaveLength(0);
  const headStyle = getComputedStyle(view.head());
  const lineHeight = Number.parseFloat(headStyle.lineHeight);
  expect(rect(view.root()).height).toBeCloseTo(lineHeight, 1);
  expect(rect(view.head()).height).toBeCloseTo(lineHeight, 1);
  expect(headStyle.borderTopWidth).toBe("0px");
  expectAligned(rect(view.head()).top, rect(view.root()).top);
  const key = view.snapshot().groups[0]!.key;
  expect(view.root().dataset.timelineKey).toBe(key);
  expect(view.root().dataset.viewportRow).toBe(key);
  expect(view.visible).toHaveBeenLastCalledWith(key, ["check"]);
  await openDetails(view);
  expect(view.root().querySelectorAll("[data-viewport-row]")).toHaveLength(0);
  expect(view.root().querySelectorAll(".pwa-process-entry")).toHaveLength(2);
  expect(view.root().querySelectorAll(".pwa-thinking-process-row .pwa-text-plain, .pwa-process-entry pre")).toHaveLength(0);
});

function pointerPoint(element: Element) {
  const { x, y } = touchOrigin(element);
  const point = { x, y };
  let frame: Window = window;
  while (frame.frameElement) {
    const bounds = frame.frameElement.getBoundingClientRect();
    point.x = bounds.left + point.x * bounds.width / frame.innerWidth;
    point.y = bounds.top + point.y * bounds.height / frame.innerHeight;
    frame = frame.parent;
  }
  return point;
}
function expectTransparent(button: Element) {
  for (const node of [button, ...button.querySelectorAll("span, strong, svg")]) {
    for (const pseudo of [null, "::before", "::after"]) {
      const style = getComputedStyle(node, pseudo);
      expect(style.backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(style.backgroundImage).toBe("none");
    }
  }
  expect(getComputedStyle(button).opacity).toBe("1");
}
const foregroundCases = [false, true].flatMap(touch => ["light", "dark"].map(theme => ({ touch, theme })));
test.each(foregroundCases)("group head uses foreground-only real pointer feedback and preserves content motion (touch=$touch, $theme)", async ({ touch: isTouch, theme }) => {
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: isTouch, maxTouchPoints: 1 });
  await page.viewport(isTouch ? 390 : 1280, 900);
  const view = await harness({ entries: [tool("first"), tool("failed", "error"), tool("second")] });
  document.documentElement.setAttribute("data-mantine-color-scheme", theme);
  const head = view.head();
  const target = () => currentCopy(head).querySelector(".pwa-tool-target")!;
  // 轻点展开时，收起态的并行计数会切换成同色的分类摘要。
  const neutral = () => currentCopy(head).querySelector(".pwa-process-more, .pwa-process-summary")!;
  const color = (node: Element) => getComputedStyle(node).color;
  await finish(head);
  const resting = { target: color(target()), neutral: color(neutral()) };
  const semantic = [...head.querySelectorAll(".pwa-process-status-running, .pwa-process-alert-error")];
  expect(semantic).toHaveLength(2);
  const statusColors = semantic.map(color);
  const transparent = () => expectTransparent(head);
  const pressed = () => head.hasAttribute("data-pwa-pressed");
  const origin = touchOrigin(head);
  await userEvent.keyboard("{Tab}");
  head.focus();
  expect(head.matches(":focus-visible")).toBe(true);
  transparent();
  if (isTouch) {
    await touch("touchStart", [origin]);
    expect(pressed()).toBe(false);
    await expect.poll(pressed).toBe(true);
  } else {
    await userEvent.hover(head);
    transparent();
  }
  // 鼠标按下用真实浏览器输入，触摸标记由既有延迟 hook 生成。
  if (!isTouch) {
    await cdp().send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...pointerPoint(head) });
  }
  await expect.poll(() => color(target())).not.toBe(resting.target);
  await expect.poll(() => color(neutral())).not.toBe(resting.neutral);
  await expect.poll(() => color(neutral())).toBe(color(currentCopy(head).querySelector("strong")!));
  expect(semantic.map(color)).toEqual(statusColors);
  transparent();
  view.update({ entries: [tool("first"), tool("failed", "error"), tool("second"), tool("third")] });
  const copy = currentCopy(head);
  const leaving = outgoing(copy)!;
  const tracks = [copy, leaving].map(node => node.getAnimations().find(animation => (animation.effect as KeyframeEffect).getKeyframes().some(frame => frame.opacity !== undefined))!);
  expect(tracks.every(Boolean)).toBe(true);
  tracks.forEach(track => { track.pause(); track.currentTime = Number(track.effect?.getTiming().duration) / 2; });
  expect(opacity(copy)).toBeGreaterThan(0);
  expect(opacity(copy)).toBeLessThan(1);
  transparent();
  await userEvent.keyboard("{ArrowRight}");
  head.focus();
  expect(head.matches(":focus-visible")).toBe(true);
  const focus = getComputedStyle(head, "::after");
  expect([focus.outlineStyle, focus.outlineWidth, focus.opacity]).toEqual(["solid", "2px", "1"]);
  if (isTouch) await touch("touchCancel", []);
  else await cdp().send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, x: innerWidth - 1, y: innerHeight - 1 });
  await expect.poll(pressed).toBe(false);
  await expect.poll(() => color(neutral())).toBe(resting.neutral);
  expect(opacity(copy)).toBeGreaterThan(0);
  expect(opacity(copy)).toBeLessThan(1);
  tracks.forEach(track => track.finish());
  transparent();
  if (isTouch) {
    // 轻点补显与滑动／取消恢复均走原生 touch，不直接伪造 data 属性。
    let sawTap = false;
    let sawTapColor = false;
    const observeTap = new MutationObserver(() => {
      if (!pressed()) return;
      sawTap = true;
      requestAnimationFrame(function sample() {
        if (!pressed()) return;
        if (color(neutral()) !== resting.neutral) sawTapColor = true;
        requestAnimationFrame(sample);
      });
    });
    observeTap.observe(head, { attributes: true, attributeFilter: ["data-pwa-pressed"] });
    const tapPoint = pointerPoint(head);
    // 一次 CDP 手势确定轻点时长，避免两次 RPC 的往返把短点拖成长按。
    await cdp().send("Input.synthesizeTapGesture", { x: tapPoint.x, y: tapPoint.y, duration: 30, gestureSourceType: "touch" });
    await expect.poll(() => sawTap).toBe(true);
    await expect.poll(() => sawTapColor).toBe(true);
    observeTap.disconnect();
    await expect.poll(pressed).toBe(false);
    await expect.poll(() => color(neutral())).toBe(resting.neutral);
    const slideOrigin = touchOrigin(head);
    await touch("touchStart", [slideOrigin]);
    await touch("touchMove", [{ ...slideOrigin, x: slideOrigin.x + PRESS_ROW_SLOP_PX + 2 }]);
    await new Promise(resolve => setTimeout(resolve, PRESS_ROW_DELAY_MS + 30));
    expect(pressed()).toBe(false);
    await touch("touchCancel", []);
    await expect.poll(() => color(neutral())).toBe(resting.neutral);
    transparent();
  }
  await view.screen.unmount();
});

test.each(foregroundCases)("detail rows only strengthen neutral foreground on press and restore it on release (touch=$touch, $theme)", async ({ touch: isTouch, theme }) => {
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: isTouch, maxTouchPoints: 1 });
  await page.viewport(isTouch ? 390 : 1280, 900);
  const edit: ToolEntry = { kind: "tool", key: "edit", value: {
    ...scope, kind: "tool", event_id: "edit", timestamp: 1, tool_call_id: "edit", tool: "edit", args: { path: "src/check.ts" }, truncated: false,
    status: "complete", result: { details: { patch: "--- a/check.ts\n+++ b/check.ts\n@@ -1 +1 @@\n-old\n+new\n" } },
  } };
  const view = await harness({ entries: [{ ...thinking("Earlier", false), key: "earlier" }, edit, tool("failed", "error"), tool("running"), thinking()] });
  document.documentElement.setAttribute("data-mantine-color-scheme", theme);
  await openDetails(view);
  const details = view.root().querySelector(".pwa-process-entries")!;
  const color = (node: Element) => getComputedStyle(node).color;
  const ink = color(details.querySelector(".pwa-tool-card-complete strong")!);
  const semantic = [...details.querySelectorAll(".pwa-tool-status-running, .pwa-tool-status-error, .pwa-tool-card-error strong, .pwa-tool-diff-add, .pwa-tool-diff-remove")];
  expect(semantic).toHaveLength(5);
  const statusColors = semantic.map(color);
  const buttons = [...details.querySelectorAll("button")];
  expect(buttons).toHaveLength(5);
  expect(buttons.at(-1)!.querySelector(".pwa-thinking-tail")).not.toBeNull();
  for (const button of buttons) {
    const neutral = [...button.querySelectorAll(".pwa-process-thinking-heading, .pwa-thinking-tail, .pwa-process-status-slot:has(svg), .pwa-tool-status-complete, .pwa-tool-target, .pwa-tool-context")];
    expect(neutral.length).toBeGreaterThan(0);
    const resting = neutral.map(color);
    expect(resting).not.toContain(ink);
    expect(rect(button).height).toBeCloseTo(timelineActionHeight(), 1);
    if (isTouch) {
      await touch("touchStart", [touchOrigin(button)]);
      await expect.poll(() => button.hasAttribute("data-pwa-pressed")).toBe(true);
    } else {
      await userEvent.hover(button);
      expectTransparent(button);
      await cdp().send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...pointerPoint(button) });
    }
    await expect.poll(() => neutral.map(color)).toEqual(neutral.map(() => ink));
    expect(semantic.map(color)).toEqual(statusColors);
    expectTransparent(button);
    if (isTouch) await touch("touchEnd", []);
    else await cdp().send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...pointerPoint(button) });
    expectTransparent(button);
    await expect.poll(() => neutral.map(color)).toEqual(resting);
    expect(semantic.map(color)).toEqual(statusColors);
    expectTransparent(button);
  }
  expect(view.read).toHaveBeenCalledTimes(buttons.length);
});

test("collapsed header switches immediately to the latest still-running item and never replays finished calls", async () => {
  const view = await harness({ entries: [tool("first"), tool("second")] });
  expect(view.head().getAttribute("aria-expanded")).toBe("false");
  expect(view.head().textContent).toContain("pnpm second");
  expect(view.head().textContent).not.toContain("pnpm first");
  expect(view.head().textContent).toContain("+1");
  await expect.element(page.getByRole("status", { name: "1 other running tools" })).toBeVisible();
  const count = getComputedStyle(view.head().querySelector(".pwa-process-more")!);
  expect(count.fontFamily).toContain("monospace");
  expect(count.fontSize).toBe(count.getPropertyValue("--pwa-text-meta").trim());
  expect(count.fontVariantNumeric).toBe("tabular-nums");
  view.update({ entries: [tool("first"), tool("second", "complete")] });
  const copy = currentCopy(view.head());
  expect(copy.textContent).toContain("pnpm first");
  expect(copy.textContent).not.toContain("pnpm second");
  expect(copy.textContent).not.toContain("+0");
  const leaving = outgoing(copy)!;
  expect(leaving.textContent).toContain("pnpm second");
  expect(leaving.closest("[inert]")?.getAttribute("aria-hidden")).toBe("true");
  expect(view.head().querySelectorAll("[role='status']")).toHaveLength(0);
  // 正文接续时最新摘要立即接管，原本收起的组不经历一次高度收起过渡。
  view.update({ entries: [tool("first", "complete"), tool("second", "complete"), body], supersededByText: true });
  expect(copy.textContent).toContain(en.tools.groupCommand(2));
  expect(copy.textContent).not.toContain(en.timeline.working);
  expect(copy.textContent).not.toMatch(/pnpm (first|second)/);
  expect(view.root().querySelector(".pwa-process-details")).toBeNull();
  await finish(view.head());
  expect(outgoing(copy)).toBeNull();
});

test.each(["no-preference", "reduce"])("only changed heading layers crossfade on the same clock in %s motion", async motion => {
  await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: motion }] });
  const view = await harness({ entries: [thinking()] });
  const head = view.head();
  head.focus();
  const copy = currentCopy(head);
  const status = currentStatus(head);
  const bounds = rect(head);
  view.update({ entries: [thinking(), tool("check")] });
  const oldStatus = outgoing(status)!;
  const oldCopy = outgoing(copy)!;
  expect(oldStatus.querySelector(".lucide-lightbulb")).not.toBeNull();
  expect(status.querySelector(".pwa-spin")).not.toBeNull();
  expect(oldCopy.textContent).toBe("Reviewing Pi Deck");
  expect(copy.textContent).toContain("pnpm check");
  expect(document.activeElement).toBe(head);
  expect(rect(head).toJSON()).toEqual(bounds.toJSON());
  const tracks = [status, oldStatus, copy, oldCopy].map(node => node.getAnimations()[0]!);
  const duration = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--pwa-duration-fade"));
  expect(tracks.map(track => track.effect?.getTiming().duration)).toEqual(Array(4).fill(duration));
  for (const track of tracks) track.pause();
  for (let step = 1; step < 20; step++) {
    for (const track of tracks) track.currentTime = duration * step / 20;
    expect([opacity(copy), opacity(oldCopy)].filter(value => value > 0)).toHaveLength(1);
    expect(Math.max(opacity(copy), opacity(oldCopy))).toBeGreaterThanOrEqual(0.49);
  }
  for (const [index, track] of tracks.entries()) {
    const effect = track.effect as KeyframeEffect;
    expect(effect.getTiming().easing).toBe(getComputedStyle(head).getPropertyValue("--pwa-ease-standard").trim());
    expect(effect.getKeyframes().map(frame => frame.opacity)).toEqual(index % 2 === 0 ? ["0", "1"] : ["1", "0"]);
    track.finish();
  }
  await expect.poll(() => [outgoing(copy), outgoing(status)]).toEqual([null, null]);
});

test("rapid retargeting keeps the most visible exit and reverses from the current opacity without replay", async () => {
  const view = await harness({ entries: [tool("first")] });
  const copy = currentCopy(view.head());
  const status = currentStatus(view.head());
  const spinner = status.querySelector("svg")!;
  view.update({ entries: [tool("first"), tool("second")] });
  for (const node of [copy, outgoing(copy)!]) {
    const animation = node.getAnimations()[0]!;
    animation.pause();
    animation.currentTime = Number(animation.effect?.getTiming().duration) * 0.1;
  }
  const firstOpacity = opacity(outgoing(copy)!);
  expect(firstOpacity).toBeGreaterThan(opacity(copy));

  view.update({ entries: [tool("first"), tool("second"), tool("third")] });
  expect(outgoing(copy)?.textContent).toContain("pnpm first");
  expect(view.head().textContent).not.toContain("pnpm second");
  expect(copy.textContent).toContain("pnpm third");
  expect(opacity(outgoing(copy)!)).toBeCloseTo(firstOpacity, 3);
  // 第三个目标还没画出来就反向，不能克隆一层从未可见的文字。
  expect(opacity(copy)).toBe(0);
  view.update({ entries: [tool("first"), tool("second", "complete"), tool("third", "complete")] });
  expect(copy.textContent).toContain("pnpm first");
  expect(outgoing(copy)).toBeNull();
  expect(opacity(copy)).toBeCloseTo(firstOpacity, 3);
  expect(status.querySelector("svg")).toBe(spinner);
  expect(status.getAnimations()).toHaveLength(0);
  expect(outgoing(status)).toBeNull();

  await finish(view.head());
  const command = copy.querySelector(".pwa-tool-target");
  view.update({ entries: [tool("first", undefined, "pnpm updated"), tool("second", "complete"), tool("third", "complete")] });
  expect(copy.querySelector(".pwa-tool-target")).toBe(command);
  expect(command?.textContent).toBe("pnpm updated");
  expect(copy.getAnimations()).toHaveLength(0);
  expect(outgoing(copy)).toBeNull();
});

test("a current Thinking header counts every parallel running tool and does not restart title motion", async () => {
  const view = await harness({ entries: [tool("first"), tool("second"), thinking()] });
  expect(view.head().getAttribute("aria-expanded")).toBe("false");
  expect(view.head().textContent).toContain("Reviewing Pi Deck");
  expect(view.head().textContent).toContain("+2");
  await expect.element(page.getByRole("status", { name: "2 other running tools" })).toBeVisible();
  const copyAnimations = () => view.head().querySelector(".pwa-process-copy")!.getAnimations({ subtree: true });
  expect(copyAnimations()).toHaveLength(0);
  view.update({ entries: [tool("first"), tool("second"), thinking("**A new opening**\nMore.")] });
  await expect.poll(() => currentCopy(view.head()).textContent).toContain("A new opening");
  expect(copyAnimations()).toHaveLength(0);
  await openDetails(view);
  expect(view.head().textContent).toContain("A new opening");
  expect(view.head().textContent).not.toContain("+2");
});

test("Thinking and tool rows retain their full-row reader trigger and empty traces cannot open a reader", async () => {
  const view = await harness();
  await openDetails(view);
  const row = view.root().querySelector<HTMLElement>(".pwa-thinking-process-row")!;
  const button = row.querySelector<HTMLButtonElement>("button")!;
  await page.elementLocator(button).click();
  expect(view.read).toHaveBeenLastCalledWith(view.snapshot().groups[0]!.entries[0], button);
  expect(button.getAttribute("aria-haspopup")).toBe("dialog");
  const toolButton = view.root().querySelector<HTMLButtonElement>(".pwa-tool-card button")!;
  await page.elementLocator(toolButton).click();
  expect(view.read).toHaveBeenLastCalledWith(view.snapshot().groups[0]!.entries[1], toolButton);
  const bodyLineHeight = parseFloat(getComputedStyle(view.head()).lineHeight);
  view.update({ entries: [thinking("", false)], live: false, running: false, ended: true });
  expect(rect(view.root()).height).toBeCloseTo(bodyLineHeight, 1);
  expect(view.root().querySelectorAll("button")).toHaveLength(0);
  expect(view.root().querySelectorAll(".pwa-collapse, .pwa-timeline-chevron")).toHaveLength(0);
  expect(view.root().textContent).toBe(en.timeline.thinkingTrace);
  expect(round(rect(view.root().querySelector(".pwa-process-status-slot")!).width)).toBe(16);
});

test("manual expansion shows every row and survives body, formal completion and disconnect", async () => {
  const completed = Array.from({ length: 10 }, (_, index) => tool(`step-${index}`, "complete"));
  const running = [...completed, tool("last")];
  const view = await harness({ entries: running });
  await openDetails(view);
  const choices = view.snapshot().choices;
  const expectFullExpansion = () => {
    expect(view.head().getAttribute("aria-expanded")).toBe("true");
    const rows = view.root().querySelectorAll<HTMLElement>(".pwa-process-entry");
    expect([...rows].map(row => row.dataset.processEntryKey)).toEqual(running.map(entry => entry.key));
    expect(view.snapshot().choices).toBe(choices);
  };
  expectFullExpansion();
  expect(view.root().querySelectorAll(".pwa-tool-spinner")).toHaveLength(1);
  view.update({ live: false });
  expectFullExpansion();
  expect(view.root().querySelectorAll(".pwa-tool-spinner")).toHaveLength(0);
  view.update({ live: true, entries: [...completed, tool("last", "complete"), body], supersededByText: true });
  expectFullExpansion();
  view.update({ ended: true });
  expectFullExpansion();
});

test("a running header preserves an accessible failure badge even when the current call replaces its summary", async () => {
  const view = await harness({ entries: [tool("failed", "error"), tool("first"), tool("current")] });
  expect(view.head().getAttribute("aria-expanded")).toBe("false");
  expect(view.head().textContent).toContain("pnpm current");
  expect(view.head().textContent).toContain("+1");
  const badge = view.head().querySelector<HTMLElement>(".pwa-process-alert-error")!;
  await expect.element(page.getByRole("img", { name: en.tools.groupFailed(1) })).toBeVisible();
  expect(round(rect(badge).width)).toBeGreaterThanOrEqual(16);
});

test("focus protection reports only detail focus and releases when the focused member disappears", async () => {
  const view = await harness();
  await openDetails(view);
  view.head().focus();
  expect(view.focused.mock.calls.some(([, focused]) => focused)).toBe(false);
  view.root().querySelector<HTMLButtonElement>(".pwa-thinking-process-row button")!.focus();
  await expect.poll(() => view.focused.mock.calls.at(-1)?.[1]).toBe(true);
  view.update({ entries: [tool("check")] });
  await expect.poll(() => view.focused.mock.calls.at(-1)?.[1]).toBe(false);
});

const sizes = [320, 402, 1280].flatMap(width => ["light", "dark"].map(theme => ({ width, theme })));
test.each(sizes)("short connectors, fixed left status slots and single-line rows at $width/$theme", async ({ width, theme }) => {
  await page.viewport(width, 900);
  const long = "pwa/src/components/pwa/".repeat(8);
  const view = await harness({ entries: [thinking("**A long Pi Deck title repeated repeatedly**\nDetails.", false), tool("read", "complete", long), tool("running", undefined, long)] });
  document.documentElement.setAttribute("data-mantine-color-scheme", theme);
  await openDetails(view);
  const entries = [...view.root().querySelectorAll<HTMLElement>(".pwa-process-entry")];
  expect(entries).toHaveLength(3);
  const slots = entries.map(entry => entry.querySelector<HTMLElement>(".pwa-process-status-slot, .pwa-tool-status")!);
  // 组头收在正文行盒内，可点击明细使用紧凑操作高度。
  const rowHeight = timelineActionHeight();
  expect(rect(view.head()).height).toBeCloseTo(parseFloat(getComputedStyle(view.head()).lineHeight), 1);
  for (const [index, entry] of entries.entries()) {
    const control = entry.querySelector<HTMLElement>("button")!;
    expect(rect(control).height).toBeCloseTo(rowHeight, 1);
    expect(round(rect(control).width)).toBe(round(rect(entry).width));
    const font = Number.parseFloat(getComputedStyle(control).fontSize);
    expect(round(rect(slots[index]!).width)).toBe(round(font));
    expect(round(Number.parseFloat(getComputedStyle(slots[index]!.querySelector("svg")!).width))).toBe(round(font));
    expect(round(rect(slots[index]!).left)).toBe(round(rect(slots[0]!).left));
    const line = getComputedStyle(entry, "::before");
    if (index === 0) expect(line.content).toMatch(/^(none|normal)$/);
    else {
      expect(line.content).not.toMatch(/^(none|normal)$/);
      // 竖线随当前文字与图标尺寸取断口一半再加 2，并居中于上下两个图标之间。
      const height = Number.parseFloat(line.height);
      expect(round(height)).toBe(round((rowHeight - font) / 2 + 2));
      const center = rect(entry).top + Number.parseFloat(line.top) + height / 2;
      expect(Math.abs(center - (rect(slots[index - 1]!).bottom + rect(slots[index]!).top) / 2)).toBeLessThanOrEqual(1);
      expect(round(Number.parseFloat(line.width))).toBe(1);
      expect(line.pointerEvents).toBe("none");
    }
    expect(getComputedStyle(entry, "::after").content).toMatch(/^(none|normal)$/);
  }
  const heading = view.root().querySelector<HTMLElement>(".pwa-process-thinking-heading")!;
  expect(getComputedStyle(heading).fontStyle).toBe("italic");
  expect(getComputedStyle(heading).fontSize).toBe(getComputedStyle(view.head()).fontSize);
  const detail = view.root().querySelector<HTMLElement>(".pwa-tool-action-copy > span")!;
  expect(getComputedStyle(detail).textOverflow).toBe("ellipsis");
  expect(getComputedStyle(detail).whiteSpace).toBe("nowrap");
  // 明细的裁切壳只为外焦点框留出 2px，长文字不能撑宽组头。
  expect(view.head().scrollWidth).toBeLessThanOrEqual(view.head().clientWidth);
  expect(view.root().scrollWidth).toBeLessThanOrEqual(view.root().clientWidth + 2);
  expect(round(rect(view.root()).right)).toBeLessThanOrEqual(width);
  const color = getComputedStyle(heading).color;
  document.documentElement.setAttribute("data-mantine-color-scheme", theme === "light" ? "dark" : "light");
  await expect.poll(() => getComputedStyle(heading).color).not.toBe(color);
  document.documentElement.setAttribute("data-mantine-color-scheme", theme);
  if (width === 402) {
    await cdp().send("Input.dispatchMouseEvent", { type: "mouseMoved", x: width - 1, y: 899 });
    await page.screenshot({ element: view.root(), path: `../../../../.pi/tmp/thinking-tool-p3-${theme}.png` });
  }
});

test("completed rows show neutral type icons, failures stay red and a finished group's check is neutral", async () => {
  const view = await harness({ entries: [tool("done", "complete"), tool("failed", "error")], live: false, running: false, ended: true });
  const tokenColor = (token: string) => {
    const probe = document.createElement("span");
    probe.style.color = `var(${token})`;
    view.root().append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  };
  await page.elementLocator(view.head()).click();
  await finish(view.root());
  const [done, failed] = [...view.root().querySelectorAll<HTMLElement>(".pwa-tool-card")];
  expect(done!.querySelector(".pwa-tool-status .lucide-terminal")).not.toBeNull();
  expect(view.root().querySelector(".pwa-process-entry .lucide-check")).toBeNull();
  expect(getComputedStyle(done!.querySelector(".pwa-tool-status")!).color).toBe(tokenColor("--pwa-secondary"));
  expect(done!.querySelector(".pwa-tool-action-copy strong")!.textContent).toBe("Run");
  expect(getComputedStyle(done!.querySelector(".pwa-tool-target")!).color).toBe(tokenColor("--pwa-soft-ink"));
  expect(failed!.querySelector(".pwa-tool-status .lucide-circle-alert")).not.toBeNull();
  expect(getComputedStyle(failed!.querySelector(".pwa-tool-action-copy strong")!).color).toBe(tokenColor("--pwa-error"));
  expect(getComputedStyle(view.head().querySelector(".pwa-process-status-slot")!).color).toBe(tokenColor("--pwa-error"));
  // 整组成功不打勾：同类工具显示该类图标，类型混合时为步骤列表，均为中性色。
  view.update({ entries: [tool("done", "complete"), tool("again", "complete")] });
  const slot = () => view.head().querySelector<HTMLElement>(".pwa-process-status-slot")!;
  expect(slot().querySelector(".lucide-terminal")).not.toBeNull();
  expect(slot().querySelector(".lucide-check")).toBeNull();
  expect(getComputedStyle(slot()).color).toBe(tokenColor("--pwa-secondary"));
  const read: ToolEntry = { kind: "tool", key: "read", value: {
    ...scope, kind: "tool", event_id: "read", timestamp: 1, tool_call_id: "read", tool: "read", args: { path: "a.ts" }, truncated: false, status: "complete", result: "ok",
  } };
  view.update({ entries: [read, tool("done", "complete")] });
  expect(slot().querySelector(".lucide-list-tree")).not.toBeNull();
  expect(getComputedStyle(slot()).color).toBe(tokenColor("--pwa-secondary"));
});

test("process headings and details share monospace body text while keeping summary weight and tabular counts", async () => {
  type CompletedTool = Extract<ToolEntry["value"], { status: "complete" }>;
  const completed = (name: string, args: CompletedTool["args"], result: CompletedTool["result"] = "ok"): ToolEntry => ({ kind: "tool", key: name, value: {
    ...scope, kind: "tool", event_id: name, timestamp: 1, tool_call_id: name, tool: name, args, truncated: false, status: "complete", result,
  } });
  const read = completed("read", { path: "src/check.ts", offset: 2, limit: 3 });
  const entries = [read,
    completed("edit", { path: "check.ts" }, { details: { patch: "--- a/check.ts\n+++ b/check.ts\n@@ -1 +1 @@\n-old\n+new\n" } }),
    completed("grep", { pattern: "needle" }), completed("custom", { arg: true }), tool("check")];
  const view = await harness({ entries });
  const tokens = getComputedStyle(view.root());
  const bodySize = tokens.getPropertyValue("--pwa-text-body").trim();
  const expectTechnical = (node: Element, selector: string) => {
    const style = getComputedStyle(node.querySelector(selector)!);
    expect(style.fontSize, selector).toBe(bodySize);
    expect(style.fontFamily, selector).toContain("monospace");
    expect(style.fontWeight, selector).toBe("400");
    expect(style.fontStyle, selector).toBe("normal");
  };
  const heading = currentCopy(view.head());
  expectTechnical(heading, ".pwa-tool-verb");
  expectTechnical(heading, ".pwa-tool-target");
  view.update({ entries: [...entries.slice(1, -1), tool("check", "complete"), { ...read, value: {
    ...scope, protocol_version: 2, type: "timeline_partial", kind: "tool", partial_id: "read", tool_call_id: "read", tool: "read", args: { path: "src/check.ts", offset: 2, limit: 3 }, status: "running",
  } }] });
  expectTechnical(heading, ".pwa-tool-context");
  expectTechnical(heading, ".pwa-tool-target");
  expectTechnical(heading, ".pwa-tool-range");
  await openDetails(view);
  const [edit, search, generic, command, reading] = view.root().querySelectorAll(".pwa-tool-action-copy");
  for (const row of [edit!, search!, generic!, command!, reading!]) {
    expectTechnical(row, "strong");
    expectTechnical(row, ".pwa-tool-target");
  }
  expectTechnical(reading!, ".pwa-tool-context");
  expectTechnical(reading!, ".pwa-tool-range");
  expectTechnical(edit!, ".pwa-tool-diff");
  const summary = getComputedStyle(heading.querySelector(".pwa-process-summary")!);
  expect(summary.fontFamily).toContain("monospace");
  expect(summary.fontSize).toBe(bodySize);
  expect(summary.fontWeight).toBe("600");
  expect(summary.fontVariantNumeric).toBe("tabular-nums");
  await view.screen.unmount();
});

test("narrow rows keep the verb and file name whole and shorten the directory first", async () => {
  await page.viewport(320, 900);
  const read: ToolEntry = { kind: "tool", key: "read", value: {
    ...scope, kind: "tool", event_id: "read", timestamp: 1, tool_call_id: "read", tool: "read", args: { path: `${"pwa/src/components/".repeat(4)}tool-card.tsx` }, truncated: false, status: "complete", result: "ok",
  } };
  const view = await harness({ entries: [read, tool("other", "complete")] });
  await openDetails(view);
  const row = view.root().querySelector<HTMLElement>(".pwa-tool-card .pwa-tool-action-copy")!;
  const fits = (selector: string) => {
    const node = row.querySelector<HTMLElement>(selector)!;
    return node.scrollWidth <= node.clientWidth;
  };
  expect(row.querySelector("strong")!.textContent).toBe("Read");
  expect(fits("strong")).toBe(true);
  expect(fits(".pwa-tool-target")).toBe(true);
  expect(fits(".pwa-tool-context")).toBe(false);
  expect(getComputedStyle(row.querySelector(".pwa-tool-context")!).textOverflow).toBe("ellipsis");
  // 目录从左侧省略：路径末尾贴住可见区右缘，开头越出左缘；文字顺序保持原样。
  const context = row.querySelector<HTMLElement>(".pwa-tool-context")!;
  const path = context.querySelector<HTMLElement>(".pwa-tool-context-path")!;
  expect(path.textContent).toBe("pwa/src/components/".repeat(4));
  expect(Math.round(path.getBoundingClientRect().right)).toBe(Math.round(context.getBoundingClientRect().right));
  expect(Math.round(path.getBoundingClientRect().left)).toBeLessThan(Math.round(context.getBoundingClientRect().left));
});

test("a short directory stays left-aligned immediately before the file name", async () => {
  const read: ToolEntry = { kind: "tool", key: "read", value: {
    ...scope, kind: "tool", event_id: "read", timestamp: 1, tool_call_id: "read", tool: "read", args: { path: "/src/a.ts" }, truncated: false, status: "complete", result: "ok",
  } };
  const view = await harness({ entries: [read, tool("other", "complete")] });
  await openDetails(view);
  const context = view.root().querySelector<HTMLElement>(".pwa-tool-card .pwa-tool-context")!;
  const path = context.querySelector<HTMLElement>(".pwa-tool-context-path")!;
  // 开头的斜杠仍画在最左侧，没有被双向排版挪到末尾。
  expect(path.textContent).toBe("/src/");
  const slash = document.createRange();
  slash.setStart(path.firstChild!, 0);
  slash.setEnd(path.firstChild!, 1);
  expect(Math.round(slash.getBoundingClientRect().left)).toBe(Math.round(path.getBoundingClientRect().left));
  expect(Math.round(path.getBoundingClientRect().left)).toBe(Math.round(context.getBoundingClientRect().left));
  expect(Math.round(path.getBoundingClientRect().right)).toBe(Math.round(context.getBoundingClientRect().right));
  const target = view.root().querySelector<HTMLElement>(".pwa-tool-card .pwa-tool-target")!;
  expect(Math.round(target.getBoundingClientRect().left)).toBe(Math.round(context.getBoundingClientRect().right));
});

test("the full-width head stays clickable up to the right edge without a chevron", async () => {
  const view = await harness({ entries: [tool("read", "complete", "README.md"), tool("bash", "complete", "pnpm test")] });
  const head = view.head();
  for (const expanded of [false, true]) {
    expect(head.getAttribute("aria-expanded")).toBe(String(expanded));
    expect(head.querySelector(".lucide-chevron-right, .pwa-timeline-chevron")).toBeNull();
    const box = rect(head);
    expect(round(box.width)).toBe(round(rect(view.root()).width));
    expect(round(rect(currentCopy(head)).right)).toBe(round(box.right));
    await page.elementLocator(head).click({ position: { x: box.width - 2, y: box.height / 2 } });
  }
  expect(head.getAttribute("aria-expanded")).toBe("false");
});

test("a running Thinking hands the same focused detail button from its tail to its opening summary", async () => {
  const view = await harness({ entries: [tool("check", "complete"), thinking("**Reviewing Pi Deck**\nFirst detail line.\nSecond detail line.")] });
  expect(view.head().getAttribute("aria-expanded")).toBe("false");
  expect(view.head().textContent).toContain("Reviewing Pi Deck");
  await openDetails(view);
  expect(view.head().getAttribute("aria-expanded")).toBe("true");
  expect(view.head().textContent).toContain("Reviewing Pi Deck");
  expect(view.head().textContent).not.toContain("+");
  const row = () => view.root().querySelector<HTMLElement>(".pwa-thinking-process-row")!;
  expect(row().hasAttribute("data-heading-in-head")).toBe(true);
  expect(row().querySelector(".pwa-process-thinking-heading, .pwa-process-status-slot svg")).toBeNull();
  const trigger = row().querySelector<HTMLButtonElement>("button.pwa-thinking-process-row-action")!;
  const height = rect(trigger).height;
  expect(trigger.getAttribute("aria-label")).toBe(en.timeline.readThinking);
  expectAligned(height, timelineActionHeight());
  trigger.focus();
  await userEvent.keyboard("{Enter}");
  expect(view.read).toHaveBeenCalledWith(expect.objectContaining({ kind: "thinking" }), trigger);
  // 思考结束、本轮仍在运行：组头回到分类摘要，开头在同一阅读入口中淡入。
  view.update({ entries: [tool("check", "complete"), thinking("**Reviewing Pi Deck**\nFirst detail line.\nSecond detail line.", false)] });
  expect(view.head().getAttribute("aria-expanded")).toBe("true");
  expect(currentCopy(view.head()).textContent).not.toContain("Reviewing Pi Deck");
  expect(currentCopy(view.head()).textContent).toContain(en.tools.groupCommand(1));
  expect(row().hasAttribute("data-heading-in-head")).toBe(false);
  const action = row().querySelector<HTMLElement>(".pwa-thinking-process-row-action")!;
  expect(action).toBe(trigger);
  expect(document.activeElement).toBe(trigger);
  expectAligned(rect(action).height, height);
  expect(action.textContent).toContain("Reviewing Pi Deck");
  const toolAction = view.root().querySelector<HTMLElement>(".pwa-tool-action")!;
  expect(getComputedStyle(action).paddingRight).toBe("0px");
  expect(getComputedStyle(action).paddingRight).toBe(getComputedStyle(toolAction).paddingRight);
  expectAligned(rect(action).right, rect(toolAction).right);
  expect(action.querySelector(".pwa-process-thinking-heading.pwa-row-enter")).not.toBeNull();
  expect(action.querySelector(".pwa-process-status-slot svg.lucide-lightbulb")).not.toBeNull();
  expect(row().querySelector(".pwa-thinking-tail")).toBeNull();
});

test.each([false, true])("detail rows sit flush and connect adjacent icons across static traces (touch=%s)", async isTouch => {
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: isTouch, maxTouchPoints: 1 });
  const view = await harness({ entries: [tool("one", "complete"), thinking("", false), tool("two", "complete"), tool("three")] });
  await openDetails(view);
  const entries = [...view.root().querySelectorAll<HTMLElement>(".pwa-process-entry")];
  expect(entries).toHaveLength(4);
  const trace = entries[1]!.querySelector(".pwa-thinking-process-row-static")!;
  expect(entries[1]!.querySelector("button")).toBeNull();
  const bodyLineHeight = parseFloat(getComputedStyle(view.head()).lineHeight);
  expect(rect(trace).height).toBeCloseTo(bodyLineHeight, 1);
  const container = rect(view.root().querySelector(".pwa-process-entries")!);
  expect(rect(entries[0]!).top - container.top).toBe(2);
  expect(container.bottom - rect(entries.at(-1)!).bottom).toBe(2);
  for (const [index, entry] of entries.entries()) {
    expect(rect(entry).height).toBeCloseTo(index === 1 ? bodyLineHeight : timelineActionHeight(), 1);
    if (index === 0) continue;
    expect(rect(entry).top).toBe(rect(entries[index - 1]!).bottom);
    // 测固定图标槽；运行图标旋转时 SVG 的包围盒会随角度变化。
    const slot = ".pwa-tool-status, .pwa-process-status-slot";
    const above = rect(entries[index - 1]!.querySelector(slot)!);
    const below = rect(entry.querySelector(slot)!);
    const line = getComputedStyle(entry, "::before");
    const top = rect(entry).top + Number.parseFloat(line.top);
    const height = Number.parseFloat(line.height);
    expect(height).toBeCloseTo((below.top - above.bottom) / 2 + 2, 1);
    expect(top + height / 2).toBeCloseTo((above.bottom + below.top) / 2, 1);
    expect(top).toBeGreaterThan(above.bottom);
    expect(top + height).toBeLessThan(below.top);
  }
});

test.each([{ width: 1280, fontSize: 16 }, { width: 402, fontSize: 16 }, { width: 320, fontSize: 24 }])(
  "Thinking tail aligns with the title and tool row before and after overflow at $width/$fontSize",
  async ({ width, fontSize }) => {
    await page.viewport(width, 900);
    document.documentElement.style.setProperty("--pwa-text-body", `${fontSize}px`);
    // 在 320px 视口、24px 等宽字体下也先覆盖未溢出时的对齐。
    const title = "**Review**";
    const view = await harness({ entries: [tool("check", "complete"), thinking(`${title}\nNote.`)] });
    await openDetails(view);
    const preview = () => view.root().querySelector<HTMLElement>(".pwa-thinking-tail")!;
    const line = () => preview().querySelector<HTMLElement>(":scope > span")!;
    const verb = view.root().querySelector<HTMLElement>(".pwa-tool-action-copy strong")!;
    const heading = view.head().querySelector<HTMLElement>(".pwa-process-thinking-heading")!;
    for (const element of [heading, preview()]) {
      const style = getComputedStyle(element);
      expect(style.fontFamily).toContain("monospace");
      expect(style.fontSize).toBe(`${fontSize}px`);
      expect(style.fontStyle).toBe("italic");
      expect(style.fontWeight).toBe("400");
    }
    const expectRowGeometry = () => {
      const action = preview().closest<HTMLButtonElement>(".pwa-thinking-process-row-action")!;
      const box = rect(preview());
      const button = rect(action);
      expectAligned(box.left, rect(view.root()).left);
      expectAligned(box.right, rect(view.root()).right);
      expectAligned(box.height, Number.parseFloat(getComputedStyle(preview()).lineHeight));
      expectAligned(rect(line()).height, box.height);
      expectAligned(box.top - button.top, button.bottom - box.bottom);
      expectAligned(button.height, timelineActionHeight());
      const toolButton = rect(verb.closest(".pwa-tool-action")!);
      const toolCopy = rect(verb.parentElement!);
      expectAligned(toolCopy.top - toolButton.top, toolButton.bottom - toolCopy.bottom);
    };
    expectRowGeometry();
    expectAligned(rect(line()).left, rect(heading).left);
    expectAligned(rect(line()).left, rect(verb).left);
    expect(preview().hasAttribute("data-overflow")).toBe(false);
    expect(getComputedStyle(preview()).maskImage).toBe("none");

    const long = Array.from({ length: 30 }, (_, index) => `step ${index}`).join("\nthen ");
    view.update({ entries: [tool("check", "complete"), thinking(`${title}\n${long} newest`)] });
    expectRowGeometry();
    expect(line().textContent).not.toContain("\n");
    expect(line().textContent).toMatch(/newest$/);
    await expect.poll(() => preview().hasAttribute("data-overflow")).toBe(true);
    expect(rect(line()).left).toBeLessThan(rect(preview()).left);
    expectAligned(rect(line()).right, rect(preview()).right);
    const { maskImage, paddingLeft } = getComputedStyle(preview());
    const fadeWidth = Number(maskImage.match(/([\d.]+)px\)$/)?.[1]);
    expect(maskImage).toMatch(/^linear-gradient\(to right,/);
    expectAligned(fadeWidth, Number.parseFloat(paddingLeft));
    expectAligned(rect(preview()).left + fadeWidth, rect(verb).left);
  },
);

test("Thinking tail detects overflow against the content width, with one pixel of tolerance", async () => {
  const entries = [thinking("**Reviewing Pi Deck**\nHere is a note to measure the usable width.")];
  const view = await harness({ entries });
  await openDetails(view);
  const preview = view.root().querySelector<HTMLElement>(".pwa-thinking-tail")!;
  const line = preview.querySelector<HTMLElement>(":scope > span")!;
  const inset = Number.parseFloat(getComputedStyle(preview).paddingLeft);
  const setWidth = (overflow: number) => {
    view.root().style.width = `${line.offsetWidth + inset - overflow}px`;
    view.update({ entries });
  };
  setWidth(1);
  await expect.poll(() => preview.hasAttribute("data-overflow")).toBe(false);
  setWidth(4);
  expect(line.offsetWidth).toBeLessThanOrEqual(preview.clientWidth);
  await expect.poll(() => preview.hasAttribute("data-overflow")).toBe(true);
});

test("a newer active tool moves the still-streaming thinking summary back into the same single detail row", async () => {
  const running = thinking();
  const view = await harness({ entries: [running] });
  await openDetails(view);
  const row = view.root().querySelector<HTMLElement>(".pwa-thinking-process-row")!;
  const action = row.querySelector<HTMLButtonElement>(".pwa-thinking-process-row-action")!;
  const height = rect(action).height;
  action.focus();
  // 后插到思考之前的工具是最新观察到的活动；思考仍在运行，但摘要归明细行。
  view.update({ entries: [tool("current"), running] });
  expect(row.hasAttribute("data-heading-in-head")).toBe(false);
  expect(row.querySelector(".pwa-process-thinking-heading")?.textContent).toBe("Reviewing Pi Deck");
  expect(row.querySelector(".pwa-thinking-tail")).toBeNull();
  expect(row.querySelector("button")).toBe(action);
  expect(document.activeElement).toBe(action);
  expectAligned(rect(action).height, height);
});

test("a new Thinking in a group with tools takes over the head only once it has text", async () => {
  const view = await harness({ entries: [tool("check", "complete"), thinking("")] });
  // 尚无文字：组头保持工具摘要，不先换成「Thinking…」；该行也不占位。
  expect(view.head().textContent).toContain(en.tools.groupCommand(1));
  expect(view.head().textContent).not.toContain(en.timeline.thinking);
  expect(view.root().querySelector(".pwa-process-details")).toBeNull();
  await openDetails(view);
  const entry = () => view.root().querySelector<HTMLElement>(".pwa-process-entry:has(> .pwa-thinking-process-row)")!;
  expect(getComputedStyle(entry()).display).toBe("none");
  view.update({ entries: [tool("check", "complete"), thinking("**Round two**\nDetails.")] });
  expect(currentCopy(view.head()).textContent).toContain("Round two");
  expect(currentCopy(view.head()).textContent).not.toContain(en.tools.groupCommand(1));
  // 收起后同样不以占位替换摘要。
  view.update({ entries: [tool("check", "complete"), thinking("**Round two**\nDetails.", false), tool("next"), thinking("", true)].map((entry, index) => index === 3 ? { ...entry, key: "thought-2" } : entry) });
  await page.elementLocator(view.head()).click();
  expect(view.head().getAttribute("aria-expanded")).toBe("false");
  expect(view.head().textContent).not.toContain(en.timeline.thinking);
});

test("a Thinking-only group still shows the running placeholder before text arrives", async () => {
  const view = await harness({ entries: [thinking("")] });
  expect(view.head().textContent).toContain(en.timeline.thinking);
});

test("a running Thinking with one bold line or only format markers keeps the same readable detail row", async () => {
  const check = tool("check", "complete");
  const view = await harness({ entries: [check, thinking("*")] });
  await openDetails(view);
  const entry = view.root().querySelector<HTMLElement>(".pwa-process-entry:has(> .pwa-thinking-process-row)")!;
  const action = entry.querySelector<HTMLButtonElement>("button.pwa-thinking-process-row-action")!;
  action.focus();
  for (const [text, shown] of [["**", "**"], ["**Only a line**", "Only a line"], ["`", "`"]] as const) {
    view.update({ entries: [check, thinking(text)] });
    expect(entry.querySelector("button")).toBe(action);
    expect(document.activeElement).toBe(action);
    expect(action.querySelector(".pwa-thinking-tail")?.textContent).toBe(shown);
    expectAligned(rect(entry).height, timelineActionHeight());
  }
});

test("a default-collapsed Thinking-only group keeps its last title at completion without any detail exit", async () => {
  const view = await harness({ entries: [thinking()] });
  expect(view.head().textContent).toContain("Reviewing Pi Deck");
  expect(view.head().getAttribute("aria-expanded")).toBe("false");
  view.update({ entries: [thinking("**Reviewing Pi Deck**\nDetails.", false)], ended: true });
  expect(view.head().getAttribute("aria-expanded")).toBe("false");
  expect(view.head().textContent).toContain("Reviewing Pi Deck");
  expect(view.head().textContent).not.toBe(en.timeline.thinkingTrace);
  expect(view.root().querySelector(".pwa-process-details")).toBeNull();
});

test("a protected Thinking-only group keeps its last title and settles when protection ends", async () => {
  const view = await harness({ entries: [thinking()], protectedReading: true });
  expect(view.head().getAttribute("aria-expanded")).toBe("true");
  expect(view.head().textContent).toContain("Reviewing Pi Deck");
  view.update({ entries: [thinking("**Reviewing Pi Deck**\nDetails.", false)], ended: true, protectedReading: false });
  expect(view.head().getAttribute("aria-expanded")).toBe("false");
  expect(view.head().textContent).toContain("Reviewing Pi Deck");
  expect(view.head().textContent).not.toBe(en.timeline.thinkingTrace);
  const details = view.root().querySelector<HTMLElement>(".pwa-process-details")!;
  expect(details.dataset.exit).toBe("settle");
  expect(getComputedStyle(details).transitionDuration.split(", ")).toContain("0.28s");
  await expect.poll(() => view.root().querySelector(".pwa-process-details")).toBeNull();
});

test("an automatic collapse holds the whole heading until the height settles, then takes the latest visual", async () => {
  const view = await harness({ entries: [tool("check", "complete"), thinking("Reviewing Pi Deck\nDetails.")], protectedReading: true });
  const copy = currentCopy(view.head());
  const status = currentStatus(view.head());
  expect(view.head().getAttribute("aria-expanded")).toBe("true");
  expect(copy.textContent).toBe("Reviewing Pi Deck");
  view.update({ entries: [tool("check", "complete"), thinking("Pending summary\nDetails.")] });
  const finishedThinking = thinking("**New formal title**\nDetails.", false);
  view.update({ entries: [tool("check", "complete"), finishedThinking], ended: true, protectedReading: false });
  expect(view.head().getAttribute("aria-expanded")).toBe("false");
  expect(copy.textContent).toBe("Reviewing Pi Deck");
  expect(status.classList.contains("pwa-process-status-running")).toBe(true);
  expect(outgoing(status)).toBeNull();
  // 退出中的明细保持收起前的样子：标题仍在组头，不在淡出内容里重新出现。
  const details = view.root().querySelector<HTMLElement>(".pwa-process-details")!;
  expect(details.querySelector(".pwa-thinking-process-row[data-heading-in-head]")).not.toBeNull();
  expect(details.querySelector(".pwa-thinking-process-row-action .pwa-process-thinking-heading")).toBeNull();
  expect(details.querySelector(".pwa-thinking-process-row-action .pwa-thinking-tail")).not.toBeNull();
  view.update({ entries: [tool("check", "complete"), finishedThinking, tool("extra", "complete")] });
  await new Promise(resolve => setTimeout(resolve, THINKING_SUMMARY_WINDOW_MS));
  expect(details.isConnected).toBe(true);
  expect(copy.textContent).toBe("Reviewing Pi Deck");
  await expect.poll(() => view.root().querySelector(".pwa-process-details")).toBeNull();
  await expect.poll(() => copy.textContent).toBe(en.tools.groupCommand(2));
  expect(status.querySelector(".lucide-terminal")).not.toBeNull();
  expect(view.head().textContent).not.toContain(en.tools.groupCommand(1));
  await finish(view.head());
  expect(view.head().textContent).not.toContain("Reviewing Pi Deck");
});

test("a manual collapse uses the standard exit and keeps the current activity in the head", async () => {
  const view = await harness({ entries: [tool("check", "complete"), thinking()] });
  await openDetails(view);
  await page.elementLocator(view.head()).click();
  expect(view.head().getAttribute("aria-expanded")).toBe("false");
  const details = view.root().querySelector<HTMLElement>(".pwa-process-details")!;
  expect(details.dataset.exit).toBeUndefined();
  expect(getComputedStyle(details).transitionDuration.split(", ")).toContain("0.28s");
  // 收起后当前活动仍是运行中的思考，组头保持其标题。
  expect(view.head().textContent).toContain("Reviewing Pi Deck");
});

test("large text and reduced motion retain icon alignment without geometric title transitions", async () => {
  await page.viewport(320, 900);
  document.documentElement.style.setProperty("--pwa-text-body", "24px");
  await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  const view = await harness({ entries: [thinking("**Review**\nNote.")] });
  const title = () => view.root().querySelector<HTMLElement>(".pwa-process-thinking-heading")!;
  const left = round(rect(title()).left);
  // 运行中与结束后的纯思考组都由组头显示标题，图标槽与标题左缘保持不动。
  const slot = view.head().querySelector<HTMLElement>(".pwa-process-status-slot")!;
  expect(round(rect(slot).width)).toBe(24);
  expect(getComputedStyle(title()).fontSize).toBe("24px");
  await openDetails(view);
  expectAligned(rect(view.root().querySelector(".pwa-thinking-tail > span")!).left, rect(title()).left);
  await page.elementLocator(view.head()).click();
  view.update({ entries: [thinking("**Finished title**\nDetails.", false)], ended: true });
  expect(round(rect(title()).left)).toBe(left);
  expect(round(rect(slot).width)).toBe(24);
  expect(title().getAnimations({ subtree: true })).toHaveLength(0);
  expect(getComputedStyle(title()).transitionProperty).not.toMatch(/width|transform/);
  expect(view.head().scrollWidth).toBeLessThanOrEqual(view.head().clientWidth);
});
