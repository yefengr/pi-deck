import { useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { Menu, Popover } from "@mantine/core";
import { renderPwa } from "@/test/browser/render";
import { enableTouch, resetTouch, touch, touchDrag, touchOrigin, touchTap } from "@/test/browser/swipe";
import { COMPOSER_INLINE_DISMISS_EVENT } from "./use-outside-tap-guard";

const info = "Release check";
let presses = 0;
let picks = 0;
let dismissals = 0;
let switches = 0;
let inputClicks = 0;

function StatusPopover({ initiallyOpened = false }: { initiallyOpened?: boolean }) {
  const [opened, setOpened] = useState(initiallyOpened);
  return <Popover opened={opened} onChange={setOpened} position="bottom-end" withinPortal portalProps={{ target: ".pwa-root" }}>
    <Popover.Target><button type="button" onClick={() => setOpened((value) => !value)}>Status popover</button></Popover.Target>
    <Popover.Dropdown aria-label="Status popover"><span>{info}</span></Popover.Dropdown>
  </Popover>;
}

function Harness() {
  const [, setCount] = useState(0);
  return <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 160 }}>
    <StatusPopover />
    <Menu withinPortal portalProps={{ target: ".pwa-root" }} position="bottom-end">
      <Menu.Target><button type="button">Open menu</button></Menu.Target>
      <Menu.Dropdown><Menu.Item onClick={() => { picks += 1; }}>Pick</Menu.Item></Menu.Dropdown>
    </Menu>
    <button type="button" style={{ minHeight: 44 }} onClick={() => { presses += 1; setCount((count) => count + 1); }}>Outside action</button>
    <textarea aria-label="Outside field" />
  </div>;
}

const entries = ["Attachments", "Commands", "Model", "Computer", "Project"] as const;
type Entry = typeof entries[number];
const providerId = "composer-provider";
const outsideActions = ["Send", "Stop", "Message area", "Queue", "Other provider"];

// 独立 worktree 用冻结 DOM/事件契约验证守卫，不依赖并行任务尚未合入的面板组件。
function ComposerHarness({ initial = null, typed = false, upperPopover = false }: { initial?: Entry | null; typed?: boolean; upperPopover?: boolean }) {
  const [opened, setOpened] = useState<Entry | null>(initial);
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const inline = opened !== null && opened !== "Computer" && opened !== "Project";
  useLayoutEffect(() => {
    if (!panel) return;
    const dismiss = () => {
      dismissals += 1;
      flushSync(() => setOpened(null));
    };
    panel.addEventListener(COMPOSER_INLINE_DISMISS_EVENT, dismiss);
    return () => panel.removeEventListener(COMPOSER_INLINE_DISMISS_EVENT, dismiss);
  }, [panel]);
  const trigger = (entry: Entry) => <button type="button" data-composer-overlay-trigger={providerId} aria-expanded={opened === entry} onClick={() => {
    switches += 1;
    setOpened((current) => current === entry ? null : entry);
  }}>{entry}</button>;
  return <div style={{ display: "flex", flexDirection: "column", gap: 16, padding: 16 }}>
    {upperPopover ? <div style={{ marginBottom: 64 }}><StatusPopover initiallyOpened /></div> : null}
    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
      {entries.map((entry) => entry === "Computer" || entry === "Project"
        ? <Popover key={entry} opened={opened === entry} onChange={(value) => { if (!value) setOpened((current) => current === entry ? null : current); }} withinPortal portalProps={{ target: ".pwa-root" }}>
          <Popover.Target>{trigger(entry)}</Popover.Target>
          <Popover.Dropdown data-composer-overlay-scope={providerId} aria-label={`${entry} choices`}>{entry} choices</Popover.Dropdown>
        </Popover>
        : <span key={entry}>{trigger(entry)}</span>)}
    </div>
    {inline ? <div ref={setPanel} role="region" aria-label={`${opened} panel`} data-composer-inline-panel="open" data-composer-overlay-scope={providerId} data-composer-slash-typed={typed && opened === "Commands" ? "true" : undefined} style={{ minHeight: 44 }}>
      {opened} choices
    </div> : null}
    <textarea aria-label="Composer draft" className="pwa-composer-input" data-composer-overlay-scope={providerId} onClick={() => { inputClicks += 1; }} />
    <textarea aria-label="Other draft" className="pwa-composer-input" data-composer-overlay-scope="other" />
    {outsideActions.map((action) => <button key={action} type="button" className="pwa-button" aria-expanded={action === "Queue" || action === "Other provider" ? true : undefined} data-composer-overlay-trigger={action === "Other provider" ? "other" : undefined} onClick={() => { presses += 1; }}>{action}</button>)}
  </div>;
}

