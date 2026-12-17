import { useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";
import { ActionIcon, Badge, Button, Menu, NavLink, TextInput, UnstyledButton } from "@mantine/core";
import { Copy } from "lucide-react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { renderPwa } from "@/test/browser/render";
import { setLanguagePreference } from "@/lib/i18n";
import { APPEARANCE_STORAGE_KEY } from "@/lib/ui/appearance";
import { MessageComposer } from "./message-composer";
import { usePwaAppearance } from "./pwa-appearance";
import { usePwaMenuTransition } from "./use-pwa-motion";
import { PRESS_ROW_DELAY_MS, PRESS_ROW_SLOP_PX } from "./use-pwa-press-feedback";
import { ComputerRow } from "./workspace-device-control";
import { enableTouch, touchOrigin, touchTap, viewportPoint } from "@/test/browser/swipe";

const setMotion = (reduce: boolean) => cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" }] });
const matrix = (element: Element, pseudo?: string) => new DOMMatrix(getComputedStyle(element, pseudo).transform === "none" ? undefined : getComputedStyle(element, pseudo).transform);
const rect = (element: Element) => {
  const { left, top, width, height } = element.getBoundingClientRect();
  return [left, top, width, height].map(Math.round);
};

beforeEach(() => { setLanguagePreference("en"); });
afterEach(async () => {
  await userEvent.keyboard("{/Space}");
  await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
  localStorage.removeItem(APPEARANCE_STORAGE_KEY);
  setLanguagePreference("system");
  await page.viewport(1280, 900);
});

const focusCases = [1280, 390].flatMap(width => (["light", "dark"] as const).map(appearance => ({ width, appearance })));

test.each(focusCases)("draws one outer keyboard outline around each visual control at $width px in $appearance", async ({ width, appearance }) => {
  await page.viewport(width, 900);
  localStorage.setItem(APPEARANCE_STORAGE_KEY, appearance);
  const screen = await renderPwa(<div data-testid="focus-controls" style={{ color: "var(--pwa-accent)" }}>
    <button type="button">Focus start</button>
    <Button>Primary focus</Button>
    <Button variant="default">Secondary focus</Button>
    <Button variant="transparent">Text focus</Button>
    <Button variant="outline">Danger focus</Button>
    <UnstyledButton>Unstyled focus</UnstyledButton>
    <Button component="a" href="#focus-controls">Link focus</Button>
    <ActionIcon aria-label="Icon focus"><Copy size={16} /></ActionIcon>
    <UnstyledButton className="pwa-composer-model">Model focus</UnstyledButton>
    <TextInput className="pwa-input" label="Input focus" />
  </div>);
  await expect.poll(() => document.documentElement.dataset.mantineColorScheme).toBe(appearance);
  const accent = getComputedStyle(screen.getByTestId("focus-controls").element()).color;
  screen.getByRole("button", { name: "Focus start", exact: true }).element().focus();
  const targets = [
    ...["Primary focus", "Secondary focus", "Text focus", "Danger focus", "Unstyled focus"].map(name => [screen.getByRole("button", { name, exact: true })] as const),
    [screen.getByRole("link", { name: "Link focus", exact: true })],
    [screen.getByRole("button", { name: "Icon focus", exact: true }), "::after", "8px"],
    [screen.getByRole("button", { name: "Model focus", exact: true }), "::before", "6px"],
    [screen.getByRole("textbox", { name: "Input focus", exact: true })],
  ] as const;
  for (const [target, pseudo, visualInset] of targets) {
    await userEvent.tab();
    await expect.element(target).toHaveFocus();
    const element = target.element();
    expect(element.matches(":focus-visible")).toBe(true);
    const style = getComputedStyle(element, pseudo);
    expect([style.outlineStyle, style.outlineWidth, style.outlineColor, style.outlineOffset]).toEqual(["solid", "2px", accent, "0px"]);
    if (pseudo) {
      expect(getComputedStyle(element).outlineStyle).toBe("none");
      expect([style.top, style.bottom]).toEqual([visualInset, visualInset]);
      expect(element.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    }
  }
});

test("keeps shared keyboard focus visible in forced colors", async () => {
  await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
  const screen = await renderPwa(<><button type="button">Focus start</button><Button>High contrast focus</Button></>);
  screen.getByRole("button", { name: "Focus start", exact: true }).element().focus();
  await userEvent.tab();
  const target = screen.getByRole("button", { name: "High contrast focus", exact: true });
  await expect.element(target).toHaveFocus();
  expect(target.element().matches(":focus-visible")).toBe(true);
  expect(getComputedStyle(target.element()).outlineStyle).toBe("solid");
  expect(getComputedStyle(target.element()).outlineWidth).toBe("2px");
});

test.each([false, true])("icon focus matches the resting disc and filled press retains accent (touch=%s)", async touch => {
  if (touch) await enableTouch();
  const screen = await renderPwa(<div style={{ fontSize: 21, color: "var(--pwa-accent-active)" }} data-testid="accent">
    <ActionIcon aria-label="Control"><Copy size={20} /></ActionIcon>
    <ActionIcon aria-label="Error" className="pwa-status-error-dismiss"><Copy size={16} /></ActionIcon>
    <ActionIcon aria-label="Send" variant="filled"><Copy size={20} /></ActionIcon>
  </div>);
  try {
    for (const label of ["Control", "Error", "Send"]) {
      const button = screen.getByRole("button", { name: label, exact: true }).element();
      await userEvent.keyboard("{Tab}");
      expect(document.activeElement).toBe(button);
      const disc = getComputedStyle(button, "::before");
      expect.soft(disc.width).toBe(label === "Control" ? touch ? "34px" : "32px" : "36px");
      expect.soft(getComputedStyle(button, "::after").top).toBe(disc.top);
      if (label !== "Send") continue;
      button.setAttribute("data-pwa-pressed", "");
      await expect.poll(() => disc.backgroundColor).toBe(getComputedStyle(screen.getByTestId("accent").element()).color);
    }
  } finally { await screen.unmount(); }
});

test("dragging off a filled control restores its resting color before mouseup", async () => {
  const screen = await renderPwa(<div style={{ padding: 60, color: "var(--pwa-accent-active)" }} data-testid="ink">
    <ActionIcon aria-label="Filled control" variant="filled"><Copy size={20} /></ActionIcon>
  </div>);
  const target = screen.getByRole("button", { name: "Filled control" }).element();
  const fill = () => getComputedStyle(target, "::before").backgroundColor;
  const { x, y } = viewportPoint(touchOrigin(target));
  const mouse = (type: "mouseMoved" | "mousePressed" | "mouseReleased", offset = 0) => cdp().send("Input.dispatchMouseEvent", {
    type, x: x + offset, y, button: "left", clickCount: 1,
  });
  try {
    await mouse("mouseMoved", 55);
    const resting = fill();
    await mouse("mouseMoved");
    await mouse("mousePressed");
    await expect.poll(fill).toBe(getComputedStyle(screen.getByTestId("ink").element()).color);
    await mouse("mouseMoved", 55);
    await expect.poll(fill).toBe(resting);
  } finally { await mouse("mouseReleased", 55); await screen.unmount(); }
});

test("ordinary touch focus does not acquire a shared keyboard outline", async () => {
  await page.viewport(390, 844);
  await enableTouch();
  const screen = await renderPwa(<Button>Touch focus</Button>);
  const target = screen.getByRole("button", { name: "Touch focus", exact: true }).element();
  await touchTap(touchOrigin(target));
  await expect.poll(() => document.activeElement).toBe(target);
  expect(target.matches(":focus-visible")).toBe(false);
  expect(getComputedStyle(target).outlineStyle).toBe("none");
});

test("presses only internal Button and ActionIcon layers while target geometry stays fixed", async () => {
  const screen = await renderPwa(<><ActionIcon aria-label="Icon fixture"><Copy size={16} /></ActionIcon><Button>Button fixture</Button></>);
  for (const [label, selector, scale] of [["Icon fixture", ".mantine-ActionIcon-icon", 0.97], ["Button fixture", ".mantine-Button-inner", 0.98]] as const) {
    const target = screen.getByRole("button", { name: label }).element() as HTMLButtonElement;
    const drawing = target.querySelector(selector)!;
    const before = rect(target);
    target.focus();
    await userEvent.keyboard("{Space>}");
    await expect.poll(() => matrix(drawing).m11).toBeCloseTo(scale, 2);
    expect(rect(target)).toEqual(before);
    expect(matrix(target).m42).toBe(0);
    expect(matrix(target).m11).toBe(1);
    if (label === "Icon fixture") {
      expect(matrix(target, "::before").m11).toBeCloseTo(0.97, 2);
      expect(matrix(target, "::after").m11).toBe(1);
      expect(before[2]).toBeGreaterThanOrEqual(44);
      expect(before[3]).toBeGreaterThanOrEqual(44);
    }
    await userEvent.keyboard("{/Space}");
    await expect.poll(() => matrix(drawing).m11).toBe(1);
    expect(rect(target)).toEqual(before);
  }
});

test("runtime reduced motion and disabling a held button reset the drawing without moving focus", async () => {
  let setDisabled!: (value: boolean) => void;
  function Fixture() {
    const [disabled, update] = useState(false);
    useLayoutEffect(() => { setDisabled = update; }, [update]);
    return <ActionIcon aria-label="Held fixture" disabled={disabled}><Copy size={16} /></ActionIcon>;
  }
  const screen = await renderPwa(<Fixture />);
  const target = screen.getByRole("button", { name: "Held fixture" }).element() as HTMLButtonElement;
  const drawing = target.querySelector(".mantine-ActionIcon-icon")!;
  const before = rect(target);
  target.focus();
  await userEvent.keyboard("{Space>}");
  await expect.poll(() => matrix(drawing).m11).toBeCloseTo(0.97, 2);
  await setMotion(true);
  await expect.poll(() => matrix(drawing).m11).toBe(1);
  expect(matrix(target, "::before").m11).toBe(1);
  expect(rect(target)).toEqual(before);
  expect(document.activeElement).toBe(target);
  await userEvent.keyboard("{/Space}");
  await setMotion(false);
  await userEvent.keyboard("{Space>}");
  await expect.poll(() => matrix(drawing).m11).toBeCloseTo(0.97, 2);
  flushSync(() => setDisabled(true));
  expect(matrix(drawing).m11).toBe(1);
  expect(matrix(target, "::before").m11).toBe(1);
  expect(rect(target)).toEqual(before);
  await screen.unmount();
});

test.each(["touch", "pen"] as const)("%s press state clears on cancel, leave, a second pointer, disable and unmount without cancelling native events", async pointerType => {
  let disable!: (value: boolean) => void;
  let show!: (value: boolean) => void;
  function Fixture() {
    const [disabled, setDisabled] = useState(false);
    const [shown, setShown] = useState(true);
    useLayoutEffect(() => { disable = setDisabled; show = setShown; }, []);
    return shown ? <ActionIcon aria-label="Touch fixture" disabled={disabled}><Copy size={16} /></ActionIcon> : null;
  }
  const screen = await renderPwa(<Fixture />);
  const target = screen.getByRole("button", { name: "Touch fixture" }).element() as HTMLButtonElement;
  const drawing = target.querySelector(".mantine-ActionIcon-icon")!;
  const bounds = target.getBoundingClientRect();
  const dispatch = (type: string, init: PointerEventInit = {}) => {
    const event = new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType, isPrimary: true, button: 0, clientX: bounds.left + 10, clientY: bounds.top + 10, ...init });
    target.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  };
  const start = () => { dispatch("pointerdown"); expect(target.hasAttribute("data-pwa-pressed")).toBe(true); };
  start();
  await expect.poll(() => matrix(drawing).m11).toBeCloseTo(0.97, 2);
  await expect.poll(() => getComputedStyle(target, "::before").backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  dispatch("pointercancel");
  await expect.poll(() => getComputedStyle(target, "::before").backgroundColor).toBe("rgba(0, 0, 0, 0)");
  expect(target.hasAttribute("data-pwa-pressed")).toBe(false);
  await expect.poll(() => matrix(drawing).m11).toBe(1);
  start();
  dispatch("pointermove", { clientX: bounds.left - 1 });
  expect(target.hasAttribute("data-pwa-pressed")).toBe(false);
  start();
  dispatch("pointerdown", { pointerId: 2, isPrimary: false });
  expect(target.hasAttribute("data-pwa-pressed")).toBe(false);
  start();
  flushSync(() => disable(true));
  await expect.poll(() => target.hasAttribute("data-pwa-pressed")).toBe(false);
  expect(matrix(drawing).m11).toBe(1);
  flushSync(() => disable(false));
  start();
  flushSync(() => show(false));
  await expect.poll(() => target.hasAttribute("data-pwa-pressed")).toBe(false);
  flushSync(() => show(true));
  const replacement = screen.getByRole("button", { name: "Touch fixture" }).element();
  replacement.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 3, pointerType, isPrimary: true, button: 0 }));
  expect(replacement.hasAttribute("data-pwa-pressed")).toBe(true);
  await screen.unmount();
  expect(replacement.hasAttribute("data-pwa-pressed")).toBe(false);
});

