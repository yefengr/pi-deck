import { useState, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import { expect, test, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { renderPwa } from "@/test/browser/render";
import { resetTextSizeStateForTest, setTextSize, TEXT_SIZE_STORAGE_KEY } from "@/lib/ui/text-size";
import type { WireModel } from "@/lib/pi-air/types";
import { ComposerInlinePanel } from "./composer-inline-panel";
import { ComposerPanelItem } from "./composer-menu-state";
import { MessageComposer } from "./message-composer";

const noop = () => {};
function AttachmentEntry(props: Partial<ComponentProps<typeof MessageComposer>> = {}) {
  return <div style={{ position: "fixed", inset: "auto 0 0" }}><MessageComposer enterSends attachments={[]} canAttach sendingAttachments={false}
    isOnline isWorking={false} stopping={false} draft="" onDraftChange={noop} onSend={noop} onStop={noop} onAddFiles={noop}
    onRemoveAttachment={noop} onRetryAttachment={noop} commandModels={[]} commandCurrentModel={null} commandCurrentModelFallback={null}
    commandThinking={null} commandPendingAction={null} onCompactSession={noop} onSetModel={noop} onSetThinking={noop} onCommandsOpen={noop} {...props} />
  </div>;
}

test("+ keeps its native chooser behavior across the live layout breakpoint", async () => {
  await page.viewport(1280, 900);
  const screen = await renderPwa(<AttachmentEntry />);
  try {
    const add = screen.getByRole("button", { name: "Add attachments", exact: true });
    const files = document.querySelector<HTMLInputElement>('input[type="file"][multiple]')!;
    let choices = 0;
    files.addEventListener("click", event => { event.preventDefault(); choices += 1; });
    expect(add.element().hasAttribute("aria-expanded")).toBe(false);
    expect(add.element().hasAttribute("aria-controls")).toBe(false);
    add.element().focus();
    await userEvent.keyboard("{ArrowDown}{ArrowUp}");
    expect(document.querySelector(".pwa-composer-panel-slot")).toBeNull();
    expect(choices).toBe(0);
    await userEvent.keyboard("{Enter}");
    expect(choices).toBe(1);
    await screen.getByRole("button", { name: "Pi commands", exact: true }).click();
    await expect.element(screen.getByRole("region", { name: "Pi commands", exact: true })).toBeVisible();
    await add.click();
    expect(choices).toBe(2);
    expect(document.querySelector(".pwa-composer-panel-slot")).toBeNull();
    await expect.element(screen.getByRole("button", { name: "Use camera", exact: true })).not.toBeInTheDocument();

    await page.viewport(767, 900);
    await add.click();
    expect(choices).toBe(3);
    expect(document.querySelector(".pwa-composer-panel-slot")).toBeNull();
    expect(document.querySelector('input[type="file"][multiple]')).toBe(files);
    expect(add.element().hasAttribute("aria-expanded")).toBe(false);
    expect(add.element().hasAttribute("aria-controls")).toBe(false);
  } finally { await screen.unmount(); await page.viewport(1280, 900); }
});

function PanelHarness({ selected = false }: { selected?: boolean }) {
  const [opened, setOpened] = useState(false);
  const [view, setView] = useState(false);
  const [extra, setExtra] = useState(false);
  const count = view ? selected ? 20 : 4 : 2;
  return <>
    <button type="button" data-testid="toggle" onClick={() => setOpened(value => !value)}>Toggle</button>
    <button type="button" data-testid="view" onClick={() => setView(value => !value)}>View</button>
    <button type="button" data-testid="extra" onClick={() => setExtra(value => !value)}>Load</button>
    <div style={{ position: "fixed", inset: "auto 0 0" }} className="pwa-composer-card">
      <ComposerInlinePanel opened={opened ? "model" : null} viewKey={String(view)} providerId="test" id="test-panel" label="Test panel"
        slashTyped={false} skipExit={false} onDismiss={() => setOpened(false)} onExited={noop}>
        <div>{Array.from({ length: count + (extra ? 1 : 0) }, (_, index) => <ComposerPanelItem key={index} data-selected={selected && view && index === count - 1 || undefined}>Row {index}</ComposerPanelItem>)}</div>
      </ComposerInlinePanel>
      <div style={{ height: 100 }}>Composer</div>
    </div>
  </>;
}
const frames = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
const click = (screen: Awaited<ReturnType<typeof renderPwa>>, id: string) => flushSync(() => (screen.getByTestId(id).element() as HTMLButtonElement).click());
async function settled(slot: HTMLElement) {
  await frames();
  await Promise.allSettled(slot.getAnimations().map(animation => animation.finished));
  await frames();
}

test("initial expansion owns height; only settled view and async content changes animate the clip", async () => {
  await page.viewport(1280, 900);
  const screen = await renderPwa(<PanelHarness />);
  try {
    click(screen, "toggle");
    const slot = document.querySelector<HTMLElement>(".pwa-composer-panel-slot")!;
    const clip = slot.querySelector<HTMLElement>(".pwa-composer-inline-panel-clip")!;
    const animate = vi.spyOn(clip, "animate");
    await frames();
    expect(slot.getAnimations().some(animation => animation instanceof CSSTransition && animation.transitionProperty === "grid-template-rows")).toBe(true);
    click(screen, "view");
    await frames();
    expect(animate).not.toHaveBeenCalled();
    await settled(slot);
    click(screen, "extra");
    await expect.poll(() => animate.mock.calls.length).toBe(1);
    await Promise.allSettled(clip.getAnimations().map(animation => animation.finished));
    const before = clip.getBoundingClientRect().height;
    click(screen, "view");
    // flushSync 提交结束即已补间，不能等 ResizeObserver 的下一帧再拉回旧高度。
    expect(animate).toHaveBeenCalledTimes(2);
    expect(clip.getBoundingClientRect().height).toBeCloseTo(before, 0);
    const resize = clip.getAnimations()[0];
    resize.pause();
    const keys = (resize.effect as KeyframeEffect).getKeyframes();
    expect(Number.parseFloat(String(keys[0].height))).toBeCloseTo(before);
    expect(Number.parseFloat(String(keys[1].height))).toBeLessThan(before);
    const panel = clip.firstElementChild as HTMLElement;
    expect(getComputedStyle(panel).borderBottomWidth).toBe("0px");
    expect(getComputedStyle(clip).borderBottomWidth).toBe("1px");
    const duration = Number(resize.effect!.getTiming().duration);
    let previous = before;
    for (const fraction of [0.1, 0.4, 0.8, 1]) {
      resize.currentTime = duration * fraction;
      const height = clip.getBoundingClientRect().height;
      expect(height).toBeLessThanOrEqual(previous + 0.1);
      expect(clip.getBoundingClientRect().bottom).toBeGreaterThanOrEqual(panel.getBoundingClientRect().bottom);
      previous = height;
    }
    resize.play();
    click(screen, "toggle");
    expect(clip.getAnimations().filter(animation => !(animation instanceof CSSTransition) && animation.playState === "running")).toHaveLength(0);
    click(screen, "toggle");
    await settled(slot);
    expect(clip.style.height).toBe("");
    expect(clip.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(animate).toHaveBeenCalledTimes(2);
  } finally { await screen.unmount(); }
});

test("reopening model settings during exit restores pointer hits on the visible model button", async () => {
  const screen = await renderPwa(<AttachmentEntry />);
  try {
    const chip = screen.getByRole("button", { name: /^Model and thinking settings/ });
    await chip.click();
    const slot = document.querySelector<HTMLElement>(".pwa-composer-panel-slot")!;
    await settled(slot);
    // 固定卸载时钟，保留浏览器的真实退场动画和焦点交接。
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await userEvent.keyboard("{Escape}");
      expect(slot.inert).toBe(true);
      await frames();
      const leaving = slot.querySelector(".pwa-command-menu-panel")!;
      expect(getComputedStyle(leaving).getPropertyValue("interactivity")).toBe("inert");
      await expect.element(chip).toHaveFocus();
      await chip.click();
    } finally { vi.useRealTimers(); }
    expect(slot.isConnected).toBe(true);
    expect(slot.inert).toBe(false);
    await settled(slot);
    await Promise.allSettled(slot.getAnimations({ subtree: true }).map(animation => animation.finished));
    const toggle = screen.getByRole("button", { name: /Change model/ });
    const button = toggle.element();
    const box = button.getBoundingClientRect();
    expect(button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))).toBe(true);
    await toggle.click();
    await expect.element(screen.getByRole("button", { name: "Back", exact: true })).toBeVisible();
  } finally { await screen.unmount(); }
});