const inlinePanel = () => document.querySelector<HTMLElement>('[data-composer-inline-panel="open"]');
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const visible = (element: HTMLElement | null) => !!element && !element.closest("[inert]") && element.getClientRects().length > 0;

async function mount() {
  const screen = await renderPwa(<Harness />);
  const trigger = screen.getByRole("button", { name: "Status popover" });
  const outside = screen.getByRole("button", { name: "Outside action" });
  return { screen, trigger, outside };
}
async function openInfo(trigger: Awaited<ReturnType<typeof mount>>["trigger"]) {
  await touchTap(touchOrigin(trigger.element()));
  await expect.poll(() => visible(dialog())).toBe(true);
}

beforeEach(async () => {
  presses = 0;
  picks = 0;
  dismissals = 0;
  switches = 0;
  inputClicks = 0;
  await page.viewport(390, 844);
  await enableTouch();
});
afterEach(async () => {
  await resetTouch();
  await page.viewport(1280, 900);
});

test("a touch tap outside an open popover only closes it, and the next tap reaches the control", async () => {
  const { trigger, outside } = await mount();
  await openInfo(trigger);
  await touchTap(touchOrigin(outside.element()));
  await expect.poll(() => visible(dialog())).toBe(false);
  expect(presses).toBe(0);
  await touchTap(touchOrigin(outside.element()));
  await expect.poll(() => presses).toBe(1);
});

test("a swallowed tap does not move focus into a field outside the popover", async () => {
  const { screen, trigger } = await mount();
  await openInfo(trigger);
  const field = screen.getByRole("textbox", { name: "Outside field" }).element();
  await touchTap(touchOrigin(field));
  await expect.poll(() => visible(dialog())).toBe(false);
  expect(document.activeElement).not.toBe(field);
});

test("tapping the popover's own trigger closes it and leaves later taps alone", async () => {
  const { trigger, outside } = await mount();
  await openInfo(trigger);
  await touchTap(touchOrigin(trigger.element()));
  await expect.poll(() => visible(dialog())).toBe(false);
  await touchTap(touchOrigin(outside.element()));
  await expect.poll(() => presses).toBe(1);
});

test("taps inside the open menu still activate its items", async () => {
  const { screen, outside } = await mount();
  await touchTap(touchOrigin(screen.getByRole("button", { name: "Open menu" }).element()));
  const item = screen.getByRole("menuitem", { name: "Pick" });
  await expect.element(item).toBeVisible();
  await touchTap(touchOrigin(item.element()));
  await expect.poll(() => picks).toBe(1);
  await expect.poll(() => document.querySelector('[role="menu"]')).toBeNull();
  await touchTap(touchOrigin(outside.element()));
  await expect.poll(() => presses).toBe(1);
});

test("a scroll gesture outside the popover closes it without eating the following tap", async () => {
  const { trigger, outside } = await mount();
  await openInfo(trigger);
  await touchDrag(touchOrigin(outside.element()), 0, -120);
  await expect.poll(() => visible(dialog())).toBe(false);
  expect(presses).toBe(0);
  await touchTap(touchOrigin(outside.element()));
  await expect.poll(() => presses).toBe(1);
});

const entryPairs = entries.flatMap((from) => entries.filter((to) => to !== from).map((to) => [from, to] as const));

test.each(entryPairs)("same-provider %s to %s switches on a single touch", async (from, to) => {
  const screen = await renderPwa(<ComposerHarness />);
  const first = screen.getByRole("button", { name: from, exact: true });
  const second = screen.getByRole("button", { name: to, exact: true });
  await touchTap(touchOrigin(first.element()));
  await expect.element(first).toHaveAttribute("aria-expanded", "true");
  await touchTap(touchOrigin(second.element()));
  await expect.element(second).toHaveAttribute("aria-expanded", "true");
  await expect.element(first).toHaveAttribute("aria-expanded", "false");
  expect(switches).toBe(2);
  expect(dismissals).toBe(0);
});