test("rows show the pressed fill after a delay, drop it once the finger slides, and flash it for a quick tap", async () => {
  const screen = await renderPwa(<div style={{ width: 280 }}>
    <button type="button" className="pwa-settings-row pwa-settings-row-button">Row fixture</button>
  </div>);
  const row = screen.getByRole("button", { name: "Row fixture" }).element() as HTMLButtonElement;
  const bounds = row.getBoundingClientRect();
  const dispatch = (type: string, dx = 0, dy = 0) => row.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, pointerType: "touch", isPrimary: true, button: 0, clientX: bounds.left + 20 + dx, clientY: bounds.top + 20 + dy }));
  const pressed = () => row.hasAttribute("data-pwa-pressed");
  const fill = () => getComputedStyle(row, "::after").backgroundColor;
  const resting = fill();

  // 按住：延迟结束后才出现，松手即撤销。
  dispatch("pointerdown");
  expect(pressed()).toBe(false);
  await expect.poll(pressed).toBe(true);
  await expect.poll(fill).not.toBe(resting);
  dispatch("pointerup");
  expect(pressed()).toBe(false);

  // 滑动起手：延迟期间移动超过容差，之后不再出现。
  dispatch("pointerdown");
  dispatch("pointermove", 0, PRESS_ROW_SLOP_PX + 2);
  await new Promise((resolve) => setTimeout(resolve, PRESS_ROW_DELAY_MS + 80));
  expect(pressed()).toBe(false);
  dispatch("pointerup", 0, PRESS_ROW_SLOP_PX + 2);
  expect(pressed()).toBe(false);

  // 浏览器接管成滚动（pointercancel）：不补显。
  dispatch("pointerdown");
  dispatch("pointercancel");
  expect(pressed()).toBe(false);

  // 轻点：延迟未到就松手，补显后自行撤销。
  dispatch("pointerdown");
  dispatch("pointerup");
  expect(pressed()).toBe(true);
  await expect.poll(pressed).toBe(false);

  // 鼠标不走这条路径。
  row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 2, pointerType: "mouse", isPrimary: true, button: 0, clientX: bounds.left + 20, clientY: bounds.top + 20 }));
  await new Promise((resolve) => setTimeout(resolve, PRESS_ROW_DELAY_MS + 80));
  expect(pressed()).toBe(false);
});

