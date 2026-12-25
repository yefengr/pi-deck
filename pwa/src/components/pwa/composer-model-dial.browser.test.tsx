import { useState, type ComponentProps } from "react";
import { expect, test, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import type { ThinkingLevel } from "@/lib/pi-deck/types";
import { resetTextSizeStateForTest, setTextSize, TEXT_SIZE_STORAGE_KEY } from "@/lib/ui/text-size";
import { renderPwa } from "@/test/browser/render";
import { enableTouch, pointer, resetTouch, touch, touchDrag, touchOrigin, touchTap, viewportPoint } from "@/test/browser/swipe";
import { ComposerModelDial } from "./composer-model-dial";
import "./composer-inline-panel.css";

const modelName = "GPT-6.3 Astra";
const standardLevels = ["low", "medium", "high", "xhigh", "max"] as const;
const allLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type DialProps = ComponentProps<typeof ComposerModelDial>;
const defaults: DialProps = {
  modelName, levels: standardLevels, thinking: "high",
  invalid: false, disabled: false, adjusting: false,
  onToggle: () => {}, onSetThinking: () => {},
};
const viewport = () => document.querySelector<HTMLElement>(".pwa-composer-model-effort")!;
const input = () => viewport().querySelector<HTMLInputElement>("input")!;
const ticks = () => [...viewport().querySelectorAll<HTMLElement>(".pwa-composer-effort-ticks > span")];
const center = (node: Element) => {
  const { left, right } = node.getBoundingClientRect();
  return (left + right) / 2;
};
const current = () => input().getAttribute("aria-valuetext");
function expectFullLabel(tick: HTMLElement, text: string) {
  const label = tick.querySelector("b")!;
  expect(label.textContent).toBe(text);
  expect(getComputedStyle(label).visibility).toBe("visible");
  const range = document.createRange();
  range.selectNodeContents(label);
  const rects = [...range.getClientRects()];
  const view = viewport().getBoundingClientRect();
  expect(rects).toHaveLength(1);
  expect(rects[0].left).toBeGreaterThanOrEqual(view.left);
  expect(rects[0].right).toBeLessThanOrEqual(view.right);
  expect(rects[0].bottom).toBeLessThanOrEqual(view.bottom);
  expect(center(tick)).toBeCloseTo(center(label));
}

function Pane({ width = 560, ...props }: Partial<DialProps> & { width?: number }) {
  return <div style={{ width, maxWidth: "100%" }}><ComposerModelDial {...defaults} {...props} /></div>;
}
function ControlledDial({ onSetThinking, thinking = "high", ...props }: Partial<DialProps> & { width?: number }) {
  const [value, setValue] = useState(thinking);
  return <Pane {...props} thinking={value} onSetThinking={level => { onSetThinking?.(level); setValue(level); }} />;
}

async function mouse(type: "mousePressed" | "mouseMoved" | "mouseReleased", tick: number) {
  const { x, y } = viewportPoint(touchOrigin(ticks()[tick]));
  await cdp().send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });
}

