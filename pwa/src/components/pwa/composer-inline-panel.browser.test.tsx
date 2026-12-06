import { useState } from "react";
import { flushSync } from "react-dom";
import { expect, test, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { renderPwa } from "@/test/browser/render";
import { ComposerInlinePanel } from "./composer-inline-panel";
import { ComposerPanelItem } from "./composer-menu-state";
import { MessageComposer } from "./message-composer";

const noop = () => {};
function AttachmentEntry() {
  return <div style={{ position: "fixed", inset: "auto 0 0" }}><MessageComposer enterSends attachments={[]} canAttach sendingAttachments={false}
    isOnline isWorking={false} stopping={false} draft="" onDraftChange={noop} onSend={noop} onStop={noop} onAddFiles={noop}
    onRemoveAttachment={noop} onRetryAttachment={noop} commandModels={[]} commandCurrentModel={null} commandCurrentModelFallback={null}
    commandThinking={null} commandPendingAction={null} onNewSession={noop} onCompactSession={noop} onSetModel={noop} onSetThinking={noop} onCommandsOpen={noop} />
  </div>;
}

test("desktop + opens the native chooser directly, closes another panel, and follows the live breakpoint", async () => {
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
    await expect.element(add).toHaveAttribute("aria-expanded", "false");
    await add.click();
    await expect.element(screen.getByRole("button", { name: "Choose files", exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Use camera", exact: true })).toBeVisible();
    expect(choices).toBe(2);
    await screen.getByRole("button", { name: "Choose files", exact: true }).click();
    expect(choices).toBe(3);
    await add.click();
    await expect.element(screen.getByRole("button", { name: "Use camera", exact: true })).toBeVisible();
    await page.viewport(768, 900);
    await expect.poll(() => document.querySelector(".pwa-composer-panel-slot")).toBeNull();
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
    click(screen, "view");
    await expect.poll(() => animate.mock.calls.length).toBe(2);
    click(screen, "toggle");
    expect(clip.getAnimations().filter(animation => animation.playState === "running")).toHaveLength(0);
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