function ComposerFixture() {
  const [draft, setDraft] = useState("Draft survives its container resizing");
  const [width, setWidth] = useState(320);
  const { setAppearance } = usePwaAppearance();
  const model = { id: "long-model-fixture", name: "A deliberately long model name for a narrow desktop panel", provider: "fixture", reasoning: true, context_window: 200_000, vision: true };
  return <div style={{ width: "100%" }}>
    <button type="button" onClick={() => setAppearance("light")}>Light fixture</button>
    <button type="button" onClick={() => setAppearance("dark")}>Dark fixture</button>
    <button type="button" onClick={() => setWidth(800)}>Widen fixture</button>
    <div data-testid="composer-container" style={{ width, maxWidth: "100%" }}>
      <MessageComposer enterSends={false} attachments={[]} canAttach sendingAttachments={false} attachmentNotice="Attachment limit fixture" isOnline isWorking={false} stopping={false}
        draft={draft} onDraftChange={setDraft} onSend={() => {}} onStop={() => {}} onAddFiles={() => {}} onRemoveAttachment={() => {}} onRetryAttachment={() => {}}
        commandModels={[model]} commandCurrentModel={model} commandCurrentModelFallback={null} commandThinking="high" commandPendingAction={null}
        onCompactSession={() => {}} onSetModel={() => {}} onSetThinking={() => {}} onCommandsOpen={() => {}} />
    </div>
  </div>;
}

