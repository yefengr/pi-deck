import { act, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import type { SettingsRoute } from "@/lib/pwa/settings-route";
import type { TimelineViewItem } from "@/lib/pwa/timeline-runtime";
import { syntheticSwipe } from "@/test/browser/swipe";
import { MessageList } from "./message-list";
import { PwaAppShell } from "./pwa-app-shell";
import { PwaUiProvider } from "./pwa-ui-provider";
import { PwaWorkspaceLayout } from "./pwa-workspace-layout";
import { PublishedFilesProvider, type PublishedFilesView, type PublishedFileViewState } from "./published-files-context";
import type { WorkspaceNavigationProps } from "./workspace-view";

const opening: PublishedFileViewState = { phase: "opening", receivedBytes: 0 };
const documentMeta: PublishedFileViewState = { phase: "reading", fileName: "actual.md", mimeType: "text/markdown", byteLength: 18,
  receivedBytes: 0, preview: { kind: "text" } };
const imageMeta: PublishedFileViewState = { phase: "reading", fileName: "actual.png", mimeType: "image/png", byteLength: 68,
  receivedBytes: 0, preview: { kind: "image", width: 1, height: 1 } };
const imageBlob = new Blob([Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1kAAAAASUVORK5CYII="), char => char.charCodeAt(0))], { type: "image/png" });
const navigation: WorkspaceNavigationProps = {
  devices: [], endpoints: [], history: [], activeDeviceId: null, activeEndpointId: null, selectedHistoryId: null, snapshotReady: true, pairingPresence: {},
  onPair() {}, onSettings() {}, onSelectDevice() {}, onSelectEndpoint() {}, onSelectHistory() {}, onRename() {}, onRemove() {},
};
const closedSettings: SettingsRoute = { open: false, change: 0, animate: false, origin: null };
const urls: string[] = [];
function imageUrl() {
  const url = URL.createObjectURL(imageBlob);
  urls.push(url);
  return url;
}
const marker = () => history.state?.piDeckFileReader;
const surface = () => document.querySelector<HTMLElement>(".pwa-file-reader");
const waitingLayer = () => document.querySelector<HTMLElement>(".pwa-reference-wait");
const settle = () => expect.poll(() => surface()?.getAnimations().length).toBe(0);
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

beforeEach(async () => {
  await page.viewport(390, 844);
  history.replaceState(null, "");
});
afterEach(async () => {
  vi.restoreAllMocks();
  urls.splice(0).forEach(url => URL.revokeObjectURL(url));
  await page.viewport(1280, 900);
});

async function harness(path = "./report.md") {
  let state: PublishedFileViewState | undefined;
  let notify!: () => void;
  let takeOver!: () => void;
  const text = `Before [Linked file](${path}) after`;
  const projection = (text: string): TimelineViewItem[] => [{ kind: "event", event: { kind: "assistant", status: "complete", event_id: "reply", leaf_id: "leaf",
    session_id: "session", group_id: "group", timestamp: 10, blocks: [{ type: "text", text }] } }];
  let items = projection(text);
  const replaceText = (next: string) => { items = projection(next); flushSync(notify); };
  const scopeToken = {};
  const request = vi.fn<NonNullable<PublishedFilesView["refreshReference"]>>(async () => { state = opening; notify(); });
  const cancel = vi.fn(() => { state = undefined; notify(); });
  const onReadingChange = vi.fn();
  const onOpenSettings = vi.fn();
  const open = vi.fn<PublishedFilesView["open"]>().mockResolvedValue(undefined);
  function Fixture() {
    const [settings, setSettings] = useState(closedSettings);
    const [, setRevision] = useState(0);
    const list = useRef<HTMLDivElement>(null);
    const bottom = useRef<HTMLDivElement>(null);
    notify = () => setRevision(value => value + 1);
    takeOver = () => flushSync(() => setSettings({ ...closedSettings, open: true, change: 1 }));
    const files: PublishedFilesView = { scopeToken, active: state?.phase === "opening" || state?.phase === "reading", canFetch: true,
      getState: () => state, open, refreshReference: request, cancel, pin() {}, unpin() {}, onReadingChange };
    return <PwaUiProvider><PwaAppShell runtimeNotice={null}><PwaWorkspaceLayout navigation={navigation} toast={null}
      titleBar={{ title: "Mobile preview", showTitle: true }} sessionStatus={{ title: "Mobile preview", view: { kind: "ready", status: {
        context: { tokens: 100, window: 1000, auto_compact: true, level: "normal" }, extensions: [], branch: "main",
        usage: { input: 100, output: 0, cache_read: 0, cache_write: 0, cost: 0, cache_hit_rate_session: null, cache_hit_rate_latest: null },
      } } }}
      settingsRoute={settings} onOpenSettings={onOpenSettings} onSettingsBack={() => setSettings(closedSettings)}
      renderSettings={({ titleRef }) => <h1 ref={titleRef} tabIndex={-1}>Settings active</h1>} overlays={null} closeBackgroundOverlay={close => close()}>
      <PublishedFilesProvider value={files}><MessageList items={items} hasEarlier={false} listRef={list} bottomSentinelRef={bottom} onScroll={() => {}} isLive /></PublishedFilesProvider>
    </PwaWorkspaceLayout></PwaAppShell></PwaUiProvider>;
  }
  const screen = await render(<Fixture />);
  const link = screen.getByRole("button", { name: "Linked file", exact: true });
  const close = screen.getByRole("button", { name: "Close file reader", exact: true });
  const cancelWait = screen.getByRole("button", { name: "Cancel", exact: true });
  const publish = (next: PublishedFileViewState) => { state = next; flushSync(notify); };
  return { screen, link, close, cancelWait, publish, request, cancel, onReadingChange, onOpenSettings, takeOver, replaceText };
}

test("unknown mobile references wait inline, block workspace actions, and can reopen after Cancel and Back", async () => {
  const h = await harness();
  const trigger = h.link.element() as HTMLButtonElement;
  const row = trigger.closest("article")!;
  const height = row.getBoundingClientRect().height;
  const text = row.textContent;
  await h.link.click();
  await expect.element(h.cancelWait).toBeVisible();
  const feedback = h.screen.getByRole("dialog", { name: "Fetching…" });
  await expect.element(feedback.getByText("Fetching…", { exact: true })).toBeVisible();
  expect(getComputedStyle(feedback.element()).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  const panel = feedback.element().querySelector(".pwa-reference-wait-controls")!.getBoundingClientRect();
  expect(panel.top + panel.height / 2).toBeCloseTo(window.innerHeight / 2, 0);
  await expect.element(h.link).toHaveAttribute("aria-busy", "true");
  await expect.poll(marker).toBe(true);
  expect(surface()).toBeNull();
  expect(row.getBoundingClientRect().height).toBe(height);
  expect(row.textContent).toBe(text);
  expect(h.request.mock.calls).toEqual([[{ reference: { event_id: "reply", block_index: 0, offset: 7 } }, "view"]]);

  const nav = document.querySelector<HTMLButtonElement>(".pwa-session-trigger")!;
  const status = document.querySelector<HTMLButtonElement>(".pwa-session-status-trigger")!;
  const settings = document.querySelector<HTMLButtonElement>(".pwa-nav-settings")!;
  expect(nav).toBeTruthy();
  expect(status).toBeTruthy();
  expect(settings).toBeTruthy();
  const box = nav.getBoundingClientRect();
  expect(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)).toBe(waitingLayer());
  await act(async () => {
    nav.click(); status.click(); settings.click();
    syntheticSwipe(row, 160);
    syntheticSwipe(row, -160);
    await frame();
  });
  expect(document.querySelector(".pwa-session-sheet, .pwa-session-status-drawer")).toBeNull();
  expect(h.onOpenSettings).not.toHaveBeenCalled();

  await h.cancelWait.click();
  await expect.poll(waitingLayer).toBeNull();
  await expect.element(h.link).toHaveFocus();
  expect(h.cancel).toHaveBeenCalledTimes(1);
  expect(h.onReadingChange).toHaveBeenLastCalledWith(false);
  h.publish({ ...documentMeta, phase: "ready", text: "Late response" });
  expect(surface()).toBeNull();
  await expect.poll(marker).toBeUndefined();

  await h.link.click();
  await expect.poll(marker).toBe(true);
  window.history.back();
  await expect.poll(waitingLayer).toBeNull();
  await expect.element(h.link).toHaveFocus();
  expect(h.cancel).toHaveBeenCalledTimes(2);
  await expect.poll(marker).toBeUndefined();
  await h.link.click();
  await expect.element(h.cancelWait).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.poll(waitingLayer).toBeNull();
  expect(h.cancel).toHaveBeenCalledTimes(3);
  await expect.poll(marker).toBeUndefined();
  await act(async () => { nav.click(); });
  await expect.poll(() => nav.getAttribute("aria-expanded")).toBe("true");
  await h.screen.getByRole("button", { name: "Close navigation" }).click();
  await expect.poll(() => document.querySelector(".pwa-session-sheet")).toBeNull();
});

test("reprojecting the same block without its trigger releases pending navigation and ignores late metadata", async () => {
  const h = await harness();
  await h.link.click();
  await expect.element(h.cancelWait).toBeVisible();
  await expect.poll(marker).toBe(true);
  h.replaceText("Updated reply without the link");
  await expect.poll(waitingLayer).toBeNull();
  await expect.poll(marker).toBeUndefined();
  expect(h.cancel).toHaveBeenCalledTimes(1);
  expect(h.onReadingChange).toHaveBeenLastCalledWith(false);
  h.publish(imageMeta);
  await frame();
  expect(surface()).toBeNull();
  const nav = document.querySelector<HTMLButtonElement>(".pwa-session-trigger")!;
  await act(async () => { nav.click(); });
  await expect.poll(() => nav.getAttribute("aria-expanded")).toBe("true");
  await h.screen.getByRole("button", { name: "Close navigation" }).click();
  await expect.poll(() => document.querySelector(".pwa-session-sheet")).toBeNull();
});

test("image metadata opens only a lightbox and the real image replaces the placeholder after decode", async () => {
  const url = imageUrl();
  const nativeDecode = HTMLImageElement.prototype.decode;
  const decoded = Promise.withResolvers<void>();
  vi.spyOn(HTMLImageElement.prototype, "decode").mockImplementation(function (this: HTMLImageElement) {
    return this.src === url ? nativeDecode.call(this).then(() => decoded.promise) : nativeDecode.call(this);
  });
  const h = await harness();
  await h.link.click();
  await expect.poll(marker).toBe(true);
  const length = history.length;
  h.publish(imageMeta);
  expect(surface()).toBeNull();
  await expect.poll(() => surface()?.hasAttribute("data-image-reader")).toBe(true);
  const lightbox = surface()!;
  const overlay = document.querySelector(".pwa-file-reader-overlay");
  const close = h.close.element();
  await settle();
  const closePosition = close.getBoundingClientRect();
  const loadingPosition = lightbox.querySelector('[role="status"] > span')!.getBoundingClientRect();
  expect(history.length).toBe(length);
  expect(history.state?.piDeckLightbox).toBeUndefined();
  h.publish({ ...imageMeta, phase: "ready", receivedBytes: 68, url });
  const image = lightbox.querySelector("img")!;
  await expect.poll(() => image.naturalWidth).toBe(1);
  expect(getComputedStyle(image).visibility).toBe("hidden");
  expect(image.getBoundingClientRect().width).toBeGreaterThan(0);
  await expect.element(h.screen.getByText("Fetching…", { exact: true })).toBeVisible();
  expect(h.screen.getByRole("button", { name: "Zoom in" }).query()).toBeNull();
  expect(lightbox.querySelector('[role="status"] > span')!.getBoundingClientRect()).toEqual(loadingPosition);
  expect(h.close.element()).toBe(close);
  expect(close.getBoundingClientRect()).toEqual(closePosition);
  expect(document.querySelector(".pwa-file-reader-overlay")).toBe(overlay);
  await act(async () => decoded.resolve());
  await expect.element(h.screen.getByRole("img", { name: "actual.png" })).toBeVisible();
  expect(surface()).toBe(lightbox);
  expect(lightbox.querySelector("img")).toBe(image);
  expect(h.screen.getByText("Fetching…", { exact: true }).query()).toBeNull();
  await expect.element(h.screen.getByRole("button", { name: "Zoom in" })).toBeEnabled();
  window.history.back();
  await expect.poll(surface).toBeNull();
  await expect.element(h.link).toHaveFocus();
});

test("a hinted image skips inline cancellation and Host document metadata takes over without losing focus", async () => {
  const h = await harness("./wrong%2EPNG");
  await h.link.click();
  await expect.poll(() => surface()?.hasAttribute("data-image-reader")).toBe(true);
  expect(h.cancelWait.query()).toBeNull();
  expect(h.link.element().hasAttribute("data-reference-waiting")).toBe(false);
  const drawer = surface()!;
  const close = h.close.element() as HTMLButtonElement;
  close.focus();
  h.publish(documentMeta);
  await expect.poll(() => surface()?.hasAttribute("data-image-reader")).toBe(false);
  expect(surface()).toBe(drawer);
  await expect.element(h.close).toHaveFocus();
  expect(drawer.getAttribute("aria-label")).toBe("actual.md");
  await expect.element(h.screen.getByText("Fetching…", { exact: true })).toBeVisible();
  h.publish({ ...documentMeta, phase: "ready", text: "Document body" });
  await expect.element(h.screen.getByText("Document body", { exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.poll(surface).toBeNull();
  await expect.poll(marker).toBeUndefined();
});

test("unhinted documents stage closed and enter before text arrives; Escape can release the pending handoff", async () => {
  const h = await harness("./report");
  await h.link.click();
  await expect.poll(marker).toBe(true);
  h.publish(documentMeta);
  expect(surface()).toBeNull();
  // 在元数据提交的同一任务取消，覆盖真实壳的关闭态，而不是等待入场后再测试。
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })); });
  await expect.poll(waitingLayer).toBeNull();
  await expect.poll(surface).toBeNull();
  await expect.poll(marker).toBeUndefined();
  expect(h.cancel).toHaveBeenCalledTimes(1);

  await h.link.click();
  await expect.poll(marker).toBe(true);
  h.publish(documentMeta);
  expect(surface()).toBeNull();
  await expect.element(h.screen.getByRole("dialog", { name: "actual.md" })).toBeVisible();
  expect(surface()?.hasAttribute("data-image-reader")).toBe(false);
  await expect.element(h.screen.getByText("Fetching…", { exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.poll(surface).toBeNull();
  await expect.poll(marker).toBeUndefined();
});

test("decode failure stays in the lightbox with a readable retry; retry does not make another history layer", async () => {
  const h = await harness("./photo.jpg");
  await h.link.click();
  await expect.poll(marker).toBe(true);
  await settle();
  const lightbox = surface()!;
  const length = history.length;
  h.publish({ ...imageMeta, phase: "ready", url: "data:image/png;base64,AA==" });
  await expect.element(h.screen.getByRole("alert")).toHaveTextContent("Couldn't display the image");
  await expect.element(h.screen.getByRole("button", { name: "Zoom in" })).toBeDisabled();
  await h.screen.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.element(h.screen.getByText("Fetching…", { exact: true })).toBeVisible();
  expect(surface()).toBe(lightbox);
  expect(lightbox.hasAttribute("data-image-reader")).toBe(true);
  expect(history.length).toBe(length);
  expect(h.cancelWait.query()).toBeNull();
  await userEvent.keyboard("{Escape}");
  await expect.poll(surface).toBeNull();
  await expect.poll(marker).toBeUndefined();
});

test("metadata failure without a hint uses reader feedback instead of an inline error; retry stays in place", async () => {
  const h = await harness();
  await h.link.click();
  await expect.poll(marker).toBe(true);
  h.publish({ phase: "error", error: "timeout", receivedBytes: 0 });
  await expect.element(h.screen.getByRole("alert")).toBeVisible();
  await settle();
  const drawer = surface()!;
  expect(drawer.contains(h.screen.getByRole("alert").element())).toBe(true);
  expect(waitingLayer()).toBeNull();
  await h.screen.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.element(h.screen.getByText("Fetching…", { exact: true })).toBeVisible();
  expect(surface()).toBe(drawer);
  expect(drawer.hasAttribute("data-image-reader")).toBe(false);
  await userEvent.keyboard("{Escape}");
  await expect.poll(surface).toBeNull();
  await expect.poll(marker).toBeUndefined();
});

test("workspaces taken over before handoff discard the pending selection", async () => {
  const h = await harness();
  await h.link.click();
  await expect.element(h.cancelWait).toBeVisible();
  h.takeOver();
  h.publish(imageMeta);
  await expect.element(h.screen.getByRole("heading", { name: "Settings active" })).toHaveFocus();
  await expect.poll(waitingLayer).toBeNull();
  await expect.poll(marker).toBeUndefined();
  expect(surface()).toBeNull();
  expect(h.cancel).toHaveBeenCalledTimes(1);
});
