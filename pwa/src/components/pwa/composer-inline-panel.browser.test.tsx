import { useState, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import { expect, test, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { renderPwa } from "@/test/browser/render";
import { resetTextSizeStateForTest, setTextSize, TEXT_SIZE_STORAGE_KEY } from "@/lib/ui/text-size";
import type { WireModel } from "@/lib/pi-deck/types";
import { ComposerInlinePanel } from "./composer-inline-panel";
import { ComposerPanelItem } from "./composer-menu-state";
import { MessageComposer } from "./message-composer";

const noop = () => {};
function AttachmentEntry(props: Partial<ComponentProps<typeof MessageComposer>> = {}) {
  return <div style={{ position: "fixed", inset: "auto 0 0" }}><MessageComposer enterSends attachments={[]} canAttach sendingAttachments={false}
    isOnline isWorking={false} stopping={false} draft="" onDraftChange={noop} onSend={noop} onStop={noop} onAddFiles={noop}
    onRemoveAttachment={noop} onRetryAttachment={noop} commandModels={[]} commandCurrentModel={null} commandCurrentModelFallback={null}
    commandThinking={null} commandPendingAction={null} onNewSession={noop} onCompactSession={noop} onSetModel={noop} onSetThinking={noop} onCommandsOpen={noop} {...props} />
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

test.each([1280, 390])("thinking keeps Back and its title pinned and the bottom selection clear at %ipx, including keyboard wrap", async width => {
  await page.viewport(width, 900);
  const screen = await renderPwa(<AttachmentEntry commandThinking="xhigh" commandAvailableThinkingLevels={["off", "low", "medium", "high", "xhigh"]} />);
  try {
    await screen.getByRole("button", { name: /^Model and thinking settings/ }).click();
    await settled(document.querySelector<HTMLElement>(".pwa-composer-panel-slot")!);
    await screen.getByRole("button", { name: /Thinking level/ }).click();
    const scroll = document.querySelector<HTMLElement>(".pwa-composer-inline-panel-scroll")!;
    const back = screen.getByRole("button", { name: "Back", exact: true }).element();
    const header = scroll.querySelector<HTMLElement>(".pwa-command-subview-header")!;
    const heading = header.querySelector<HTMLElement>(".pwa-command-menu-heading")!;
    const last = scroll.querySelector<HTMLElement>("[data-selected]")!;
    expect(heading.textContent).toBe("Thinking level");
    expect(last.textContent).toBe("xhigh");
    const expectHeaderVisible = () => {
      const bounds = scroll.getBoundingClientRect();
      const pinned = header.getBoundingClientRect();
      const button = back.getBoundingClientRect();
      const title = heading.getBoundingClientRect();
      expect(pinned.top).toBeCloseTo(bounds.top);
      expect(button.top).toBeGreaterThanOrEqual(pinned.top);
      expect(button.height).toBeGreaterThanOrEqual(44);
      expect(title.top).toBeGreaterThanOrEqual(button.bottom);
      expect(title.height).toBeGreaterThan(0);
      expect(title.bottom).toBeLessThanOrEqual(pinned.bottom);
      expect(pinned.bottom).toBeLessThanOrEqual(bounds.bottom);
    };
    const expectVisible = (item: HTMLElement) => {
      expectHeaderVisible();
      const row = item.getBoundingClientRect();
      const paddingBottom = Number.parseFloat(getComputedStyle(scroll).paddingBottom);
      expect(row.top).toBeGreaterThanOrEqual(header.getBoundingClientRect().bottom);
      expect(row.bottom).toBeLessThanOrEqual(scroll.getBoundingClientRect().bottom - paddingBottom + 1);
      if (item.matches(":focus-visible")) {
        const visual = getComputedStyle(item, "::before");
        const outline = Number.parseFloat(visual.outlineWidth);
        expect(outline).toBe(2);
        expect(row.top + Number.parseFloat(visual.top) - outline).toBeGreaterThanOrEqual(header.getBoundingClientRect().bottom);
        expect(row.bottom - Number.parseFloat(visual.bottom) + outline).toBeLessThanOrEqual(scroll.getBoundingClientRect().bottom);
      }
    };
    await expect.poll(() => scroll.scrollTop).toBeGreaterThan(0);
    expectVisible(last);
    expect(document.activeElement).toBe(back);
    await userEvent.keyboard("{Tab}");
    const first = screen.getByRole("button", { name: "off", exact: true }).element() as HTMLElement;
    expect(document.activeElement).toBe(first);
    expectVisible(first);
    const second = screen.getByRole("button", { name: "low", exact: true }).element() as HTMLElement;
    expect(second.getBoundingClientRect().top - first.getBoundingClientRect().bottom).toBeCloseTo(0);
    await userEvent.keyboard("{End}");
    expect(document.activeElement).toBe(last);
    expectVisible(last);
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(back);
    expectHeaderVisible();
  } finally { await screen.unmount(); await page.viewport(1280, 900); }
});

test("same-name models show the full provider and ID and stay distinct by keyboard at narrow extra-large text", async () => {
  await page.viewport(320, 844);
  setTextSize("xlarge");
  const current: WireModel = { name: "Model Pro", provider: "demo", id: "model-pro", reasoning: true, context_window: 10_000, vision: false };
  const other = { ...current, provider: "local-research", id: "long-capability-identifier-for-local-equivalent-model-pro" };
  const onSetModel = vi.fn();
  const screen = await renderPwa(<AttachmentEntry commandModels={[current, other]} commandCurrentModel={current} onSetModel={onSetModel}
    commandModelsHasMore onMoreModels={noop} />);
  try {
    const chip = screen.getByRole("button", { name: /^Model and thinking settings/ });
    chip.element().focus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(screen.getByRole("button", { name: /^Change model demo \/ Model Pro$/ })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    const models = screen.getByRole("group", { name: "Change model", exact: true });
    const selected = models.getByRole("button", { name: /^Model Pro demo · model-pro/ });
    const alternative = models.getByRole("button", { name: `Model Pro ${other.provider} · ${other.id}`, exact: true });
    await expect.element(selected).toHaveAttribute("aria-pressed", "true");
    await expect.element(selected.getByLabelText("Current model")).toBeVisible();
    await expect.element(alternative).toHaveAttribute("aria-pressed", "false");
    await expect.element(models.getByRole("button", { name: "Back", exact: true })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(selected).toHaveFocus();
    const heading = models.element().querySelector(".pwa-command-subview-header")!;
    expect(selected.element().getBoundingClientRect().top - heading.getBoundingClientRect().bottom).toBeCloseTo(0);
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(alternative).toHaveFocus();
    const row = alternative.element() as HTMLElement;
    const more = models.getByRole("button", { name: "Load more models", exact: true }).element();
    expect(row.getBoundingClientRect().top - selected.element().getBoundingClientRect().bottom).toBeCloseTo(4);
    expect(more.getBoundingClientRect().top - row.getBoundingClientRect().bottom).toBeCloseTo(0);
    const copy = row.querySelector(".pwa-command-copy")!;
    const name = copy.querySelector("span")!;
    const details = copy.querySelector("small")!;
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