test("Composer owns its radius and light elevation without changing the shared radius or notice source", async () => {
  const screen = await renderPwa(<ComposerFixture />);
  await screen.getByRole("button", { name: "Light fixture" }).click();
  const card = document.querySelector<HTMLElement>(".pwa-composer-card")!;
  await expect.poll(() => getComputedStyle(card).boxShadow).not.toBe("none");
  expect(getComputedStyle(card).borderRadius).toBe("32px");
  expect(getComputedStyle(document.documentElement).getPropertyValue("--pwa-radius-lg").trim()).toBe("12px");
  const notice = screen.getByText("Attachment limit fixture").element();
  // 提示行位于输入框卡片内、文本框之上（DESIGN「Composer」）。
  expect(card.contains(notice)).toBe(true);
  // 提示行以高度过渡进入，结束后再比较位置。
  await expect.poll(() => notice.getBoundingClientRect().bottom <= card.querySelector<HTMLElement>(".pwa-composer-input")!.getBoundingClientRect().top).toBe(true);
  await screen.getByRole("button", { name: "Dark fixture" }).click();
  await expect.poll(() => getComputedStyle(card).boxShadow).toBe("none");
  expect(getComputedStyle(card).borderRadius).toBe("32px");
  expect(getComputedStyle(card).borderTopWidth).toBe(getComputedStyle(document.documentElement).getPropertyValue("--pwa-hairline").trim());
});