test.each(outsideActions)("first touch on %s dismisses inline panel without feedback or a following click", async (action) => {
  const screen = await renderPwa(<ComposerHarness initial="Model" />);
  const button = screen.getByRole("button", { name: action, exact: true }).element();
  const panel = inlinePanel()!;
  const events: Event[] = [];
  panel.closest(".pwa-root")!.addEventListener(COMPOSER_INLINE_DISMISS_EVENT, (event) => events.push(event), { once: true });
  await touch("touchStart", [touchOrigin(button)]);
  expect(inlinePanel()).toBeNull();
  expect(dismissals).toBe(1);
  expect(events).toHaveLength(1);
  expect(events[0].target).toBe(panel);
  expect(events[0].bubbles).toBe(true);
  expect(button.hasAttribute("data-pwa-pressed")).toBe(false);
  await touch("touchEnd", []);
  // 即使浏览器仍送达合成 click，也须在捕获阶段吞掉。
  expect(button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))).toBe(false);
  expect(presses).toBe(0);
  await touchTap(touchOrigin(button));
  await expect.poll(() => presses).toBe(1);
});

test("typed slash completion lets the same provider textarea keep editing", async () => {
  const screen = await renderPwa(<ComposerHarness initial="Commands" typed />);
  const input = screen.getByRole("textbox", { name: "Composer draft" }).element();
  await touchTap(touchOrigin(input));
  expect(inlinePanel()).not.toBeNull();
  expect(dismissals).toBe(0);
  expect(inputClicks).toBe(1);
  expect(document.activeElement).toBe(input);
});

test.each(["button-opened", "other-provider"])("textarea whitelist excludes %s", async (mode) => {
  const screen = await renderPwa(<ComposerHarness initial="Commands" typed={mode === "other-provider"} />);
  const input = screen.getByRole("textbox", { name: mode === "other-provider" ? "Other draft" : "Composer draft" }).element();
  await touchTap(touchOrigin(input));
  expect(inlinePanel()).toBeNull();
  expect(dismissals).toBe(1);
  expect(document.activeElement).not.toBe(input);
  expect(inputClicks).toBe(0);
});

test("an unrelated top popover never lets a lower expanded composer trigger through", async () => {
  const screen = await renderPwa(<ComposerHarness initial="Model" upperPopover />);
  const model = screen.getByRole("button", { name: "Model", exact: true });
  await expect.poll(() => visible(dialog())).toBe(true);
  await expect.element(model).toHaveAttribute("aria-expanded", "true");
  await touchTap(touchOrigin(model.element()));
  await expect.poll(() => visible(dialog())).toBe(false);
  await expect.element(model).toHaveAttribute("aria-expanded", "true");
  expect(inlinePanel()).not.toBeNull();
  expect(switches).toBe(0);
  expect(dismissals).toBe(0);
  await touchTap(touchOrigin(model.element()));
  await expect.element(model).toHaveAttribute("aria-expanded", "false");
  expect(switches).toBe(1);
});

test("an expanded queue control is not the ordinary portal's own trigger", async () => {
  const screen = await renderPwa(<ComposerHarness initial="Computer" />);
  const computer = screen.getByRole("button", { name: "Computer", exact: true });
  const queue = screen.getByRole("button", { name: "Queue", exact: true });
  await expect.poll(() => visible(dialog())).toBe(true);
  await touchTap(touchOrigin(queue.element()));
  await expect.element(computer).toHaveAttribute("aria-expanded", "false");
  await expect.poll(() => visible(dialog())).toBe(false);
  expect(presses).toBe(0);
  await touchTap(touchOrigin(queue.element()));
  await expect.poll(() => presses).toBe(1);
});

test("an ordinary portal can identify its own trigger by Mantine labelledby ownership", async () => {
  const { trigger } = await mount();
  await openInfo(trigger);
  trigger.element().removeAttribute("aria-controls");
  await touchTap(touchOrigin(trigger.element()));
  await expect.poll(() => visible(dialog())).toBe(false);
});

test.each(["inert", "aria-hidden", "empty-rect"])("inline panels marked %s do not swallow touches", async (state) => {
  const screen = await renderPwa(<ComposerHarness initial="Model" />);
  const panel = inlinePanel()!;
  if (state === "inert") panel.inert = true;
  else if (state === "aria-hidden") panel.setAttribute("aria-hidden", "true");
  else panel.style.display = "none";
  await touchTap(touchOrigin(screen.getByRole("button", { name: "Send", exact: true }).element()));
  expect(dismissals).toBe(0);
  expect(presses).toBe(1);
});

test("a mouse click outside still closes the popover and activates the control", async () => {
  await resetTouch();
  const { trigger, outside } = await mount();
  await trigger.click();
  await expect.poll(() => visible(dialog())).toBe(true);
  await userEvent.click(outside);
  await expect.poll(() => visible(dialog())).toBe(false);
  expect(presses).toBe(1);
});