test("reduced motion cancels an in-flight resize and closes without a retained height", async () => {
  const screen = await renderPwa(<PanelHarness />);
  try {
    click(screen, "toggle");
    const slot = document.querySelector<HTMLElement>(".pwa-composer-panel-slot")!;
    await settled(slot);
    const clip = slot.querySelector<HTMLElement>(".pwa-composer-inline-panel-clip")!;
    click(screen, "view");
    await expect.poll(() => clip.getAnimations().length).toBeGreaterThan(0);
    await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await expect.poll(() => clip.getAnimations().length).toBe(0);
    click(screen, "extra");
    await frames();
    expect(clip.getAnimations()).toHaveLength(0);
    expect(clip.style.height).toBe("");
    click(screen, "toggle");
    expect(document.querySelector(".pwa-composer-panel-slot")).toBeNull();
  } finally {
    await screen.unmount();
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});

test.each([1280, 390, 402])("the model list replaces the dial at %ipx and wraps keys around the sticky header", async width => {
  await page.viewport(width, 844);
  const models = Array.from({ length: 15 }, (_, index): WireModel => ({ name: `Model ${index}`, provider: "demo", id: `model-${index}`, reasoning: true, context_window: 10_000, vision: false }));
  const screen = await renderPwa(<AttachmentEntry commandCurrentModel={models[0]} commandModels={models} commandThinking="xhigh" commandAvailableThinkingLevels={["off", "low", "medium", "high", "xhigh"]} />);
  try {
    await screen.getByRole("button", { name: /^Model and thinking settings/ }).click();
    const slot = document.querySelector<HTMLElement>(".pwa-composer-panel-slot")!;
    await settled(slot);
    await screen.getByRole("button", { name: /Change model/ }).click();
    await settled(slot.querySelector<HTMLElement>(".pwa-composer-inline-panel-clip")!);
    const list = slot.querySelector<HTMLElement>(".pwa-composer-inline-panel-scroll")!;
    const collapse = screen.getByRole("button", { name: "Back", exact: true }).element();
    expect(list.querySelector("input[type=range]")).toBeNull();
    const headerY = collapse.getBoundingClientRect().top;
    const visible = [...list.querySelectorAll(".pwa-command-choice")].filter(row => row.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom - 8);
    expect(visible.length).toBeGreaterThanOrEqual(4);
    expect(document.activeElement).toBe(collapse);
    const expectVisible = (item: HTMLElement) => {
      const row = item.getBoundingClientRect();
      expect(row.top).toBeGreaterThanOrEqual(collapse.getBoundingClientRect().bottom - 1);
      expect(row.bottom).toBeLessThanOrEqual(list.getBoundingClientRect().bottom + 1);
      expect(getComputedStyle(item, "::before").outlineWidth).toBe("2px");
      expect(collapse.getBoundingClientRect().top).toBeCloseTo(headerY);
    };
    await userEvent.keyboard("{ArrowUp}");
    const last = list.querySelector<HTMLElement>(".pwa-command-choice:last-child")!;
    expect(document.activeElement).toBe(last);
    expect(list.scrollTop).toBeGreaterThan(0);
    expectVisible(last);
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(collapse);
    await userEvent.keyboard("{ArrowDown}");
    const first = list.querySelector<HTMLElement>("[data-selected]")!;
    expect(document.activeElement).toBe(first);
    expectVisible(first);
    expect(list.scrollTop).toBe(0);
    await userEvent.keyboard("{Home}{Enter}");
    await expect.element(screen.getByRole("slider", { name: "Thinking level" })).toHaveAttribute("aria-valuetext", "xhigh");
  } finally { await screen.unmount(); await page.viewport(1280, 900); }
});

test("a late catalog reveals the current model once without taking keyboard focus or resetting a later scroll", async () => {
  const models = Array.from({ length: 16 }, (_, i): WireModel => ({ name: `Model ${i}`, provider: "demo", id: `m${i}`, reasoning: false, context_window: 10000, vision: false }));
  function Catalog() {
    const [items, setItems] = useState<WireModel[]>([]);
    return <>
      <button hidden data-testid="catalog-update" onClick={() => setItems([...models])} />
      <AttachmentEntry commandCurrentModel={models[14]} commandModels={items} commandModelsStatus={items.length ? "success" : "loading"} />
    </>;
  }
  const screen = await renderPwa(<Catalog />);
  try {
    await screen.getByRole("button", { name: /^Model and thinking settings/ }).click();
    await screen.getByRole("button", { name: /^Change model/ }).click();
    const back = screen.getByRole("button", { name: "Back", exact: true });
    await expect.element(back).toHaveFocus();
    const refresh = () => flushSync(() => (screen.getByTestId("catalog-update").element() as HTMLButtonElement).click());
    refresh();
    const scroll = document.querySelector<HTMLElement>(".pwa-composer-inline-panel-scroll")!;
    const selected = scroll.querySelector<HTMLElement>("[data-selected]")!;
    await expect.poll(() => scroll.scrollTop).toBeGreaterThan(0);
    expect(selected.getBoundingClientRect().bottom).toBeLessThanOrEqual(scroll.getBoundingClientRect().bottom - 7);
    await expect.element(back).toHaveFocus();
    scroll.scrollTop = 0;
    refresh();
    await frames();
    expect(scroll.scrollTop).toBe(0);
  } finally { await screen.unmount(); }
});

test("same-name models show just the distinct provider and expose full identity at narrow extra-large text", async () => {
  await page.viewport(320, 844);
  setTextSize("xlarge");
  const current: WireModel = { name: "Model Pro", provider: "demo", id: "model-pro", reasoning: true, context_window: 10_000, vision: false };
  const other = { ...current, provider: "local-research-for-long-model-identification", id: "long-capability-identifier-for-local-equivalent-model-pro" };
  const onSetModel = vi.fn();
  const screen = await renderPwa(<AttachmentEntry commandModels={[current, other]} commandCurrentModel={current} onSetModel={onSetModel}
    commandModelsHasMore onMoreModels={noop} />);
  try {
    const chip = screen.getByRole("button", { name: /^Model and thinking settings/ });
    chip.element().focus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(screen.getByRole("button", { name: "Change model · Model Pro", exact: true })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    const models = screen.getByRole("group", { name: "Change model", exact: true });
    const selected = models.getByRole("button", { name: /^Model Pro demo · model-pro/ });
    const alternative = models.getByRole("button", { name: `Model Pro ${other.provider} · ${other.id}`, exact: true });
    await expect.element(selected).toHaveAttribute("aria-pressed", "true");
    await expect.element(selected.getByLabelText("Current model")).toBeVisible();
    await expect.element(alternative).toHaveAttribute("aria-pressed", "false");
    const back = screen.getByRole("button", { name: "Back", exact: true });
    await expect.element(back).toHaveFocus();
    await settled(document.querySelector<HTMLElement>(".pwa-composer-model-settings")!);
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(selected).toHaveFocus();
    expect(selected.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(back.element().getBoundingClientRect().bottom);
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(alternative).toHaveFocus();
    const row = alternative.element() as HTMLElement;
    const more = models.getByRole("button", { name: "Load more models", exact: true }).element();
    expect(row.getBoundingClientRect().top - selected.element().getBoundingClientRect().bottom).toBeCloseTo(4);
    expect(more.getBoundingClientRect().top - row.getBoundingClientRect().bottom).toBeCloseTo(0);
    const copy = row.querySelector(".pwa-command-copy")!;
    const name = copy.querySelector("span")!;
    const details = copy.querySelector("small")!;
    expect(details.textContent).toBe(other.provider);
    expect(row.title).toContain(other.id);
    const secondary = getComputedStyle(details);
    expect(Number.parseFloat(getComputedStyle(name).fontSize)).toBeGreaterThan(Number.parseFloat(secondary.fontSize));
    expect(name.getBoundingClientRect().bottom).toBeLessThan(details.getBoundingClientRect().top);
    expect(details.clientHeight).toBeGreaterThan(Number.parseFloat(secondary.lineHeight));
    expect(details.scrollWidth).toBe(details.clientWidth);
    expect(row.scrollWidth).toBe(row.clientWidth);
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => onSetModel.mock.calls).toEqual([[other]]);
  } finally {
    await screen.unmount();
    localStorage.removeItem(TEXT_SIZE_STORAGE_KEY);
    resetTextSizeStateForTest();
    await page.viewport(1280, 900);
  }
});

test("view changes reveal the selected row without moving page or focus, and leave bottom padding", async () => {
  await page.viewport(1280, 900);
  const screen = await renderPwa(<PanelHarness selected />);
  try {
    click(screen, "toggle");
    const slot = document.querySelector<HTMLElement>(".pwa-composer-panel-slot")!;
    await settled(slot);
    const anchor = screen.getByTestId("toggle").element() as HTMLButtonElement;
    anchor.focus();
    const pageTop = window.scrollY;
    click(screen, "view");
    const scroll = slot.querySelector<HTMLElement>(".pwa-composer-inline-panel-scroll")!;
    await expect.poll(() => scroll.scrollTop).toBeGreaterThan(0);
    await settled(slot.querySelector<HTMLElement>(".pwa-composer-inline-panel-clip")!);
    const row = scroll.querySelector<HTMLElement>("[data-selected]")!.getBoundingClientRect();
    expect(scroll.clientHeight).toBe(288);
    expect(row.top).toBeGreaterThanOrEqual(scroll.getBoundingClientRect().top);
    const paddingBottom = Number.parseFloat(getComputedStyle(scroll).paddingBottom);
    expect(paddingBottom).toBe(8);
    expect(scroll.getBoundingClientRect().bottom - row.bottom).toBe(paddingBottom);
    expect(document.activeElement).toBe(anchor);
    expect(window.scrollY).toBe(pageTop);
    const first = scroll.querySelector<HTMLElement>("[data-composer-panel-item]")!;
    first.focus({ preventScroll: true });
    await userEvent.keyboard("{End}");
    const last = scroll.querySelector<HTMLElement>("[data-selected]")!;
    expect(document.activeElement).toBe(last);
    expect(scroll.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom).toBe(paddingBottom);
    expect(window.scrollY).toBe(pageTop);
    click(screen, "view");
    expect(scroll.scrollTop).toBe(0);
  } finally { await screen.unmount(); }
});