test.each([1280, 390])("shared radii stay 4/8/12 with a concentric 32px Composer and 12px panels across appearances at width %s", async width => {
  await page.viewport(width, 900);
  const screen = await renderPwa(<>
    <Button data-testid="radius-button">Radius fixture</Button>
    <TextInput aria-label="Radius input fixture" />
    <Badge data-testid="radius-badge">Badge fixture</Badge>
    <Badge className="pwa-presence-label" data-testid="radius-presence">Online fixture</Badge>
    <Badge className="pwa-current-label" data-testid="radius-current">Current fixture</Badge>
    <MenuFixture />
    <ComposerFixture />
  </>);
  // 常规按钮的圆角随指针类型切换：纯细指针为 8，存在粗指针时为胶囊（单行高 44 的一半）；与按钮高度同一判定。
  const rootStyle = getComputedStyle(document.documentElement);
  const buttonRadius = rootStyle.getPropertyValue("--pwa-button-radius").trim();
  expect(buttonRadius).toBe(rootStyle.getPropertyValue("--pwa-button-height").trim() === "36px" ? "8px" : "22px");
  const radii = [
    [screen.getByTestId("radius-button").element(), buttonRadius],
    [screen.getByRole("textbox", { name: "Radius input fixture" }).element(), "8px"],
    [screen.getByTestId("radius-badge").element(), "4px"],
    // 状态标签为胶囊（DESIGN「圆角」）。
    [screen.getByTestId("radius-presence").element(), "999px"],
    [screen.getByTestId("radius-current").element(), "999px"],
    [document.querySelector(".pwa-nav-session")!, "8px"],
    [document.querySelector(".pwa-composer-card")!, "32px"],
  ] as const;
  for (const appearance of ["Light fixture", "Dark fixture"]) {
    await screen.getByRole("button", { name: appearance }).click();
    for (const [element, radius] of radii) expect(getComputedStyle(element).borderRadius).toBe(radius);
    const root = getComputedStyle(document.documentElement);
    for (const [token, value] of [["xs", "4px"], ["md", "8px"], ["lg", "12px"], ["xl", "16px"], ["composer", "32px"], ["toast", "22px"], ["pill", "999px"]]) {
      expect(root.getPropertyValue(`--pwa-radius-${token}`).trim()).toBe(value);
    }
    const icon = document.querySelector(".pwa-composer-send")!;
    expect(getComputedStyle(icon).borderRadius).toBe("50%");
    expect(getComputedStyle(icon, "::before").borderRadius).toBe("50%");
    expect(rect(icon).slice(2)).toEqual([44, 44]);
    const trigger = screen.getByRole("button", { name: "Menu fixture" }).element() as HTMLButtonElement;
    trigger.focus();
    await screen.getByRole("button", { name: "Menu fixture" }).click();
    const row = screen.getByRole("menuitem", { name: "One line fixture" }).element();
    // 面板与菜单行同心：面板圆角 12 = 菜单行 8 + 面板内边距 4。
    const panel = getComputedStyle(document.querySelector(".pwa-menu-motion")!);
    expect([panel.borderRadius, panel.paddingTop, panel.paddingLeft]).toEqual(["12px", "4px", "4px"]);
    expect(getComputedStyle(row).borderRadius).toBe("8px");
    expect(getComputedStyle(row, "::before").borderRadius).toBe("8px");
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector(".pwa-menu-motion")).toBeNull();
    await expect.poll(() => document.activeElement).toBe(trigger);
  }
});