test("centers the full model name independently of its controls and draws a short unfilled track", async () => {
  const onToggle = vi.fn();
  const activate = vi.fn();
  const screen = await renderPwa(<Pane onToggle={onToggle} star={{ saved: true, pending: false, activate }} />);
  const toggle = screen.getByRole("button", { name: `Change model · ${modelName}`, exact: true });
  const star = screen.getByRole("button", { name: "Already the project default" });
  const row = document.querySelector(".pwa-composer-model-selection")!;
  const name = row.querySelector(".pwa-composer-dial-model-name > span")!;
  const arrow = row.querySelector(".pwa-composer-dial-model-name > svg")!;
  const scale = viewport().querySelector(".pwa-composer-effort-ticks")!;
  expect(center(name)).toBeCloseTo(center(row));
  expect(center(arrow)).toBeGreaterThan(center(name));
  expect(center(star.element())).toBeGreaterThan(center(arrow));
  expect(name.textContent).toBe(modelName);
  expect(toggle.element().textContent).toBe(modelName);
  await expect.element(toggle).toHaveAttribute("data-command-view", "settings");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.element(star).toHaveAttribute("aria-pressed", "true");
  expect(star.element().getBoundingClientRect().width).toBeGreaterThanOrEqual(44);
  expect(star.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  expect(center(viewport())).toBeCloseTo(center(row));
  expect(input().getBoundingClientRect().width).toBe(250);
  expect(center(ticks()[4]) - center(ticks()[0])).toBe(200);
  expect(getComputedStyle(scale, "::before").backgroundImage).toBe("none");
  expect(getComputedStyle(scale, "::before").height).toBe("2px");
  expect(getComputedStyle(scale, "::after").width).toBe("12px");
  expect(ticks().map(tick => tick.textContent)).toEqual(["Low", "Medium", "High", "XHigh", "Max"]);
  expect(ticks().every(tick => getComputedStyle(tick.firstElementChild!).visibility === "visible")).toBe(true);
  expect(viewport().hasAttribute("data-swipe-ignore")).toBe(true);
  await toggle.click();
  await star.click();
  expect(onToggle).toHaveBeenCalledTimes(1);
  expect(activate).toHaveBeenCalledTimes(1);
});

test("only shows the range for known adjustable thinking and preserves SDK order", async () => {
  const screen = await renderPwa(<Pane />);
  const slider = screen.getByRole("slider", { name: "Thinking level" });
  await expect.element(slider).toHaveAttribute("aria-valuetext", "high");
  for (const props of [{ levels: undefined }, { levels: null }, { levels: [] }, { levels: ["off"] as const, thinking: "off" as const }, { thinking: null }, { thinking: "off" as const }, { invalid: true }]) {
    await screen.rerender(<Pane {...props} />);
    await expect.element(slider).not.toBeInTheDocument();
  }
  await screen.rerender(<Pane levels={["xhigh", "off", "medium"]} thinking="off" />);
  expect(ticks().map(tick => tick.textContent)).toEqual(["XHigh", "Off", "Medium"]);
  await expect.element(slider).toHaveAttribute("aria-valuetext", "off");
});

test("keyboard changes one step at a time and pending retains focus without accepting another edit", async () => {
  const onSetThinking = vi.fn<(level: ThinkingLevel) => void>();
  const activate = vi.fn();
  function PendingHarness() {
    const [mode, setMode] = useState(0);
    return <>
      <button type="button" data-testid="advance" onClick={() => setMode(mode + 1)}>Advance</button>
      <ControlledDial disabled={mode > 0} adjusting={mode === 1} onSetThinking={onSetThinking} star={{ saved: false, pending: mode === 1, activate }} />
    </>;
  }
  const screen = await renderPwa(<PendingHarness />);
  const advance = () => (screen.getByTestId("advance").element() as HTMLButtonElement).click();
  const slider = screen.getByRole("slider", { name: "Thinking level" });
  input().focus();
  await userEvent.keyboard("{ArrowLeft}{ArrowUp}{End}");
  expect(onSetThinking.mock.calls).toEqual([["medium"], ["high"], ["max"]]);
  await expect.element(slider).toHaveFocus();
  await expect.element(slider).toHaveAttribute("aria-valuetext", "max");
  advance();
  await expect.element(slider).toHaveFocus();
  await expect.element(slider).toHaveAttribute("aria-disabled", "true");
  expect(input().disabled).toBe(false);
  await userEvent.keyboard("{ArrowLeft}{Home}");
  expect(current()).toBe("max");
  expect(onSetThinking).toHaveBeenCalledTimes(3);
  const star = screen.getByRole("button", { name: "Set as project default" });
  await expect.element(star).toHaveAttribute("aria-busy", "true");
  await expect.element(star).toBeDisabled();
  await userEvent.tab();
  await expect.element(slider).not.toHaveFocus();
  advance();
  await expect.element(slider).toBeDisabled();
});

test.each([false, true])("previews a drag, cancels without writing, then commits exactly once on release (touch=%s)", async isTouch => {
  if (isTouch) await enableTouch();
  try {
    const onSetThinking = vi.fn();
    const screen = await renderPwa(<ControlledDial onSetThinking={onSetThinking} star={{ saved: false, pending: false, activate: vi.fn() }} />);
    const star = screen.getByRole("button", { name: "Set as project default" });
    const press = (tick: number) => isTouch ? touch("touchStart", [touchOrigin(ticks()[tick])]) : mouse("mousePressed", tick);
    const move = (tick: number) => isTouch ? touch("touchMove", [touchOrigin(ticks()[tick])]) : mouse("mouseMoved", tick);
    const release = (tick: number) => isTouch ? touch("touchEnd", []) : mouse("mouseReleased", tick);
    await press(2);
    await move(0);
    await expect.poll(current).toBe("low");
    await expect.element(star).toBeDisabled();
    expect(onSetThinking).not.toHaveBeenCalled();
    if (isTouch) await touch("touchCancel", []);
    else { pointer(input(), "pointercancel", 0, 0, { pointerType: "mouse" }); await release(0); }
    await expect.poll(current).toBe("high");
    await expect.element(star).toBeEnabled();
    expect(onSetThinking).not.toHaveBeenCalled();

    await press(2);
    await move(4);
    await expect.poll(current).toBe("max");
    await move(1);
    await expect.poll(current).toBe("medium");
    expect(onSetThinking).not.toHaveBeenCalled();
    await release(1);
    await expect.poll(() => onSetThinking.mock.calls).toEqual([["medium"]]);
    await expect.element(star).toBeEnabled();
    await press(1);
    await move(3);
    await move(1);
    await release(1);
    expect(onSetThinking).toHaveBeenCalledTimes(1);
    await expect.element(star).toBeEnabled();

    if (isTouch) await touchTap(touchOrigin(ticks()[3]));
    else { await mouse("mousePressed", 3); await mouse("mouseReleased", 3); }
    await expect.poll(() => onSetThinking.mock.calls).toEqual([["medium"], ["xhigh"]]);
  } finally {
    if (isTouch) await resetTouch();
  }
});

test.each(["standard", "xlarge"] as const)("keeps Medium on one line without a height jump at 390px (%s)", async size => {
  await enableTouch();
  await page.viewport(390, 844);
  setTextSize(size);
  try {
    await renderPwa(<ControlledDial width={320} levels={["off", "minimal", "medium", "high", "max"]} thinking="medium" />);
    const height = viewport().getBoundingClientRect().height;
    expect(getComputedStyle(ticks()[2]).fontSize).toBe(size === "xlarge" ? "16px" : "14px");
    expectFullLabel(ticks()[2], "Medium");
    if (size === "standard") {
      const labelWidths = ticks().map(tick => tick.querySelector("b")!.getBoundingClientRect().width);
      expect(viewport().hasAttribute("data-current-only"), `label widths: ${labelWidths.join(", ")}`).toBe(false);
      ticks().forEach((tick, index) => expectFullLabel(tick, ["Off", "Minimal", "Medium", "High", "Max"][index]));
    }
    input().focus();
    await userEvent.keyboard("{ArrowRight}");
    expectFullLabel(ticks()[3], "High");
    expect(viewport().getBoundingClientRect().height).toBe(height);
    await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
    expectFullLabel(ticks()[1], "Minimal");
    expect(viewport().getBoundingClientRect().height).toBe(height);
  } finally {
    localStorage.removeItem(TEXT_SIZE_STORAGE_KEY);
    resetTextSizeStateForTest();
    await resetTouch();
    await page.viewport(1280, 900);
  }
});

test("keeps all seven 44px targets reachable and the selected label readable at narrow extra-large text", async () => {
  await enableTouch();
  await page.viewport(320, 568);
  setTextSize("xlarge");
  try {
    const onSetThinking = vi.fn();
    const levels = ["minimal", "off", "low", "high", "xhigh", "max", "medium"] as const;
    await renderPwa(<ControlledDial width={276} levels={levels} thinking="medium" onSetThinking={onSetThinking} />);
    const scroll = viewport();
    const rail = input().getBoundingClientRect();
    expect(scroll.scrollWidth).toBeGreaterThan(scroll.clientWidth);
    expect(scroll.hasAttribute("data-current-only")).toBe(true);
    expect(rail.height).toBeGreaterThanOrEqual(44);
    expect(ticks().every(tick => tick.getBoundingClientRect().width >= 44)).toBe(true);
    expect(scroll.scrollLeft).toBeGreaterThan(0);
    const expectComplete = (index: number, label: string) => {
      const tick = ticks()[index];
      expect(tick.hasAttribute("data-current")).toBe(true);
      expectFullLabel(tick, label);
    };
    expectComplete(6, "Medium");
    input().focus({ preventScroll: true });
    await userEvent.keyboard("{Home}");
    expect(scroll.scrollLeft).toBe(0);
    expectComplete(0, "Minimal");
    await userEvent.keyboard("{ArrowRight}{ArrowRight}");
    expectComplete(2, "Low");
    await userEvent.keyboard("{End}");
    expect(scroll.scrollLeft).toBeGreaterThan(0);
    expectComplete(6, "Medium");
    expect(onSetThinking.mock.calls).toEqual([["minimal"], ["off"], ["low"], ["medium"]]);
  } finally {
    localStorage.removeItem(TEXT_SIZE_STORAGE_KEY);
    resetTextSizeStateForTest();
    await resetTouch();
    await page.viewport(1280, 900);
  }
});

test("a narrow touch strip can scroll to hidden ticks without changing the selected level", async () => {
  await enableTouch();
  try {
    const onSetThinking = vi.fn();
    await renderPwa(<ControlledDial width={244} levels={allLevels} thinking="off" onSetThinking={onSetThinking} />);
    expect(viewport().scrollLeft).toBe(0);
    await touchDrag(touchOrigin(viewport()), -100, 0);
    await expect.poll(() => viewport().scrollLeft).toBe(viewport().scrollWidth - viewport().clientWidth);
    expect(onSetThinking).not.toHaveBeenCalled();
    expect(current()).toBe("off");
    await touchTap(touchOrigin(ticks()[6]));
    await expect.poll(() => onSetThinking.mock.calls).toEqual([["max"]]);
    await touch("touchStart", [touchOrigin(ticks()[6])]);
    await touch("touchMove", [touchOrigin(ticks()[4])]);
    await expect.poll(current).toBe("high");
    expect(onSetThinking).toHaveBeenCalledTimes(1);
    await touch("touchEnd", []);
    await expect.poll(() => onSetThinking.mock.calls).toEqual([["max"], ["high"]]);
  } finally {
    await resetTouch();
  }
});