test("a narrow Composer adapts to its own container even on desktop without shrinking targets or clearing the draft", async () => {
  await page.viewport(1440, 900);
  const screen = await renderPwa(<ComposerFixture />);
  const container = screen.getByTestId("composer-container").element();
  const card = document.querySelector<HTMLElement>(".pwa-composer-card")!;
  const chip = screen.getByRole("button", { name: /Model and thinking settings.*thinking level high/ }).element();
  expect(chip.textContent).toBe("A deliberately long model name for a narrow desktop panel");
  const name = chip.querySelector<HTMLElement>(".pwa-composer-model-name")!;
  expect(getComputedStyle(name).textOverflow).toBe("ellipsis");
  expect(name.scrollWidth).toBeGreaterThan(name.clientWidth);
  for (const button of card.querySelectorAll(".pwa-composer-footer button:not([hidden])")) {
    const bounds = button.getBoundingClientRect();
    expect(Math.round(bounds.width)).toBeGreaterThanOrEqual(44);
    expect(Math.round(bounds.height)).toBeGreaterThanOrEqual(44);
    expect(Math.round(bounds.left)).toBeGreaterThanOrEqual(Math.round(card.getBoundingClientRect().left));
    expect(Math.round(bounds.right)).toBeLessThanOrEqual(Math.round(card.getBoundingClientRect().right));
  }
  expect(Math.round(card.getBoundingClientRect().right)).toBeLessThanOrEqual(Math.round(container.getBoundingClientRect().right));
  await screen.getByRole("button", { name: "Widen fixture" }).click();
  await expect.poll(() => name.clientWidth).toBeGreaterThan(0);
  expect(chip.textContent).not.toContain(" · high");
  expect((screen.getByRole("textbox").element() as HTMLTextAreaElement).value).toBe("Draft survives its container resizing");
});

function MenuFixture({ position = "top-start", onControl }: { position?: "top-start" | "bottom-end"; onControl?: (update: (opened: boolean) => void) => void }) {
  const [opened, setOpened] = useState(false);
  useLayoutEffect(() => { onControl?.(setOpened); }, [onControl]);
  const transition = usePwaMenuTransition();
  return <div style={{ position: "fixed", left: 80, top: 400 }}>
    <Menu radius="lg" opened={opened} onChange={setOpened} position={position} withinPortal portalProps={{ target: ".pwa-root" }} returnFocus transitionProps={transition}>
      <Menu.Target><Button>Menu fixture</Button></Menu.Target>
      <Menu.Dropdown className="pwa-menu-motion" inert={!opened}>
        <Menu.Item data-selected>One line fixture</Menu.Item>
        <Menu.Item><span className="pwa-command-copy"><span>Two line fixture</span><small>Secondary fixture</small></span></Menu.Item>
      </Menu.Dropdown>
    </Menu>
    <NavLink className="pwa-nav-session" classNames={{ body: "pwa-nav-link-body", label: "pwa-nav-link-label", description: "pwa-nav-link-description" }} component="button" label="Session fixture" description="Secondary navigation fixture" />
  </div>;
}

async function sampleMenu(windowMs: number) {
  const result = { maxShift: 0, minScale: 1, minOpacity: 1 };
  const end = performance.now() + windowMs;
  await new Promise<void>(resolve => {
    const tick = () => {
      const node = document.querySelector(".pwa-menu-motion");
      if (node) {
        const transform = matrix(node);
        result.maxShift = Math.max(result.maxShift, Math.abs(transform.m41), Math.abs(transform.m42));
        result.minScale = Math.min(result.minScale, transform.m11);
        result.minOpacity = Math.min(result.minOpacity, Number(getComputedStyle(node).opacity));
      }
      if (performance.now() < end) requestAnimationFrame(tick); else resolve();
    };
    tick();
  });
  return result;
}

test.each([false, true])("action menu uses actual anchor, semantic timing and stationary reduced motion (reduce=%s)", async reduce => {
  await setMotion(reduce);
  let setOpened!: (opened: boolean) => void;
  const screen = await renderPwa(<MenuFixture onControl={update => { setOpened = update; }} />);
  const entering = sampleMenu(300);
  flushSync(() => setOpened(true));
  await expect.poll(() => document.querySelector(".pwa-menu-motion")).not.toBeNull();
  const menu = document.querySelector<HTMLElement>(".pwa-menu-motion")!;
  await expect.poll(() => getComputedStyle(menu).opacity).toBe("1");
  expect(menu.dataset.position).toBe("top-start");
  // 上方左对齐：从触发按钮所在的左下角展开。
  const [originX, originY] = getComputedStyle(menu).transformOrigin.split(" ").map(parseFloat);
  expect(Math.round(originX)).toBe(0);
  expect(Math.round(originY)).toBe(Math.round(menu.offsetHeight));
  expect(parseFloat(getComputedStyle(menu).transitionDuration)).toBe(reduce ? 0.12 : 0.24);
  const enter = await entering;
  expect(enter.minOpacity).toBeLessThan(1);
  expect(enter.maxShift).toBe(0);
  if (reduce) expect(enter.minScale).toBe(1);
  else expect(enter.minScale).toBeLessThan(1);
  flushSync(() => setOpened(false));
  expect(menu.hasAttribute("inert")).toBe(true);
  await expect.poll(() => menu.style.opacity).toBe("0");
  expect(parseFloat(getComputedStyle(menu).transitionDuration)).toBe(reduce ? 0.12 : 0.16);
  expect(getComputedStyle(menu).transitionTimingFunction).toBe(reduce ? "cubic-bezier(0.2, 0, 0, 1)" : "cubic-bezier(0.3, 0, 1, 1)");
  await expect.poll(() => document.querySelector(".pwa-menu-motion")).toBeNull();
  await screen.unmount();
});

test("fine and coarse input change visual density without overlapping 44px menu targets or clipping two-line navigation", async () => {
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
  // Linux headless 禁用触控模拟后会报告 pointer: none 且无法恢复，fine 断言只在存在鼠标指针时执行。
  const fine = matchMedia("(pointer: fine)").matches;
  const screen = await renderPwa(<MenuFixture position="bottom-end" />);
  await screen.getByRole("button", { name: "Menu fixture" }).click();
  const row = screen.getByRole("menuitem", { name: "One line fixture" }).element();
  const second = screen.getByRole("menuitem", { name: "Two line fixture Secondary fixture" }).element();
  const navigation = document.querySelector<HTMLElement>(".pwa-nav-session")!;
  const description = navigation.querySelector<HTMLElement>(".pwa-nav-link-description")!;
  await expect.poll(() => getComputedStyle(document.querySelector(".pwa-menu-motion")!).opacity).toBe("1");
  expect(Math.round(row.getBoundingClientRect().bottom)).toBeLessThanOrEqual(Math.round(second.getBoundingClientRect().top));
  const fineHeight = Math.round(navigation.getBoundingClientRect().height);
  if (fine) {
    expect(Math.round(row.getBoundingClientRect().height)).toBe(44);
    expect(Math.round(parseFloat(getComputedStyle(row, "::before").height))).toBe(40);
    const point = { x: row.getBoundingClientRect().left + 8, y: row.getBoundingClientRect().top + 1 };
    expect(document.elementFromPoint(point.x, point.y)?.closest("[data-menu-item]")).toBe(row);
    expect(getComputedStyle(navigation).paddingTop).toBe("4px");
  }
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await expect.poll(() => matchMedia("(any-pointer: coarse)").matches).toBe(true);
  await expect.poll(() => getComputedStyle(navigation).paddingTop).toBe("6px");
  expect(Math.round(row.getBoundingClientRect().height)).toBe(44);
  expect(Math.round(parseFloat(getComputedStyle(row, "::before").height))).toBe(40);
  const bounds = row.getBoundingClientRect();
  expect(document.elementFromPoint(bounds.left + 8, bounds.top + 1)?.closest("[data-menu-item]")).toBe(row);
  if (fine) expect(Math.round(navigation.getBoundingClientRect().height)).toBeGreaterThan(fineHeight);
  expect(Math.round(description.getBoundingClientRect().bottom)).toBeLessThanOrEqual(Math.round(navigation.getBoundingClientRect().bottom));
  expect(getComputedStyle(navigation).minHeight).toBe("44px");
});

test("computer row actions stay visible on wide touch layouts instead of relying on hover", async () => {
  await page.viewport(1280, 900);
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
  const computer = { id: "device:office", deviceId: "office-device-id", relayUrl: "https://relay.example.test", pairedAt: "2026-01-01T00:00:00.000Z", nickname: "Office Pi" };
  const screen = await renderPwa(<ComputerRow device={computer} active={false} onSelect={() => {}} onRename={() => {}} onRemove={() => {}} />);
  const trigger = document.querySelector<HTMLElement>(".pwa-peer-menu-trigger")!;
  // Linux headless 禁用触控模拟后可能报告 hover: none，只在真实鼠标环境断言悬停前隐藏。
  if (matchMedia("(hover: hover)").matches && !matchMedia("(any-pointer: coarse)").matches) {
    expect(getComputedStyle(trigger).opacity).toBe("0");
  }
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await expect.poll(() => matchMedia("(any-pointer: coarse)").matches).toBe(true);
  await expect.poll(() => getComputedStyle(trigger).opacity).toBe("1");
  await screen.unmount();
});

test.each(["entering", "entered"] as const)("a menu adopts runtime reduced motion while %s before its next close", async phase => {
  let setOpened!: (opened: boolean) => void;
  await renderPwa(<MenuFixture onControl={update => { setOpened = update; }} />);
  flushSync(() => setOpened(true));
  await expect.poll(() => document.querySelector(".pwa-menu-motion")).not.toBeNull();
  if (phase === "entered") await expect.poll(() => getComputedStyle(document.querySelector(".pwa-menu-motion")!).opacity).toBe("1");
  await setMotion(true);
  const menu = document.querySelector<HTMLElement>(".pwa-menu-motion")!;
  await expect.poll(() => getComputedStyle(menu).transitionDuration).toBe("0.12s");
  const exiting = sampleMenu(200);
  flushSync(() => setOpened(false));
  await expect.poll(() => document.querySelector(".pwa-menu-motion")).toBeNull();
  const result = await exiting;
  expect(result.maxShift).toBe(0);
  expect(result.minScale).toBe(1);
});
