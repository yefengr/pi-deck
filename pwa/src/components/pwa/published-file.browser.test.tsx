import { act, createRef, useState, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { Modal } from "@mantine/core";
import { PUBLISHED_FILE_TYPE, type PublishedFileDescriptor } from "@pi-air/protocol/session";
import type { TimelineEvent } from "@/lib/pi-air/protocol-v2/schema";
import type { TimelineViewItem } from "@/lib/pwa/timeline-runtime";
import { renderPwa } from "@/test/browser/render";
import { resetTextSizeStateForTest, setTextSize, TEXT_SIZE_STORAGE_KEY } from "@/lib/ui/text-size";
import { PublishedFile } from "./published-file";
import clip from "@/test/fixtures/320x180.mp4?url";
import { IMAGE_MAX_ZOOM, IMAGE_PULL_DISMISS_PX, IMAGE_UNDERZOOM_LIMIT } from "./published-image-gesture";
import { pointerAt } from "@/test/browser/swipe";
import { MessageList } from "./message-list";
import { ReaderLayoutContext } from "./reader-layout";
import { PublishedFilesProvider, type PublishedFilesView, type PublishedFileViewState } from "./published-files-context";

const readerCallbacks: { close: () => void; exit: () => void }[] = [];
vi.mock("./published-file-reader", async importOriginal => {
  const original = await importOriginal<typeof import("./published-file-reader")>();
  return { PublishedFileReader: (props: ComponentProps<typeof original.PublishedFileReader>) => {
    // 保留真实 Drawer 和 cleanup，只捕获边界回调以可重复验证迟到调用。
    readerCallbacks.push({ close: props.onClose, exit: props.onExitTransitionEnd });
    return <original.PublishedFileReader {...props} />;
  } };
});

const descriptor: PublishedFileDescriptor = { publication_id: "publication", file_name: "说明.md", mime_type: "text/markdown", byte_length: 20, tool_call_id: "publish-tool" };
const base = { session_id: "session", leaf_id: "leaf", group_id: "group", timestamp: 10 };
function published(file = descriptor): TimelineEvent & { kind: "custom" } {
  const { publication_id, ...data } = file;
  return { ...base, kind: "custom", event_id: publication_id, truncated: false, payload: { custom_type: PUBLISHED_FILE_TYPE, data } };
}
const event = (value: TimelineEvent): TimelineViewItem => ({ kind: "event", event: value });
const image: PublishedFileDescriptor = { ...descriptor, file_name: "图.png", mime_type: "image/png", byte_length: 100 };
const archive: PublishedFileDescriptor = { ...descriptor, file_name: "包.zip", mime_type: "application/zip" };
const imagePreview = { kind: "image" as const, width: 1, height: 1 };
const imageBlob = new Blob([Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1kAAAAASUVORK5CYII="), char => char.charCodeAt(0))], { type: "image/png" });
let urls: string[] = [];
let observers: { callback: IntersectionObserverCallback; element: Element }[] = [];
function visibility(visible: boolean) {
  flushSync(() => observers.forEach(({ callback, element }) => callback([{ isIntersecting: visible, target: element } as IntersectionObserverEntry], {} as IntersectionObserver)));
}
function blobUrl(blob = new Blob(["whole original"], { type: "text/plain" })) { const url = URL.createObjectURL(blob); urls.push(url); return url; }
beforeEach(() => {
  readerCallbacks.length = 0;
  observers = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private callback: IntersectionObserverCallback) {}
    observe(element: Element) { observers.push({ callback: this.callback, element }); }
    disconnect() {}
    unobserve() {}
  });
});
afterEach(async () => {
  await page.viewport(1280, 900);
  vi.unstubAllGlobals();
  urls.forEach(url => URL.revokeObjectURL(url));
  document.documentElement.style.removeProperty("--pwa-duration-image-in");
  document.documentElement.style.removeProperty("--pwa-duration-image-out");
  window.localStorage.removeItem(TEXT_SIZE_STORAGE_KEY);
  resetTextSizeStateForTest();
  urls = [];
});

async function harness({ file = descriptor, initial, canFetch = true, active = false, live = true, items, modal = false, unifiedDownload = false }: {
  file?: PublishedFileDescriptor; initial?: PublishedFileViewState; canFetch?: boolean; active?: boolean; live?: boolean;
  items?: TimelineViewItem[]; modal?: boolean; unifiedDownload?: boolean;
} = {}) {
  let state = initial;
  let fetch = canFetch;
  let busy = active;
  let activeKey: string | undefined;
  let records = items;
  let scopeToken = {};
  let provided = true;
  let dock: HTMLDivElement | null = null;
  let showModal!: (value: boolean) => void;
  let update!: () => void;
  let notify!: () => void;
  const onRead = vi.fn();
  const pin = vi.fn();
  const unpin = vi.fn();
  const reading = vi.fn();
  const open = vi.fn<PublishedFilesView["open"]>().mockResolvedValue(undefined);
  const refreshReference = vi.fn<NonNullable<PublishedFilesView["refreshReference"]>>().mockResolvedValue(undefined);
  const download = vi.fn<NonNullable<PublishedFilesView["download"]>>().mockResolvedValue(undefined);
  const handedOff = vi.fn<NonNullable<PublishedFilesView["handedOff"]>>();
  const releaseTemporary = vi.fn<NonNullable<PublishedFilesView["releaseTemporary"]>>(() => { state = undefined; notify(); });
  const cancel = vi.fn(() => { state = undefined; notify(); });
  const getState = () => state;
  function Harness() {
    const [, refresh] = useState(0);
    const [modalOpened, setModalOpened] = useState(false);
    update = () => flushSync(() => refresh(value => value + 1));
    // 真实控制器在事件之外通知，React 按普通优先级调度，不同步提交。
    notify = () => refresh(value => value + 1);
    showModal = value => flushSync(() => setModalOpened(value));
    const view: PublishedFilesView = { scopeToken, canFetch: fetch, active: busy, activeKey, getState, open, refreshReference, cancel, pin, unpin, onReadingChange: reading,
      ...(unifiedDownload && { download, handedOff, releaseTemporary }) };
    return <ReaderLayoutContext.Provider value={dock ? { target: dock, split: true, setActive: () => {} } : null}>
      <PublishedFilesProvider value={provided ? view : null!}>{records ? <MessageList items={records} hasEarlier={false} listRef={createRef()} bottomSentinelRef={createRef()} onScroll={() => {}} isLive={live} /> : <PublishedFile file={file} live={live} onRead={onRead} />}{modal ? <Modal opened={modalOpened} onClose={() => setModalOpened(false)} title="Top confirmation" portalProps={{ target: ".pwa-root" }}><button>Confirm</button></Modal> : null}</PublishedFilesProvider>
    </ReaderLayoutContext.Provider>;
  }
  const screen = await renderPwa(<Harness />);
  return { screen, setDock: (target: HTMLDivElement | null) => { dock = target; update(); }, publish: (value: PublishedFileViewState) => { state = value; notify(); }, open, refreshReference, download, handedOff, releaseTemporary, cancel, pin, unpin, reading, onRead, showModal, replaceScope: () => { scopeToken = {}; update(); }, removeProvider: () => { provided = false; update(); }, removeState: () => { state = undefined; update(); }, setItems: (next: TimelineViewItem[]) => { records = next; update(); }, update: (value: PublishedFileViewState | undefined = state, options: { canFetch?: boolean; active?: boolean; activeKey?: string } = {}) => { state = value; fetch = options.canFetch ?? fetch; busy = options.active ?? busy; activeKey = options.activeKey; update(); } };
}

const movie = { ...descriptor, file_name: "screen.MP4", mime_type: "application/octet-stream" };
const mp4 = { phase: "ready", receivedBytes: 20, byteLength: 20, mimeType: "video/mp4", preview: { kind: "video" } } as const;

test("mobile MP4 hint is static, cancellable and never plays a late download", async () => {
  await page.viewport(390, 844);
  const h = await harness({ items: [event(published(movie))] });
  visibility(true);
  expect(h.open).not.toHaveBeenCalled();
  const play = vi.spyOn(HTMLMediaElement.prototype, "play");
  try {
    h.open.mockImplementationOnce(async () => h.publish({ phase: "opening", receivedBytes: 0 }));
    await h.screen.getByRole("button", { name: "Play video screen.MP4" }).click();
    await waitForFileDrawer();
    expect(document.querySelector(".pwa-file-reader[data-image-reader] .pwa-video-cover")).not.toBeNull();
    h.update({ ...mp4, phase: "reading", receivedBytes: 5 });
    expect(document.querySelector(".pwa-file-feedback")?.textContent).toContain("25%");
    h.update({ ...mp4, phase: "reading" });
    expect(document.querySelector(".pwa-file-feedback")?.textContent).not.toContain("100%");
    await userEvent.click(document.querySelector(".pwa-tool-reader-close")!);
    expect(h.cancel).toHaveBeenCalledWith(movie.publication_id, "reader");
    h.update({ ...mp4, url: clip });
    await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
    expect(play).not.toHaveBeenCalled();
  } finally { play.mockRestore(); }
});

test("autoplay refusal leaves one native player, manual play works and scope loss stops it", async () => {
  const h = await harness({ items: [event(published(movie))], initial: { ...mp4, url: clip } });
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockRejectedValueOnce(new DOMException("blocked", "NotAllowedError"));
  try {
    await h.screen.getByRole("button", { name: "Play video screen.MP4" }).click();
    await waitForFileDrawer();
    const video = document.querySelector("video")!;
    expect(video.controls && video.playsInline && video.paused).toBe(true);
    expect(play).toHaveBeenCalledOnce();
    await video.play();
    await expect.poll(() => video.currentTime).toBeGreaterThan(0);
    h.replaceScope();
    expect(video.paused).toBe(true);
    expect(video.hasAttribute("src")).toBe(false);
    expect(h.open).not.toHaveBeenCalled();
  } finally { play.mockRestore(); }
});

test("legacy append restores interrupted playback without restarting a paused video", async () => {
  const h = await harness({ items: [event(published(movie))], initial: { ...mp4, url: clip } });
  await h.screen.getByRole("button", { name: "Play video screen.MP4" }).click();
  await waitForFileDrawer();
  const video = document.querySelector("video")!;
  await expect.poll(() => video.currentTime).toBeGreaterThan(0);
  const dock = document.createElement("div");
  document.body.append(dock);
  const move = Object.getOwnPropertyDescriptor(Element.prototype, "moveBefore");
  const play = vi.spyOn(video, "play");
  let shellMoves = 0;
  const append = Element.prototype.append;
  const relocate = vi.spyOn(Element.prototype, "append").mockImplementation(function (this: Element, ...nodes) {
    if (nodes.some(node => node instanceof Element && node.contains(video))) {
      if (!nodes.includes(video.parentElement!)) shellMoves++;
      video.pause();
      video.currentTime = 0;
      video.muted = false;
      video.volume = 1;
    }
    append.apply(this, nodes);
  });
  try {
    Object.defineProperty(Element.prototype, "moveBefore", { value: undefined, configurable: true });
    video.currentTime = 3;
    video.volume = 0.4;
    video.muted = true;
    await h.screen.getByRole("button", { name: "View video in fullscreen" }).click();
    await expect.poll(() => video.paused ? 0 : video.currentTime).toBeGreaterThan(3);
    video.pause();
    video.currentTime = 6;
    await h.screen.getByRole("button", { name: "Exit fullscreen" }).click();
    await expect.poll(() => document.querySelectorAll("[role=dialog]").length).toBe(1);
    expect(document.querySelector("video")).toBe(video);
    expect([video.paused, video.currentTime, video.volume, video.muted]).toEqual([true, 6, 0.4, true]);
    h.setDock(dock);
    await expect.poll(() => dock.querySelector("video")).toBe(video);
    expect(shellMoves).toBe(1);
    expect([video.paused, video.currentTime, video.volume, video.muted]).toEqual([true, 6, 0.4, true]);
    await video.play();
    h.setDock(null);
    await expect.poll(() => video.paused ? 0 : video.currentTime).toBeGreaterThan(6);
    expect(document.querySelectorAll("video")).toHaveLength(1);
    expect([video.volume, video.muted]).toEqual([0.4, true]);
    play.mockClear();
    h.setDock(dock);
    h.replaceScope();
    await Promise.resolve();
    expect(shellMoves).toBe(3);
    expect(video.paused && !video.hasAttribute("src")).toBe(true);
    expect(play).not.toHaveBeenCalled();
  } finally {
    play.mockRestore();
    dock.remove();
    relocate.mockRestore();
    if (move) Object.defineProperty(Element.prototype, "moveBefore", move);
    else Reflect.deleteProperty(Element.prototype, "moveBefore");
  }
});

test("unsupported media offers the same original without retrying or promoting denied previews", async () => {
  const url = blobUrl(new Blob(["not playable"], { type: "video/mp4" }));
  const h = await harness({ items: [event(published(movie))], initial: { ...mp4, url } });
  await h.screen.getByRole("button", { name: "Play video screen.MP4" }).click();
  await waitForFileDrawer();
  await expect.poll(() => document.querySelector(".pwa-file-feedback a")?.getAttribute("href")).toBe(url);
  expect(document.querySelector("video")).toBeNull();
  expect(h.open).not.toHaveBeenCalled();
  h.update({ ...mp4, url, preview: { kind: "none" } });
  expect(document.querySelector("button.pwa-video-cover")).toBeNull();
});

const linkedText = "正文 😀 [Linked file](./report.md)";
const linkedReply = event({ ...base, kind: "assistant", event_id: "reply", status: "complete", blocks: [{ type: "thinking", text: "Reasoning" }, { type: "text", text: linkedText }] });
const linkedSource = { reference: { event_id: "reply", block_index: 1, offset: linkedText.indexOf("[") } };
const linkedReady: PublishedFileViewState = { phase: "ready", receivedBytes: 6, byteLength: 6, fileName: "actual.txt", mimeType: "text/plain", preview: { kind: "text" }, text: "result" };

// 首帧已可访问，但按钮仍随抽屉移动；触发抽屉内操作前等面板停稳。
async function waitForFileDrawer() {
  // Mantine 的结束回调可能早于浏览器最后一帧；坐标测试还要等 CSS 位移真正结束。
  await expect.poll(() => document.querySelector('.pwa-file-reader:not([data-pwa-moving])')?.getAnimations().length).toBe(0);
}

function deferredLoad() {
  let finish!: () => void;
  const result = new Promise<void>(resolve => { finish = resolve; });
  return { result, finish };
}

test("unchanged streaming text takes its formal block position, then opens and refreshes using current metadata", async () => {
  const partial: TimelineViewItem = { kind: "partial", createdAt: 1, partial: { ...base, protocol_version: 3, type: "timeline_partial",
    partial_id: "reply:assistant:1", kind: "assistant", status: "delta", delta: linkedText } };
  const h = await harness({ items: [partial] });
  const button = h.screen.getByRole("button", { name: "Linked file", exact: true });
  await expect.element(h.screen.getByText("Linked file", { exact: true })).toBeVisible();
  const row = document.querySelector(".pwa-message.assistant")!;
  expect(row).not.toBeNull();
  expect(document.querySelector(".pwa-markdown a, .pwa-file-reference")).toBeNull();
  h.setItems([linkedReply]);
  await expect.element(button).toBeVisible();
  expect(document.querySelector(".pwa-message.assistant")).toBe(row);
  expect(h.refreshReference).not.toHaveBeenCalled();

  const pending = deferredLoad();
  const before = row.textContent;
  const height = row.getBoundingClientRect().height;
  h.refreshReference.mockImplementationOnce(() => {
    h.publish({ phase: "opening", receivedBytes: 0 });
    return pending.result;
  });
  (button.element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Enter}");
  const reader = h.screen.getByRole("dialog", { name: "Linked file" });
  await expect.element(reader.getByText("Fetching…", { exact: true })).toBeVisible();
  const drawer = reader.element();
  expect(h.refreshReference).toHaveBeenCalledWith(linkedSource, "view");
  expect(h.reading).toHaveBeenLastCalledWith(true);
  expect(row.textContent).toBe(before);
  expect(row.getBoundingClientRect().height).toBe(height);
  h.publish({ phase: "reading", receivedBytes: 3, byteLength: 6, fileName: "actual.txt" });
  await expect.poll(() => drawer.textContent).toContain("50%");
  h.publish({ ...linkedReady, url: blobUrl() });
  pending.finish();
  await expect.element(h.screen.getByRole("dialog", { name: "actual.txt" })).toBeVisible();
  await expect.element(h.screen.getByText("result", { exact: true })).toBeVisible();
  expect(document.querySelector(".pwa-file-reader")).toBe(drawer);
  expect(row.textContent).toBe(before);
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  expect(document.activeElement).toBe(button.element());

  const imageLoad = deferredLoad();
  h.refreshReference.mockImplementationOnce(() => {
    h.publish({ phase: "opening", receivedBytes: 0 });
    return imageLoad.result;
  });
  await button.click();
  await expect.element(reader.getByText("Fetching…", { exact: true })).toBeVisible();
  const imageDrawer = reader.element();
  await expect.poll(() => window.history.state?.piAirFileReader).toBeTruthy();
  expect(imageDrawer.textContent).not.toContain("result");
  h.publish({ ...linkedReady, fileName: "new.png", mimeType: "image/png", text: undefined, preview: imagePreview, url: blobUrl(imageBlob) });
  imageLoad.finish();
  await expect.element(h.screen.getByRole("img", { name: "new.png" })).toBeVisible();
  expect(document.querySelector(".pwa-file-reader")).toBe(imageDrawer);
  expect(h.refreshReference).toHaveBeenCalledTimes(2);
  expect(h.open).not.toHaveBeenCalled();
  history.back();
  await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  expect(document.activeElement).toBe(button.element());
  expect(h.cancel).not.toHaveBeenCalled();
  await h.screen.unmount();
});

test("a mobile link with unknown MIME opens only a lightbox when Host identifies an image, with just one Back", async () => {
  await page.viewport(390, 844);
  const h = await harness({ items: [linkedReply] });
  const link = h.screen.getByRole("button", { name: "Linked file" });
  h.refreshReference.mockImplementationOnce(async () => h.publish({ phase: "opening", receivedBytes: 0 }));
  await link.click();
  await expect.poll(() => history.state?.piAirFileReader).toBe(true);
  expect(document.querySelector(".pwa-file-reader")).toBeNull();
  h.publish({ phase: "reading", receivedBytes: 0, fileName: "new.png", mimeType: "image/png", preview: imagePreview });
  await waitForFileDrawer();
  const surface = h.screen.getByRole("dialog").element();
  expect(surface.hasAttribute("data-image-reader")).toBe(true);
  h.publish({ phase: "ready", receivedBytes: 100, fileName: "new.png", mimeType: "image/png", preview: imagePreview, url: blobUrl(imageBlob) });
  await expect.element(h.screen.getByRole("img", { name: "new.png" })).toBeVisible();
  expect([...document.querySelectorAll('[role="dialog"]')]).toEqual([surface]);
  expect(surface.hasAttribute("data-image-reader")).toBe(true);
  expect(document.querySelectorAll(".pwa-scrim")).toHaveLength(1);
  expect(history.state?.piAirLightbox).toBeUndefined();
  history.back();
  await expect.poll(() => surface.isConnected).toBe(false);
  await expect.element(link).toHaveFocus();
  expect(h.refreshReference).toHaveBeenCalledTimes(1);
  await h.screen.unmount();
});

test.each([true, false])("mobile reference follows verified video=%s despite the opposite suffix, with one Back", async actualVideo => {
  await page.viewport(390, 844);
  const text = actualVideo ? linkedText : linkedText.replace("report.md", "report.mp4");
  const reply = event({ ...base, kind: "assistant", event_id: "reply", status: "complete", blocks: [{ type: "text", text }] });
  const h = await harness({ items: [reply] });
  const link = h.screen.getByRole("button", { name: "Linked file" });
  h.refreshReference.mockImplementationOnce(async () => h.publish({ phase: "opening", receivedBytes: 0 }));
  await link.click();
  await expect.poll(() => history.state?.piAirFileReader).toBe(true);
  if (actualVideo) {
    expect(document.querySelector(".pwa-file-reader")).toBeNull();
    h.publish({ ...mp4, phase: "reading", fileName: "report.md" });
    await waitForFileDrawer();
    expect(document.querySelector(".pwa-file-reader[data-image-reader] .pwa-video-cover")).not.toBeNull();
    h.publish({ ...mp4, fileName: "report.md", url: clip });
    await expect.poll(() => document.querySelector("video")?.videoWidth).toBe(320);
  } else {
    await waitForFileDrawer();
    expect(document.querySelector(".pwa-file-reader[data-image-reader] .pwa-video-cover")).not.toBeNull();
    h.publish({ ...linkedReady, fileName: "report.mp4", url: blobUrl() });
    await expect.element(h.screen.getByText("result", { exact: true })).toBeVisible();
    expect(document.querySelector("video, .pwa-file-reader[data-image-reader]")).toBeNull();
  }
  expect(h.refreshReference).toHaveBeenCalledOnce();
  expect(history.state?.piAirLightbox).toBeUndefined();
  history.back();
  await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  await expect.element(link).toHaveFocus();
});

test("manual file references fetch only after explicit download and present a save action", async () => {
  const h = await harness({ items: [linkedReply], unifiedDownload: true });
  const nonPreview = { ...linkedReady, fileName: "当前.zip", mimeType: "application/zip", preview: { kind: "none" as const }, text: undefined };
  h.refreshReference.mockImplementationOnce(async () => h.publish({ ...nonPreview, phase: "manual" }));
  await h.screen.getByRole("button", { name: "Linked file" }).click();
  const download = h.screen.getByRole("button", { name: "Download original" });
  await expect.element(download).toBeVisible();
  expect(h.refreshReference.mock.calls).toEqual([[linkedSource, "view"]]);
  const drawer = h.screen.getByRole("dialog", { name: "当前.zip" }).element();
  expect(drawer.contains(download.element())).toBe(true);
  expect(drawer.querySelector("a[download]")).toBeNull();
  await waitForFileDrawer();

  h.update(undefined, { active: true, activeKey: "other-file" });
  await expect.element(download).toBeDisabled();
  expect(h.refreshReference).toHaveBeenCalledTimes(1);
  h.update(undefined, { active: false });
  await expect.element(download).toBeEnabled();
  const url = blobUrl();
  h.download.mockImplementationOnce(async () => h.publish({ ...nonPreview, url, intent: "download", stage: "save_ready" }));
  await download.click();
  const save = h.screen.getByRole("dialog", { name: "当前.zip" }).getByRole("link", { name: "Save file" });
  await expect.element(save).toHaveAttribute("href", url);
  await expect.element(save).toHaveAttribute("download", "当前.zip");
  expect(document.activeElement).toBe(save.element());
  expect(drawer.contains(save.element())).toBe(true);
  expect(h.refreshReference.mock.calls).toEqual([[linkedSource, "view"]]);
  expect(h.download).toHaveBeenCalledExactlyOnceWith(linkedSource, "card");
  expect(h.open).not.toHaveBeenCalled();
  await h.screen.unmount();
});

test("keyboard retries keep focus across repeated failures unless the user moves it", async () => {
  const h = await harness({ items: [linkedReply] });
  const failed = { phase: "error", error: "timeout", receivedBytes: 0 } as const;
  h.refreshReference.mockImplementationOnce(async () => h.publish(failed));
  await h.screen.getByRole("button", { name: "Linked file" }).click();
  await waitForFileDrawer();
  const retry = h.screen.getByRole("button", { name: "Retry" });
  const close = h.screen.getByRole("button", { name: "Close file reader" });
  (retry.element() as HTMLButtonElement).focus();
  for (const moveFocus of [false, false, true]) {
    const pending = deferredLoad();
    h.refreshReference.mockImplementationOnce(() => {
      h.publish({ phase: "opening", receivedBytes: 0 });
      return pending.result;
    });
    await userEvent.keyboard("{Enter}");
    await expect.element(h.screen.getByText("Fetching…", { exact: true })).toBeVisible();
    if (moveFocus) (close.element() as HTMLButtonElement).focus();
    h.publish(failed);
    pending.finish();
    await expect.element(retry).toBeVisible();
    await expect.element(moveFocus ? close : retry).toHaveFocus();
  }
  expect(h.refreshReference).toHaveBeenCalledTimes(4);
  await h.screen.unmount();
});

test("an unavailable reference is inert and stale results do not steal focus or reopen a reader", async () => {
  const offline = await harness({ items: [linkedReply], live: false });
  await expect.element(offline.screen.getByText("Linked file", { exact: true })).toBeVisible();
  expect(document.querySelector(".pwa-markdown a, .pwa-file-reference")).toBeNull();
  expect(offline.refreshReference).not.toHaveBeenCalled();
  await offline.screen.unmount();

  const h = await harness({ items: [linkedReply], modal: true, canFetch: false });
  await expect.element(h.screen.getByText("Linked file", { exact: true })).toBeVisible();
  expect(document.querySelector(".pwa-markdown a, .pwa-file-reference")).toBeNull();
  h.update(undefined, { canFetch: true });
  const button = h.screen.getByRole("button", { name: "Linked file" });
  h.refreshReference.mockImplementationOnce(async () => h.publish({ phase: "error", error: "not_available", receivedBytes: 0 }));
  await button.click();
  await expect.element(h.screen.getByRole("alert")).toHaveTextContent("The file on the computer is missing or unreadable");

  const drawer = h.screen.getByRole("dialog").element();
  expect(drawer.contains(h.screen.getByRole("alert").element())).toBe(true);
  const focusPending = deferredLoad();
  h.refreshReference.mockImplementationOnce(() => {
    h.publish({ phase: "opening", receivedBytes: 0 });
    return focusPending.result;
  });
  await waitForFileDrawer();
  await h.screen.getByRole("button", { name: "Retry" }).click();
  await expect.poll(() => drawer.textContent).toContain("Fetching…");
  h.showModal(true);
  await expect.element(h.screen.getByRole("dialog", { name: "Top confirmation" })).toBeVisible();
  const focused = document.activeElement;
  h.publish(linkedReady);
  await act(async () => focusPending.finish());
  expect(document.querySelector(".pwa-file-reader")).toBe(drawer);
  expect(document.activeElement).toBe(focused);
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => document.querySelectorAll('[role="dialog"]').length).toBe(1);
  await expect.poll(() => drawer.textContent).toContain("result");
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => document.querySelector('[role="dialog"]')).toBeNull();

  const scopePending = deferredLoad();
  h.refreshReference.mockImplementationOnce(() => {
    h.publish({ phase: "opening", receivedBytes: 0 });
    return scopePending.result;
  });
  await button.click();
  await expect.element(h.screen.getByRole("dialog")).toBeVisible();
  h.replaceScope();
  expect(h.cancel).not.toHaveBeenCalled();
  await act(async () => scopePending.finish());
  expect(document.querySelector(".pwa-file-reader")).toBeNull();
  expect(h.screen.getByText("Fetching…", { exact: true }).query()).toBeNull();
  await h.screen.unmount();
});

test.each(["opening", "reading"] as const)("closing during %s cancels only this reference and never reopens on a late result", async phase => {
  const h = await harness({ items: [linkedReply] });
  const button = h.screen.getByRole("button", { name: "Linked file" });
  const pending = deferredLoad();
  h.refreshReference.mockImplementationOnce(() => {
    h.publish({ phase, receivedBytes: 0 });
    return pending.result;
  });
  await button.click();
  await expect.element(h.screen.getByRole("dialog").getByText("Fetching…")).toBeVisible();
  await expect.poll(() => window.history.state?.piAirFileReader).toBeTruthy();
  if (phase === "opening") await userEvent.keyboard("{Escape}");
  else history.back();
  await expect.poll(() => h.cancel.mock.calls.length).toBe(1);
  await act(async () => { h.publish(linkedReady); pending.finish(); });
  await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  expect(document.activeElement).toBe(button.element());
  expect(h.reading).toHaveBeenLastCalledWith(false);
  expect(h.unpin).toHaveBeenCalledTimes(1);
  expect(document.querySelector(".pwa-markdown [role='alert'], .pwa-markdown [role='status']")).toBeNull();
  await h.screen.unmount();
});

test.each(["cancel", "save"])("a reference download survives removing the reader and can %s at the original link", async action => {
  const h = await harness({ items: [linkedReply], unifiedDownload: true });
  const metadata = { fileName: "current.zip", byteLength: 100, preview: { kind: "none" as const } };
  h.refreshReference.mockImplementationOnce(async () => h.publish({ ...metadata, phase: "manual", receivedBytes: 0 }));
  await h.screen.getByRole("button", { name: "Linked file" }).click();
  const pending = deferredLoad();
  h.download.mockImplementationOnce(() => {
    h.publish({ ...metadata, phase: "reading", intent: "download", receivedBytes: 25 });
    return pending.result;
  });
  try {
    await waitForFileDrawer();
    await h.screen.getByRole("button", { name: "Download original" }).click();
    const drawer = h.screen.getByRole("dialog", { name: "current.zip" });
    await expect.element(drawer.getByRole("status")).toHaveTextContent("25%");
    h.setItems([]);
    await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
    await expect.poll(() => window.history.state?.piAirFileReader).toBeUndefined();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.reading).toHaveBeenLastCalledWith(false);
    const url = blobUrl();
    if (action === "save") {
      h.update({ ...metadata, phase: "ready", intent: "download", stage: "save_ready", receivedBytes: 100, temporary: true, url });
      pending.finish();
    }
    h.setItems([linkedReply]);
    const reference = h.screen.getByRole("button", { name: "Linked file", exact: true });
    await expect.element(reference).toBeVisible();
    const source = reference.element().parentElement!;
    const inline = h.screen.getByRole("button", { name: "Cancel", exact: true });
    if (action === "cancel") {
      await expect.element(inline).toBeVisible();
      expect(source.contains(inline.element())).toBe(true);
      await inline.click();
      pending.finish();
      expect(h.cancel).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^reference:/), "card");
      expect(inline.query()).toBeNull();
    } else {
      const save = h.screen.getByRole("link", { name: "Save file", exact: true });
      await expect.element(save).toHaveAttribute("href", url);
      expect(source.contains(save.element())).toBe(true);
      save.element().addEventListener("click", event => event.preventDefault(), { once: true });
      await save.click();
      expect(h.handedOff).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^reference:/), url);
      expect(h.releaseTemporary).not.toHaveBeenCalled();
      await h.screen.getByRole("button", { name: "File saved — release temporary copy" }).click();
      expect(h.releaseTemporary).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^reference:/), url);
      expect(save.query()).toBeNull();
    }
    expect(h.download).toHaveBeenCalledExactlyOnceWith(linkedSource, "card");
    expect(h.refreshReference).toHaveBeenCalledExactlyOnceWith(linkedSource, "view");
    expect(h.screen.getByRole("dialog").query()).toBeNull();
  } finally { await h.screen.unmount(); }
});

test("a failed original download retries the download in place and closes without cancelling unrelated work", async () => {
  const h = await harness({ items: [linkedReply], unifiedDownload: true });
  h.refreshReference.mockImplementationOnce(async () => h.publish({ phase: "manual", receivedBytes: 0, fileName: "data.zip", preview: { kind: "none" } }));
  await h.screen.getByRole("button", { name: "Linked file" }).click();
  const drawer = h.screen.getByRole("dialog");
  h.download.mockImplementationOnce(async () => h.publish({ phase: "error", intent: "download", error: "timeout", receivedBytes: 0 }));
  await waitForFileDrawer();
  await drawer.getByRole("button", { name: "Download original" }).click();
  await expect.element(drawer.getByRole("alert")).toBeVisible();
  await expect.element(drawer.getByRole("heading", { name: "data.zip" })).toBeVisible();
  h.download.mockImplementationOnce(async () => h.publish({ phase: "ready", intent: "download", receivedBytes: 20, fileName: "data.zip", preview: { kind: "none" }, url: blobUrl() }));
  await drawer.getByRole("button", { name: "Retry" }).click();
  expect(h.refreshReference).toHaveBeenCalledExactlyOnceWith(linkedSource, "view");
  expect(h.download.mock.calls).toEqual([[linkedSource, "card"], [linkedSource, "card"]]);
  await expect.element(drawer.getByRole("link", { name: "Save file" })).toBeVisible();
  h.update(undefined, { active: true });
  await drawer.getByRole("button", { name: "Close file reader" }).click();
  await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  expect(h.cancel).not.toHaveBeenCalled();
  await h.screen.unmount();
});

test("legal custom is independent output and a summary boundary with one group completion", async () => {
  const tool = (id: string): TimelineEvent => ({ ...base, kind: "tool", event_id: id, tool_call_id: id, tool: "read", args: { path: `${id}.txt` }, status: "complete", truncated: false, result: {} });
  const unknown: TimelineEvent = { ...base, kind: "custom", event_id: "unknown", truncated: false, payload: { custom_type: "unknown", data: { file_name: "hidden" } } };
  const invalid: TimelineEvent = { ...published(), event_id: "invalid", payload: { custom_type: PUBLISHED_FILE_TYPE, data: { ...descriptor, source_path: "/private" } } };
  const items = [tool("a"), tool("b"), published(), tool("c"), unknown, invalid, { ...base, kind: "run_end", event_id: "end", status: "complete" } as TimelineEvent].map(event);
  const h = await harness({ items });
  await expect.element(h.screen.getByRole("button", { name: "Preview 说明.md", exact: true })).toBeVisible();
  expect(document.querySelectorAll(".pwa-published-file")).toHaveLength(1);
  // 文件行把工具分成两段，各自成组。
  // 已发布文件断开同轮工具组；组头摘要按成员统计，证明两侧分别成组。
  expect([...document.querySelectorAll("button.pwa-process-head")].map(head => head.getAttribute("title"))).toEqual(["Read 2 files", "Read 1 file"]);
  expect(document.querySelectorAll(".pwa-turn-meta")).toHaveLength(1);
  expect(document.querySelector(".pwa-published-file")?.closest(".pwa-process-group")).toBeNull();
  await h.screen.unmount();
});

test("history and disconnected metadata never fetch, even when a live gate remains true", async () => {
  const h = await harness({ file: image, live: false, initial: { phase: "ready", receivedBytes: 100, preview: imagePreview, url: blobUrl(imageBlob) } });
  visibility(true);
  await expect.element(h.screen.getByText("Connect and open the original session to fetch")).toBeVisible();
  expect(h.open).not.toHaveBeenCalled();
  expect(document.querySelector(".pwa-published-file button, .pwa-published-file a")).toBeNull();
  await h.screen.unmount();
  const offline = await harness({ file: image, canFetch: false });
  visibility(true);
  expect(offline.open).not.toHaveBeenCalled();
  expect(document.querySelector(".pwa-published-file button, .pwa-published-file a")).toBeNull();
  await offline.screen.unmount();
});

test("auto only near viewport, deduplicates failures, waits for busy without an offscreen queue", async () => {
  const h = await harness({ file: image, active: true });
  visibility(true);
  expect(h.open).not.toHaveBeenCalled();
  visibility(false);
  h.update(undefined, { active: false });
  expect(h.open).not.toHaveBeenCalled();
  h.open.mockRejectedValue(new Error("private path /secret"));
  visibility(true);
  await expect.poll(() => h.open.mock.calls.length).toBe(1);
  await expect.element(h.screen.getByText("Couldn't fetch the file. Try again.").last()).toBeVisible();
  visibility(false); visibility(true); h.update();
  expect(h.open).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).not.toContain("/secret");
  await h.screen.unmount();
});

test("automatic fetch failures reported by the controller leave a clickable error placeholder", async () => {
  const h = await harness({ file: image });
  h.update({ phase: "error", error: "timeout", receivedBytes: 0 });
  const preview = h.screen.getByRole("button", { name: "View image", exact: true });
  await expect.element(preview).toHaveTextContent("Couldn't fetch the file. Try again.");
  await preview.click();
  expect(h.onRead).toHaveBeenCalledTimes(1);
  await h.screen.unmount();
});

test("both image entrances can hand off while automatic fetching is active", async () => {
  const h = await harness({ file: image });
  const pending = deferredLoad();
  h.open.mockReturnValueOnce(pending.result);
  visibility(true);
  await expect.poll(() => h.open.mock.calls).toEqual([[image, "auto"]]);
  h.update({ phase: "reading", receivedBytes: 30, preview: imagePreview }, { active: true });
  const preview = h.screen.getByRole("button", { name: "View image", exact: true }).element() as HTMLButtonElement;
  const row = h.screen.getByRole("button", { name: "View", exact: true }).element() as HTMLButtonElement;
  expect(preview).toHaveClass("pwa-published-image");
  expect(row).toHaveClass("pwa-published-row");
  expect(h.screen.getByRole("button", { name: `Preview ${image.file_name}`, exact: true }).query()).toBeNull();
  await expect.element(h.screen.getByRole("button", { name: "Download", exact: true })).toBeDisabled();
  preview.click();
  row.click();
  expect(h.onRead.mock.calls).toEqual([[image, preview], [image, row]]);
  await act(async () => {
    h.publish({ phase: "ready", receivedBytes: 100, preview: imagePreview, url: blobUrl(imageBlob) });
    pending.finish();
  });
  expect(h.open.mock.calls).toEqual([[image, "auto"]]);
  expect(h.onRead).toHaveBeenCalledTimes(2);
  expect(h.screen.getByRole("button", { name: "View image", exact: true }).element()).toBe(preview);
  await h.screen.unmount();
});

test("closing a manually opened image cancels its read without starting an automatic retry", async () => {
  const h = await harness({ file: image, items: [event(published(image))] });
  const pending = deferredLoad();
  h.open.mockImplementationOnce(() => {
    h.publish({ phase: "opening", receivedBytes: 0 });
    return pending.result;
  });
  const preview = h.screen.getByRole("button", { name: "View image", exact: true });
  await preview.click();
  await expect.element(h.screen.getByRole("dialog").getByRole("status")).toHaveTextContent("Fetching…");
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  expect(h.cancel).toHaveBeenCalledTimes(1);
  visibility(true);
  await act(async () => pending.finish());
  expect(h.open).toHaveBeenCalledExactlyOnceWith(image, "view");
  expect(preview.element()).toHaveFocus();
  await h.screen.unmount();
});

test("current metadata decides large image and none, never old image MIME", async () => {
  const h = await harness({ file: image, initial: { phase: "manual", receivedBytes: 0, preview: imagePreview, byteLength: 15 * 1024 * 1024, fileName: "当前照片.png" } });
  visibility(true);
  await expect.element(h.screen.getByText("Large image — click to fetch")).toBeVisible();
  expect(document.querySelector(".pwa-published-image")).toBeNull();
  expect(document.querySelector(".pwa-published-meta")).toHaveTextContent("15 MiB · Large image — click to fetch");
  expect(h.open).not.toHaveBeenCalled();
  const preview = h.screen.getByRole("button", { name: "View", exact: true });
  await preview.click();
  expect(h.onRead).toHaveBeenCalledExactlyOnceWith(image, preview.element());
  expect(h.open).not.toHaveBeenCalled();
  const url = blobUrl(imageBlob);
  h.update({ phase: "ready", receivedBytes: 15 * 1024 * 1024, byteLength: 15 * 1024 * 1024, preview: imagePreview, url });
  await expect.element(h.screen.getByRole("link", { name: "Download", exact: true })).toHaveAttribute("href", url);
  expect(document.querySelector(".pwa-published-image")).toBeNull();
  expect(h.pin).not.toHaveBeenCalled();
  h.update({ phase: "manual", receivedBytes: 0, preview: { kind: "none" }, fileName: "current.zip", mimeType: "application/zip", byteLength: 2048 });
  await expect.element(h.screen.getByTitle("current.zip", { exact: true })).toBeVisible();
  expect(document.querySelector(".pwa-published-image")).toBeNull();
  expect(h.screen.getByRole("button", { name: "View", exact: true }).query()).toBeNull();
  await h.screen.getByRole("button", { name: "Download", exact: true }).click();
  expect(h.open).toHaveBeenLastCalledWith(image, "download");
  await h.screen.unmount();
});

test.each(["image/png", "image/gif", "image/webp"])("server-denied %s stays download-only even after becoming ready", async mimeType => {
  const file = { ...image, mime_type: mimeType };
  const h = await harness({ file, initial: { phase: "manual", receivedBytes: 0, preview: { kind: "none" }, mimeType } });
  visibility(true);
  expect(h.open).not.toHaveBeenCalled();
  expect(document.querySelector(".pwa-published-file img")).toBeNull();
  expect(h.screen.getByRole("button", { name: "View image", exact: true }).query()).toBeNull();
  expect(h.screen.getByRole("button", { name: "View", exact: true }).query()).toBeNull();
  await h.screen.getByRole("button", { name: "Download", exact: true }).click();
  expect(h.open).toHaveBeenCalledWith(file, "download");

  const url = blobUrl(new Blob(["unchanged original"], { type: "application/octet-stream" }));
  h.update({ phase: "ready", receivedBytes: file.byte_length, preview: { kind: "none" }, mimeType, url });
  const save = h.screen.getByRole("link", { name: "Download", exact: true });
  await expect.element(save).toBeVisible();
  expect(save.element().getAttribute("href")).toBe(url);
  expect(save.element().getAttribute("download")).toBe(file.file_name);
  expect(document.querySelector(".pwa-published-file img")).toBeNull();
  expect(h.screen.getByRole("button", { name: "View", exact: true }).query()).toBeNull();
  expect(h.onRead).not.toHaveBeenCalled();
  await h.screen.unmount();
});

test("the card delegates the download and keeps the complete original manually savable after disconnection", async () => {
  const h = await harness({ file: archive, unifiedDownload: true });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const pending = deferredLoad();
  const url = blobUrl();
  h.download.mockImplementationOnce(() => {
    h.publish({ phase: "reading", intent: "download", receivedBytes: 5 });
    return pending.result;
  });
  try {
    await h.screen.getByRole("button", { name: "Download", exact: true }).click();
    await expect.element(h.screen.getByRole("status")).toHaveTextContent("25%");
    expect(click).not.toHaveBeenCalled();
    expect(h.screen.getByRole("link", { name: "Download", exact: true }).query()).toBeNull();
    await act(async () => {
      h.publish({ phase: "ready", intent: "download", stage: "handed_off", receivedBytes: 20, preview: { kind: "none" }, fileName: "../成果.zip", url });
      pending.finish();
    });
    expect(click).not.toHaveBeenCalled();
    const save = h.screen.getByRole("link", { name: "Save file", exact: true });
    await expect.element(save).toHaveAttribute("href", url);
    await expect.element(save).toHaveAttribute("download", ".._成果.zip");
    expect(h.download).toHaveBeenCalledExactlyOnceWith(archive, "card");
    expect(h.open).not.toHaveBeenCalled();
    h.update(undefined, { canFetch: false });
    await expect.element(save).toBeVisible();
    expect(h.onRead).not.toHaveBeenCalled();
  } finally {
    click.mockRestore();
    await h.screen.unmount();
  }
});

test("a ready preview remains readable and downloadable after disconnection", async () => {
  const url = blobUrl();
  const h = await harness({ canFetch: false, initial: { ...linkedReady, url } });
  const view = h.screen.getByRole("button", { name: "View", exact: true });
  await view.click();
  expect(h.onRead).toHaveBeenCalledExactlyOnceWith(descriptor, view.element());
  await expect.element(h.screen.getByRole("link", { name: "Download", exact: true })).toHaveAttribute("href", url);
  expect(h.open).not.toHaveBeenCalled();
  expect(h.pin).not.toHaveBeenCalled();
  await h.screen.unmount();
});

test("safe bounded file reader escapes raw HTML and blocks external resources", async () => {
  const text = '# Report\n![secret](https://invalid.example/secret.png)\n<script>alert(1)</script>\n[bad](javascript:alert(1))\n[local](file:///secret)\n[ok](https://example.com)\n' + "x".repeat(100000);
  const h = await harness({ items: [event(published())], initial: { phase: "ready", receivedBytes: 110000, byteLength: 110000, preview: { kind: "text" }, mimeType: "text/markdown", text, url: blobUrl() } });
  await h.screen.getByRole("button", { name: "View", exact: true }).click();
  await expect.element(h.screen.getByRole("dialog", { name: descriptor.file_name, exact: true })).toBeVisible();
  await expect.element(h.screen.getByRole("button", { name: "Source", exact: true })).toHaveAttribute("aria-pressed", "true");
  expect(document.querySelector(".pwa-reader-file-info")?.textContent).toContain("107.4 KiB");
  expect(document.querySelector(".pwa-reader-meta-line")?.textContent).toContain("Partial preview");
  await h.screen.getByRole("button", { name: "Source", exact: true }).click();
  await expect.element(h.screen.getByRole("heading", { name: "Report" })).toBeVisible();
  expect(document.querySelector(".pwa-file-reader img, .pwa-file-reader script, .pwa-file-reader iframe")).toBeNull();
  expect(document.querySelector('.pwa-file-reader a[href^="javascript:"], .pwa-file-reader a[href^="file:"]')).toBeNull();
  expect(document.querySelector('.pwa-file-reader a[href="https://example.com/"]')?.getAttribute("rel")).toBe("noopener noreferrer");
  await expect.element(h.screen.getByText("Only part of the content is shown. Save the file for the complete original.")).toBeVisible();
  expect(document.querySelector(".pwa-file-reader-scroll")!.textContent!.length).toBeLessThan(66000);
  await h.screen.getByRole("button", { name: "Close file reader" }).click();
  await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  await h.screen.unmount();
  const raw = await harness({ items: [event(published())], initial: { phase: "ready", receivedBytes: 20, preview: { kind: "text" }, mimeType: "image/svg+xml", text: '<svg onload="alert(1)"><script>bad()</script></svg>', url: blobUrl() } });
  await raw.screen.getByRole("button", { name: "View", exact: true }).click();
  await expect.poll(() => document.querySelector(".pwa-file-plain")?.textContent).toContain("<svg");
  expect(document.querySelector(".pwa-file-reader svg[onload], .pwa-file-reader script")).toBeNull();
  await raw.screen.getByRole("button", { name: "Close file reader" }).click();
  await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  await raw.screen.unmount();
});

test("published Markdown shares document preview, original metadata, TOC and save capability", async () => {
  await page.viewport(320, 740);
  setTextSize("xlarge");
  const text = "# First\n\n## Second\n\n".padEnd(3072, "x");
  const file = { ...descriptor, file_name: "a-very-long-published-document-name.md", byte_length: 3072 };
  const url = blobUrl();
  const h = await harness({ file, items: [event(published(file))], initial: { phase: "ready", receivedBytes: 3072, preview: { kind: "text" }, text, url } });
  await h.screen.getByRole("button", { name: "View", exact: true }).click();
  await expect.element(h.screen.getByRole("heading", { name: "First", exact: true })).toBeVisible();
  expect(document.querySelector(".pwa-reader-file-info")?.textContent).toBe("Markdown · 3 KiB");
  const info = document.querySelector<HTMLElement>(".pwa-file-reader-scroll .pwa-reader-meta-line")!;
  expect(info).toBe(document.querySelector(".pwa-reader-file-info"));
  expect(document.querySelector(".pwa-file-reader .pwa-reader-document-toolbar")).toBeNull();
  expect(h.screen.getByRole("button", { name: "Copy content", exact: true }).query()).toBeNull();
  expect(Math.round(document.querySelector(".pwa-file-markdown")!.getBoundingClientRect().top - info.getBoundingClientRect().bottom)).toBe(16);
  const contents = h.screen.getByRole("button", { name: "Contents", exact: true });
  const header = document.querySelector<HTMLElement>(".pwa-file-reader-header")!;
  expect(header.scrollWidth).toBe(header.clientWidth);
  const save = header.querySelector<HTMLElement>('a[download]')!;
  const toggle = h.screen.getByRole("button", { name: "Source", exact: true });
  expect(header.contains(toggle.element())).toBe(true);
  expect(toggle.element().nextElementSibling).toBe(contents.element());
  expect(Math.round(contents.element().getBoundingClientRect().right)).toBeLessThanOrEqual(Math.round(save.getBoundingClientRect().left));
  expect(Math.round(save.getBoundingClientRect().width)).toBeGreaterThanOrEqual(44);
  (contents.element() as HTMLButtonElement).focus();
  await contents.click();
  const chapter = h.screen.getByRole("button", { name: "Second", exact: true });
  await chapter.click();
  await expect.element(chapter).not.toBeInTheDocument();
  await expect.poll(() => document.querySelector(".pwa-reader-toc")).toBeNull();
  expect(document.activeElement).toBe(contents.element());
  expect(document.querySelector(".pwa-file-reader")).not.toBeNull();
  await toggle.click();
  expect(contents.query()).toBeNull();
  expect(document.querySelector(".pwa-file-plain")?.textContent).toBe(text);
  expect(document.querySelector(".pwa-file-reader a[download]")?.getAttribute("href")).toBe(url);
  await h.screen.getByRole("button", { name: "Close file reader" }).click();
  await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  await expect.poll(() => window.history.state?.piAirFileReader).toBeFalsy();
  await h.screen.unmount();
});

test("only a reverified matching reference restores the Markdown source choice and scroll position", async () => {
  const text = "# Report\n\n## Details\n\n" + "Saved lines.\n\n".repeat(200);
  const ready = { ...linkedReady, fileName: "notes.md", mimeType: "text/markdown", text, byteLength: text.length, sha256: "a".repeat(64) };
  const h = await harness({ items: [linkedReply] });
  h.refreshReference.mockImplementationOnce(async () => h.publish(ready));
  await h.screen.getByRole("button", { name: "Linked file", exact: true }).click();
  const toggle = h.screen.getByRole("button", { name: "Source", exact: true });
  const scroll = () => document.querySelector<HTMLElement>(".pwa-file-reader-scroll");
  try {
    await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
    await toggle.click();
    expect(scroll()!.querySelector("[data-reader-preview]")).toBeNull();
    scroll()!.scrollTop = 320;
    for (const match of [true, false]) {
      h.update({ phase: "opening", receivedBytes: 0, fileName: "notes.md" });
      await expect.element(toggle).not.toBeInTheDocument();
      expect(scroll()).toBeNull();
      h.update(match ? ready : { ...ready, sha256: "b".repeat(64) });
      await expect.element(toggle).toHaveAttribute("aria-pressed", String(match));
      await expect.poll(() => scroll()?.scrollTop).toBe(match ? 320 : 0);
      expect(Boolean(scroll()!.querySelector("[data-reader-preview]"))).toBe(!match);
    }
    await userEvent.keyboard("{Escape}");
    await expect.poll(scroll).toBeNull();
  } finally { await h.screen.unmount(); }
});

test("plain text reader follows the code text size token", async () => {
  setTextSize("large");
  const plainFile: PublishedFileDescriptor = { ...descriptor, file_name: "notes.txt", mime_type: "text/plain" };
  const h = await harness({ file: plainFile, items: [event(published(plainFile))], initial: { phase: "ready", receivedBytes: 20, preview: { kind: "text" }, mimeType: "text/plain", text: "plain content", url: blobUrl() } });
  await h.screen.getByRole("button", { name: "View", exact: true }).click();
  await expect.poll(() => document.querySelector(".pwa-file-plain")?.textContent).toContain("plain content");
  expect(getComputedStyle(document.querySelector(".pwa-file-plain")!).fontSize).toBe("16px");
  expect(document.querySelector(".pwa-reader-source-toggle, .pwa-reader-toc-toggle")).toBeNull();
  await h.screen.getByRole("button", { name: "Close file reader" }).click();
  await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  await h.screen.unmount();
});

test("reader pins through exit, releases reading lock, returns focus, and Escape closes only top layer", async () => {
  const h = await harness({ modal: true, items: [event(published())], initial: { phase: "ready", receivedBytes: 20, preview: { kind: "text" }, text: "safe content", url: blobUrl() } });
  const trigger = h.screen.getByRole("button", { name: "View", exact: true });
  await trigger.click();
  await expect.poll(() => document.activeElement?.tagName).toBe("H2");
  expect(h.pin).toHaveBeenCalledWith("publication");
  expect(h.reading).toHaveBeenLastCalledWith(true);
  h.showModal(true);
  await expect.element(h.screen.getByRole("heading", { name: "Top confirmation" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(h.screen.getByText("Top confirmation")).not.toBeInTheDocument();
  expect(document.querySelector(".pwa-file-reader")).not.toBeNull();
  const unpins = h.unpin.mock.calls.length;
  await userEvent.keyboard("{Escape}");
  expect(h.unpin.mock.calls.length).toBe(unpins);
  await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  await expect.poll(() => h.unpin.mock.calls.length).toBe(unpins + 1);
  await expect.poll(() => h.reading.mock.lastCall?.[0]).toBe(false);
  expect(document.activeElement).toBe(trigger.element());
  expect(h.cancel).not.toHaveBeenCalled();
  await h.screen.unmount();
});

test("system Back closes only the file reader without cancelling transfer", async () => {
  const h = await harness({ items: [event(published())], initial: { phase: "ready", receivedBytes: 20, preview: { kind: "text" }, text: "safe content", url: blobUrl() } });
  await h.screen.getByRole("button", { name: "View", exact: true }).click();
  // 历史标记可能早于 Portal 挂载；先确认打开态，避免把尚未挂载误判为返回后的卸载。
  await expect.element(h.screen.getByRole("dialog", { name: descriptor.file_name, exact: true })).toBeVisible();
  await expect.poll(() => window.history.state?.piAirFileReader).toBeTruthy();
  window.history.back();
  // 等原生返回提交后再卸载，防止 cleanup 对尚未撤回的记录再次调用 history.back()。
  await expect.poll(() => window.history.state?.piAirFileReader).toBeUndefined();
  await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  expect(h.cancel).not.toHaveBeenCalled();
  await h.screen.unmount();
});

test.each([390, 1280].flatMap(width => [false, true].map(reduce => ({ width, reduce }))))("file reader plays its enter motion when opened at $width (reduce=$reduce)", async ({ width, reduce }) => {
  await page.viewport(width, 844);
  await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" }] });
  const h = await harness({ items: [event(published())], initial: { phase: "ready", receivedBytes: 20, preview: { kind: "text" }, text: "safe content", url: blobUrl() } });
  try {
    const seen = { minOpacity: 1, maxLeft: 0, finalLeft: 0 };
    let stop = false;
    const tick = () => {
      const node = document.querySelector<HTMLElement>(".pwa-file-reader");
      if (node) {
        seen.minOpacity = Math.min(seen.minOpacity, Number(getComputedStyle(node).opacity));
        seen.finalLeft = Math.round(node.getBoundingClientRect().left);
        seen.maxLeft = Math.max(seen.maxLeft, seen.finalLeft);
      }
      if (!stop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    await h.screen.getByRole("button", { name: "View", exact: true }).click();
    await expect.poll(() => window.history.state?.piAirFileReader).toBeTruthy();
    await new Promise(resolve => setTimeout(resolve, 500));
    stop = true;
    if (reduce) {
      // 减少动态效果：无位移，只淡入。
      expect(seen.maxLeft).toBe(seen.finalLeft);
      expect(seen.minOpacity).toBeLessThan(1);
    } else {
      // 阅读器必须从屏外滑入，而不是直接出现在终点；面板全程不透明。
      expect(seen.maxLeft).toBeGreaterThan(seen.finalLeft);
      expect(seen.minOpacity).toBe(1);
    }
    await h.screen.unmount();
  } finally {
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
    window.history.replaceState(null, "");
  }
});

/** 首次获取和阅读器进出共用宽松等待窗口，不再包含固定完成态停留。 */
const FILE_READER_WAIT = { timeout: 3000 };

/** 首次查看：先经历获取再就绪；就绪后主线程忙于重渲染，模拟真机上帧已到期才继续打开阅读器。 */
function fetchOnFirstView(h: Awaited<ReturnType<typeof harness>>) {
  const ready: PublishedFileViewState = { phase: "ready", receivedBytes: 20, preview: { kind: "text" }, text: "safe content", url: blobUrl() };
  h.open.mockImplementation(async () => {
    h.publish({ phase: "opening", receivedBytes: 0 });
    await new Promise(resolve => setTimeout(resolve, 30));
    h.publish({ phase: "reading", receivedBytes: 10 });
    await new Promise(resolve => setTimeout(resolve, 30));
    h.publish(ready);
    const busyUntil = performance.now() + 40;
    while (performance.now() < busyUntil) { /* 占住主线程直到下一帧到期 */ }
  });
}

test("first view slides the reader in while acquiring the preview", async () => {
  await page.viewport(390, 844);
  const h = await harness({ items: [event(published())] });
  fetchOnFirstView(h);
  try {
    const seen = { maxLeft: 0, finalLeft: 0 };
    let stop = false;
    const tick = () => {
      const node = document.querySelector<HTMLElement>(".pwa-file-reader");
      if (node) {
        seen.finalLeft = Math.round(node.getBoundingClientRect().left);
        seen.maxLeft = Math.max(seen.maxLeft, seen.finalLeft);
      }
      if (!stop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    await h.screen.getByRole("button", { name: "View", exact: true }).click();
    await expect.element(h.screen.getByRole("dialog", { name: descriptor.file_name, exact: true }), FILE_READER_WAIT).toBeVisible();
    await new Promise(resolve => setTimeout(resolve, 500));
    stop = true;
    expect(h.open).toHaveBeenCalledWith(descriptor, "view");
    // 挂载与打开不得合并到同一次提交，否则阅读器直接出现在终点。
    expect(seen.maxLeft).toBeGreaterThan(seen.finalLeft);
    expect(seen.finalLeft).toBe(0);
    await h.screen.unmount();
  } finally {
    window.history.replaceState(null, "");
  }
});

test("first view returns focus to the View button that started the fetch", async () => {
  const h = await harness({ items: [event(published())] });
  fetchOnFirstView(h);
  const trigger = h.screen.getByRole("button", { name: "View", exact: true });
  await trigger.click();
  await expect.element(h.screen.getByRole("dialog", { name: descriptor.file_name, exact: true }), FILE_READER_WAIT).toBeVisible();
  await expect.poll(() => document.activeElement?.tagName).toBe("H2");
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  // 卡片在传输中保持为同一个整行入口，关闭后焦点回到该按钮而非消息列表。
  await expect.poll(() => document.activeElement).toBe(trigger.element());
  expect(trigger.element()).toHaveClass("pwa-published-row");
  await h.screen.unmount();
});

test("first view keeps the row stable, reports progress only in the reader and does not fetch cached views", async () => {
  const h = await harness({ items: [event(published())] });
  const pending = deferredLoad();
  h.open.mockImplementationOnce(() => {
    h.publish({ phase: "opening", receivedBytes: 0 });
    return pending.result;
  });
  const trigger = h.screen.getByRole("button", { name: "View", exact: true });
  const row = trigger.element();
  const height = row.getBoundingClientRect().height;
  const metadata = row.textContent;
  await trigger.click();
  const reader = h.screen.getByRole("dialog", { name: descriptor.file_name, exact: true });
  await expect.element(reader.getByRole("status")).toHaveTextContent("Fetching…");
  const drawer = reader.element();
  h.update({ phase: "reading", receivedBytes: 10, byteLength: 20 });
  await expect.element(reader.getByRole("status")).toHaveTextContent("50%");
  expect(row.getBoundingClientRect().height).toBe(height);
  expect(row.textContent).toBe(metadata);
  expect(row.closest(".pwa-published-file")?.querySelector("[role=status], .pwa-published-progress")).toBeNull();
  await act(async () => {
    h.publish({ ...linkedReady, fileName: descriptor.file_name, byteLength: 6 });
    pending.finish();
  });
  await expect.element(reader.getByText("result", { exact: true })).toBeVisible();
  expect(reader.element()).toBe(drawer);
  expect(drawer.querySelector(".pwa-file-feedback")).toBeNull();
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  expect(trigger.element()).toBe(row);
  await trigger.click();
  await expect.element(reader.getByText("result", { exact: true })).toBeVisible();
  expect(reader.element().querySelector(".pwa-file-feedback")).toBeNull();
  expect(h.open).toHaveBeenCalledExactlyOnceWith(descriptor, "view");
  await h.screen.unmount();
});

test("the whole text row hands off synchronously without opening a transfer on the card", async () => {
  const h = await harness();
  const button = h.screen.getByRole("button", { name: "View", exact: true }).element() as HTMLButtonElement;
  expect(button).toHaveClass("pwa-published-row");
  expect(button.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  (button.querySelector(".pwa-published-name") as HTMLElement).click();
  expect(h.onRead).toHaveBeenCalledExactlyOnceWith(descriptor, button);
  expect(h.open).not.toHaveBeenCalled();
  const eye = h.screen.getByRole("button", { name: `Preview ${descriptor.file_name}`, exact: true }).element();
  const download = h.screen.getByRole("button", { name: "Download", exact: true }).element();
  expect(eye.parentElement).toBe(button.parentElement);
  expect(download.parentElement).toBe(button.parentElement);
  expect(button.closest("article")?.querySelectorAll("button, a")).toHaveLength(3);
  await h.screen.unmount();
});

test("repeated clicks do not create another reader or start a second preview transfer", async () => {
  const h = await harness({ items: [event(published())], initial: { phase: "reading", receivedBytes: 4, byteLength: 20 } });
  const pending = deferredLoad();
  h.open.mockReturnValueOnce(pending.result);
  const button = h.screen.getByRole("button", { name: "View", exact: true }).element() as HTMLButtonElement;
  button.click();
  button.click();
  await expect.element(h.screen.getByRole("dialog").getByRole("status")).toHaveTextContent("20%");
  expect(document.querySelectorAll(".pwa-file-reader")).toHaveLength(1);
  expect(h.open).toHaveBeenCalledExactlyOnceWith(descriptor, "view");
  await act(async () => { h.publish(linkedReady); pending.finish(); });
  await h.screen.unmount();
});

test.each(["cancel", "scope", "disconnect", "unmount"])("a late download does not synthesize a component save after %s", async action => {
  const h = await harness({ file: archive, unifiedDownload: true });
  const pending = deferredLoad();
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  h.download.mockImplementationOnce(() => {
    h.publish({ phase: "opening", intent: "download", receivedBytes: 0 });
    return pending.result;
  });
  try {
    await h.screen.getByRole("button", { name: "Download", exact: true }).click();
    expect(h.download).toHaveBeenCalledExactlyOnceWith(archive, "card");
    if (action === "cancel") {
      await h.screen.getByRole("button", { name: "Cancel", exact: true }).click();
      expect(h.cancel).toHaveBeenCalledExactlyOnceWith(archive.publication_id, "card");
    }
    if (action === "scope") h.replaceScope();
    if (action === "disconnect") h.update(undefined, { canFetch: false });
    if (action === "unmount") await h.screen.unmount();
    await act(async () => {
      if (action !== "unmount") h.publish({ phase: "ready", receivedBytes: 20, preview: { kind: "none" }, url: blobUrl() });
      pending.finish();
    });
    expect(click).not.toHaveBeenCalled();
    expect(h.onRead).not.toHaveBeenCalled();
  } finally {
    click.mockRestore();
    if (action !== "unmount") await h.screen.unmount();
  }
});

test("a failed preview reports and retries in the reader without changing the card", async () => {
  await page.viewport(390, 844);
  const h = await harness({ items: [event(published())] });
  const row = h.screen.getByRole("button", { name: "View", exact: true });
  const trigger = row.element();
  const height = trigger.getBoundingClientRect().height;
  h.open.mockImplementationOnce(async () => {
    h.publish({ phase: "error", error: "timeout", receivedBytes: 0 });
    throw new Error("private path /secret");
  });
  await row.click();
  const reader = h.screen.getByRole("dialog");
  await expect.element(reader.getByRole("alert")).toHaveTextContent("Couldn't fetch the file. Try again.");
  expect(trigger.getBoundingClientRect().height).toBe(height);
  expect(trigger.closest("article")?.querySelector("[role=alert]")).toBeNull();
  expect(document.body.textContent).not.toContain("/secret");
  await waitForFileDrawer();
  h.open.mockImplementationOnce(async () => h.publish(linkedReady));
  await reader.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.element(reader.getByText("result", { exact: true })).toBeVisible();
  expect(h.open.mock.calls).toEqual([[descriptor, "view"], [descriptor, "view"]]);
  await h.screen.unmount();
});

test("a failed download of a file without preview retries with the shared retry icon", async () => {
  const h = await harness({ file: archive });
  const card = document.querySelector(".pwa-published-file")!;
  const height = card.getBoundingClientRect().height;
  h.open.mockRejectedValueOnce(new Error("unsafe network detail"));
  await h.screen.getByRole("button", { name: "Download", exact: true }).click();
  const retry = h.screen.getByRole("button", { name: "Retry", exact: true });
  await expect.element(h.screen.getByRole("alert")).toHaveTextContent("Couldn't fetch the file. Try again.");
  expect(card.getBoundingClientRect().height).toBe(height);
  expect(retry.element()).toHaveClass("pwa-icon-button");
  expect(retry.element().querySelector("svg")).toHaveClass("lucide-refresh-cw");
  expect(retry.element().getBoundingClientRect().width).toBe(44);
  expect(retry.element().getBoundingClientRect().height).toBe(44);
  expect(document.body.textContent).not.toContain("unsafe network detail");
  await retry.click();
  expect(h.open.mock.calls).toEqual([[archive, "download"], [archive, "download"]]);
  await h.screen.unmount();
});

test("the desktop file reader header clears a translucent status bar on the main background", async () => {
  const safeTop = 24;
  await page.viewport(1024, 768);
  document.documentElement.style.setProperty("--pwa-safe-top", `${safeTop}px`);
  try {
    const h = await harness({ items: [event(published())], initial: { phase: "ready", receivedBytes: 20, preview: { kind: "text" }, mimeType: "text/markdown", text: "# Report", url: blobUrl() } });
    await h.screen.getByRole("button", { name: "View", exact: true }).click();
    await expect.element(h.screen.getByRole("dialog", { name: descriptor.file_name, exact: true })).toBeVisible();
    const header = document.querySelector<HTMLElement>(".pwa-file-reader-header")!;
    // 正文挂载后，标题、源码、保存与关闭均在安全区下方的 12 + 64px 标题带内。
    await expect.element(h.screen.getByRole("button", { name: "Source", exact: true })).toBeVisible();
    const children = [...header.children].filter(child => child.getBoundingClientRect().height > 0);
    expect(children.length).toBe(4);
    expect(Math.round(header.getBoundingClientRect().height)).toBe(76 + safeTop);
    for (const child of children) {
      const box = child.getBoundingClientRect();
      expect(Math.abs(box.top + box.height / 2 - (safeTop + 44)), child.className).toBeLessThanOrEqual(1);
    }
    // 顶栏与阅读器同用主界面底色，状态栏与主界面一致。
    const probe = document.createElement("div");
    probe.style.background = "var(--pwa-bg)";
    document.querySelector(".pwa-root")!.append(probe);
    const main = getComputedStyle(probe).backgroundColor;
    probe.remove();
    for (const element of [header, document.querySelector<HTMLElement>(".pwa-file-reader")!]) {
      expect(getComputedStyle(element).backgroundColor).toBe(main);
    }
    await h.screen.unmount();
  } finally {
    document.documentElement.style.removeProperty("--pwa-safe-top");
    window.history.replaceState(null, "");
  }
});

test("the mobile file reader header starts with a back button and keeps the name on one line", async () => {
  await page.viewport(390, 844);
  try {
    const h = await harness({ items: [event(published())], initial: { phase: "ready", receivedBytes: 20, preview: { kind: "text" }, mimeType: "text/markdown", text: "# Report", url: blobUrl() } });
    await h.screen.getByRole("button", { name: "View", exact: true }).click();
    await expect.element(h.screen.getByRole("dialog", { name: descriptor.file_name, exact: true })).toBeVisible();
    const header = document.querySelector<HTMLElement>(".pwa-file-reader-header")!;
    await expect.poll(() => Math.round(header.getBoundingClientRect().left)).toBe(0);
    const back = h.screen.getByRole("button", { name: "Close file reader" });
    expect(header.firstElementChild).toBe(back.element());
    // 与设置页同一位置：返回按钮距左缘 4px，标题紧随其后 4px，单行省略。
    expect(Math.round(back.element().getBoundingClientRect().left)).toBe(4);
    const title = header.querySelector("h2")!;
    expect(Math.round(title.getBoundingClientRect().left)).toBe(52);
    expect(getComputedStyle(title).whiteSpace).toBe("nowrap");
    expect(getComputedStyle(title).textOverflow).toBe("ellipsis");
    expect(Math.round(header.getBoundingClientRect().height)).toBe(48);
    await h.screen.unmount();
  } finally {
    await page.viewport(1280, 900);
    window.history.replaceState(null, "");
  }
});

test("reader mounts text only after its enter motion ends", async () => {
  const width = 390;
  await page.viewport(width, 844);
  const h = await harness({ items: [event(published())], initial: { phase: "ready", receivedBytes: 13, byteLength: 13, preview: { kind: "text" }, mimeType: "text/markdown", text: "# Report\nbody", url: blobUrl() } });
  let pendingSeen = false;
  let prematureToggle = false;
  let contentLeft: number | null = null;
  const observer = new MutationObserver(() => {
    const reader = document.querySelector<HTMLElement>(".pwa-file-reader");
    if (!reader) return;
    if (reader.querySelector(".pwa-file-reader-scroll[aria-busy]") && !reader.querySelector("h1")) pendingSeen = true;
    if (!reader.querySelector(".pwa-reader-document") && reader.querySelector(".pwa-reader-source-toggle")) prematureToggle = true;
    if (contentLeft === null && reader.querySelector("h1")) contentLeft = Math.round(reader.getBoundingClientRect().left);
  });
  observer.observe(document.body, { subtree: true, childList: true });
  try {
    await h.screen.getByRole("button", { name: "View", exact: true }).click();
    await expect.element(h.screen.getByRole("heading", { name: "Report" })).toBeVisible();
    // 滑入期间只有占位，正文在进入动画结束时才挂载，解析不推迟滑入起点。
    // 过渡计时与 CSS 时钟可能差一帧，只要求面板已基本到位（不足屏宽一成）。
    expect(pendingSeen).toBe(true);
    expect(prematureToggle).toBe(false);
    await expect.element(h.screen.getByRole("button", { name: "Source", exact: true })).toBeVisible();
    expect(contentLeft).not.toBeNull();
    expect(contentLeft!).toBeLessThan(width / 10);
    await h.screen.unmount();
  } finally {
    observer.disconnect();
    window.history.replaceState(null, "");
  }
});

test("native Back closes the file reader before popstate returns without cancelling transfer", async () => {
  const h = await harness({ items: [event(published())], initial: { phase: "ready", receivedBytes: 20, preview: { kind: "text" }, text: "safe content", url: blobUrl() } });
  await h.screen.getByRole("button", { name: "View", exact: true }).click();
  await expect.poll(() => window.history.state?.piAirFileReader).toBeTruthy();
  // 注入 UA 信号但仍使用真实 React 与 Drawer；不模拟 Safari 的原生转场。
  const popstate = new PopStateEvent("popstate", { state: null });
  Object.defineProperty(popstate, "hasUAVisualTransition", { value: true });
  window.dispatchEvent(popstate);
  expect(document.querySelector(".pwa-file-reader")).toBeNull();
  expect(document.querySelector(".mantine-Drawer-overlay")).toBeNull();
  expect(h.cancel).not.toHaveBeenCalled();
  await h.screen.unmount();
  // 合成事件没有真正弹出已压入的记录，清掉标记以免影响后续用例。
  window.history.replaceState(null, "");
});

test.each(["scope", "provider"] as const)("reused nonempty timeline destroys the old reader on %s loss without moving focus", async loss => {
  const ready: PublishedFileViewState = { phase: "ready", receivedBytes: 20, preview: { kind: "text" }, text: "old scope", url: blobUrl() };
  const h = await harness({ items: [event(published())], initial: ready });
  const removedListener = vi.spyOn(window, "removeEventListener");
  await h.screen.getByRole("button", { name: "View", exact: true }).click();
  await expect.poll(() => window.history.state?.piAirFileReader).toBeTruthy();
  // 阅读器先收起挂载、随后才进入，等对话框真正渲染后再取引用。
  await expect.poll(() => document.querySelector(".pwa-file-reader")).not.toBeNull();
  const oldDialog = document.querySelector<HTMLElement>(".pwa-file-reader")!;
  const staleCallbacks = readerCallbacks.at(-1)!;
  expect(document.querySelectorAll(".pwa-scrim")).toHaveLength(1);
  await expect.poll(() => document.body.hasAttribute("data-scroll-locked"), { timeout: 5000 }).toBe(true);
  const trigger = h.screen.getByRole("button", { name: "View", exact: true }).element();
  const focus = vi.spyOn(trigger, "focus");
  const listFocus = vi.spyOn(document.querySelector<HTMLElement>(".pwa-message-list")!, "focus");
  expect(h.reading).toHaveBeenLastCalledWith(true);
  if (loss === "scope") h.replaceScope(); else h.removeProvider();
  await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  expect(oldDialog.isConnected).toBe(false);
  expect(document.querySelector(".pwa-scrim")).toBeNull();
  await expect.poll(() => document.body.hasAttribute("data-scroll-locked"), { timeout: 5000 }).toBe(false);
  await expect.poll(() => h.unpin.mock.calls.length).toBe(1);
  expect(h.unpin).toHaveBeenCalledExactlyOnceWith("publication");
  await expect.poll(() => h.reading.mock.lastCall?.[0]).toBe(false);
  await expect.poll(() => window.history.state?.piAirFileReader, { timeout: 5000 }).toBeUndefined();
  expect(removedListener.mock.calls.some(([type]) => String(type) === "popstate")).toBe(true);
  expect(focus).not.toHaveBeenCalled();
  expect(listFocus).not.toHaveBeenCalled();
  if (loss === "scope") {
    h.update({ ...ready, text: "new scope" });
    await h.screen.getByRole("button", { name: "View", exact: true }).click();
    await expect.element(h.screen.getByText("new scope", { exact: true })).toBeVisible();
    const nextDialog = document.querySelector(".pwa-file-reader");
    flushSync(() => { staleCallbacks.close(); staleCallbacks.exit(); });
    expect(document.querySelector(".pwa-file-reader")).toBe(nextDialog);
    expect(document.querySelectorAll(".pwa-file-reader")).toHaveLength(1);
    expect(focus).not.toHaveBeenCalled();
    expect(listFocus).not.toHaveBeenCalled();
    expect(h.reading).toHaveBeenLastCalledWith(true);
    expect(h.pin).toHaveBeenCalledTimes(2);
    expect(h.unpin).toHaveBeenCalledTimes(1);
    await h.screen.getByRole("button", { name: "Close file reader" }).click();
    await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
    await expect.poll(() => h.unpin.mock.calls.length).toBe(2);
  }
  focus.mockRestore(); listFocus.mockRestore(); removedListener.mockRestore();
  await h.screen.unmount();
});

test("same scope keeps the reader and lock across item replacement, missing state and disconnection", async () => {
  const ready: PublishedFileViewState = { phase: "ready", receivedBytes: 20, preview: { kind: "text" }, text: "cached", url: blobUrl() };
  const h = await harness({ items: [event(published())], initial: ready });
  await h.screen.getByRole("button", { name: "View", exact: true }).click();
  // 阅读器先以收起态挂载、下一帧才打开，等对话框出现后再取引用。
  await expect.poll(() => document.querySelector(".pwa-file-reader")).not.toBeNull();
  const dialog = document.querySelector(".pwa-file-reader");
  await expect.poll(() => window.history.state?.piAirFileReader).toBeTruthy();
  const marker = window.history.state.piAirFileReader;
  h.setItems([event(published({ ...descriptor }))]);
  h.update(undefined, { canFetch: false, active: false });
  h.removeState();
  expect(document.querySelector(".pwa-file-reader")).toBe(dialog);
  h.update({ phase: "idle", receivedBytes: 0 }, { canFetch: false });
  h.setItems([event(published({ ...descriptor, publication_id: "other" }))]);
  expect(document.querySelector(".pwa-file-reader")).toBe(dialog);
  expect(h.reading).toHaveBeenLastCalledWith(true);
  expect(h.unpin).not.toHaveBeenCalled();
  expect(window.history.state.piAirFileReader).toBe(marker);
  await h.screen.getByRole("button", { name: "Close file reader" }).click();
  await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  await expect.poll(() => h.reading.mock.lastCall?.[0]).toBe(false);
  await h.screen.unmount();
});

function screenImageRadii(image: HTMLImageElement) {
  const style = getComputedStyle(image);
  const bounds = image.getBoundingClientRect();
  const scaleX = bounds.width / parseFloat(style.width);
  const scaleY = bounds.height / parseFloat(style.height);
  return [style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomRightRadius, style.borderBottomLeftRadius].flatMap(corner => {
    const [x, y = x] = corner.split(" ").map(parseFloat);
    return [Math.round(x * scaleX), Math.round(y * scaleY)];
  });
}

test.each([1280, 390])("image zoom preserves 12px screen-space corners through the zoom limit and reset at width %s", async width => {
  await page.viewport(width, 844);
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 240;
  const data = canvas.toDataURL("image/png").split(",")[1];
  const blob = new Blob([Uint8Array.from(atob(data), char => char.charCodeAt(0))], { type: "image/png" });
  const file = { ...image, byte_length: blob.size };
  const h = await harness({ file, items: [event(published(file))], initial: { phase: "ready", receivedBytes: blob.size, preview: { kind: "image", width: 320, height: 240 }, url: blobUrl(blob) } });
  try {
    await h.screen.getByRole("button", { name: "View image" }).click();
    await expect.element(h.screen.getByRole("button", { name: "Zoom in" })).toBeVisible();
    const picture = document.querySelector<HTMLImageElement>(".pwa-file-image-stage img")!;
    await expect.poll(() => picture.complete && picture.naturalWidth === 320).toBe(true);
    // 有尺寸的图片排除过大圆角自动收缩；不能用 1px 夹具证明实际圆角。
    expect(parseFloat(getComputedStyle(picture).height)).toBeGreaterThan(16);
    expect(screenImageRadii(picture)).toEqual(Array(8).fill(12));
    const stepsToLimit = Math.ceil(Math.log(IMAGE_MAX_ZOOM) / Math.log(1.5));
    // 缩放按钮以 image-zoom 过渡；屏幕圆角在过渡结束后核对。
    const settled = () => expect.poll(() => picture.getAnimations().length).toBe(0);
    for (let step = 0; step < stepsToLimit; step += 1) {
      await h.screen.getByRole("button", { name: "Zoom in" }).click();
      await settled();
      expect(screenImageRadii(picture)).toEqual(Array(8).fill(12));
    }
    expect(new DOMMatrix(getComputedStyle(picture).transform).a).toBe(IMAGE_MAX_ZOOM);
    await h.screen.getByRole("button", { name: "Zoom out" }).click();
    await settled();
    expect(screenImageRadii(picture)).toEqual(Array(8).fill(12));
    await h.screen.getByRole("button", { name: "Reset zoom" }).click();
    await settled();
    expect(new DOMMatrix(getComputedStyle(picture).transform).a).toBe(1);
    expect(getComputedStyle(picture).borderRadius).toBe("12px");
    expect(screenImageRadii(picture)).toEqual(Array(8).fill(12));
    await h.screen.getByRole("button", { name: "Close file reader" }).click();
    await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
    await expect.poll(() => window.history.state?.piAirFileReader === true).toBe(false);
  } finally {
    await h.screen.unmount();
  }
});

test("ready image embeds once, only the reader pins, zoom/pointer pan/pinch and reset work", async () => {
  const h = await harness({ file: image, items: [event(published(image))], initial: { phase: "ready", receivedBytes: 100, preview: imagePreview, url: blobUrl(imageBlob) } });
  visibility(true);
  expect(h.pin).not.toHaveBeenCalled();
  const embedded = document.querySelector<HTMLElement>(".pwa-published-image")!;
  const card = embedded.closest(".pwa-media-card")!;
  expect(getComputedStyle(card).borderRadius).toBe("12px");
  expect(getComputedStyle(card).overflow).toBe("hidden");
  expect(getComputedStyle(embedded.querySelector("img")!).objectFit).toBe("contain");
  await h.screen.getByRole("button", { name: "View image" }).click();
  await expect.element(h.screen.getByRole("button", { name: "Zoom in" })).toBeVisible();
  expect(h.pin).toHaveBeenCalledTimes(1);
  visibility(false);
  expect(h.unpin).not.toHaveBeenCalled();
  await h.screen.getByRole("button", { name: "Zoom in" }).click();
  const stage = document.querySelector<HTMLDivElement>(".pwa-file-image-stage")!;
  await expect.poll(() => stage.querySelector("img")!.getAnimations().length).toBe(0);
  expect(screenImageRadii(stage.querySelector("img")!)).toEqual(Array(8).fill(12));
  const pointer = (type: string, id: number, x: number, y: number) => stage.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: id, pointerType: "touch", clientX: x, clientY: y }));
  // 合成事件没有 UA 活跃指针，单独屏蔽 capture；真实指针捕获由浏览器负责。
  stage.setPointerCapture = () => {};
  flushSync(() => { pointer("pointerdown", 1, 10, 10); pointer("pointermove", 1, 30, 30); });
  await expect.poll(() => stage.querySelector("img")?.style.transform).toContain("translate(20px, 20px)");
  flushSync(() => pointer("pointerdown", 2, 40, 30));
  flushSync(() => pointer("pointermove", 2, 50, 30));
  await expect.poll(() => stage.querySelector("img")?.style.transform).toContain("scale(3)");
  expect(screenImageRadii(stage.querySelector("img")!)).toEqual(Array(8).fill(12));
  flushSync(() => { pointer("pointerup", 1, 30, 30); pointer("pointercancel", 2, 50, 30); });
  await h.screen.getByRole("button", { name: "Reset zoom" }).click();
  await expect.poll(() => stage.querySelector("img")?.style.transform).toBe("translate(0px, 0px) scale(1)");
  await h.screen.getByRole("button", { name: "Close file reader" }).click();
  await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  await expect.poll(() => h.unpin.mock.calls.length).toBe(1);
  expect(h.open).not.toHaveBeenCalled();
  await h.screen.unmount();
});

async function openImageReader() {
  const h = await harness({ file: image, items: [event(published(image))], initial: { phase: "ready", receivedBytes: 100, preview: imagePreview, url: blobUrl(imageBlob) } });
  await h.screen.getByRole("button", { name: "View image" }).click();
  await expect.element(h.screen.getByRole("button", { name: "Zoom in" })).toBeVisible();
  const stage = document.querySelector<HTMLDivElement>(".pwa-file-image-stage")!;
  // 合成事件没有 UA 活跃指针，单独屏蔽 capture；真实指针捕获由浏览器负责。
  stage.setPointerCapture = () => {};
  const picture = stage.querySelector("img")!;
  await expect.poll(() => picture.complete && picture.naturalWidth > 0).toBe(true);
  await expect.poll(() => document.querySelector(".pwa-published-image-transition")).toBeNull();
  await waitForFileDrawer();
  const box = stage.getBoundingClientRect();
  return { h, stage, picture, x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
}

test("a double tap zooms the image around the tapped point and the next double tap resets it", async () => {
  const { h, stage, picture, x, y } = await openImageReader();
  const tap = (px: number, py: number, time: number) => flushSync(() => { pointerAt(stage, "pointerdown", px, py, time); pointerAt(stage, "pointerup", px, py, time + 40); });
  const centre = () => { const box = picture.getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + box.height / 2 }; };
  const rest = centre();
  // 单击与间隔过长的两次点按都不缩放。
  tap(x, y, 0);
  tap(x, y, 1000);
  await new Promise((resolve) => requestAnimationFrame(resolve));
  expect(picture.style.transform).toBe("translate(0px, 0px) scale(1)");
  // 落点偏离图片中心 20px：放大 2 倍后该点保持不动，图片中心反向移开 20px。
  tap(rest.x + 20, rest.y, 2000);
  tap(rest.x + 20, rest.y, 2150);
  await expect.poll(() => picture.style.transform).toBe("translate(-20px, 0px) scale(2)");
  // 双击以 image-zoom 过渡到目标倍率，结束后落点保持不动。
  expect(picture.getAnimations().length).toBeGreaterThan(0);
  await expect.poll(() => picture.getAnimations().length).toBe(0);
  expect(Math.round(centre().x)).toBe(Math.round(rest.x - 20));
  await expect.element(h.screen.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("200%");
  tap(x, y, 3000);
  tap(x, y, 3150);
  await expect.poll(() => picture.style.transform).toBe("translate(0px, 0px) scale(1)");
  // 两次落点相距过远不算双击。
  tap(x - 60, y, 4000);
  tap(x + 60, y, 4150);
  await new Promise((resolve) => requestAnimationFrame(resolve));
  expect(picture.style.transform).toBe("translate(0px, 0px) scale(1)");
  await h.screen.unmount();
});

test("pinching below the original size follows with resistance and springs back on release", async () => {
  const { h, stage, picture, x, y } = await openImageReader();
  flushSync(() => {
    pointerAt(stage, "pointerdown", x - 100, y, 0, { pointerId: 1, isPrimary: true });
    pointerAt(stage, "pointerdown", x + 100, y, 0, { pointerId: 2, isPrimary: false });
  });
  // 两指距离缩到一半：越过原始大小的部分带阻尼，不按手指比例缩到 0.5。
  flushSync(() => { pointerAt(stage, "pointermove", x - 50, y, 50, { pointerId: 1, isPrimary: true }); pointerAt(stage, "pointermove", x + 50, y, 50, { pointerId: 2, isPrimary: false }); });
  // 指针移动是连续事件，提交不随 flushSync 同步完成。
  await expect.poll(() => new DOMMatrix(getComputedStyle(picture).transform).a).toBeLessThan(1);
  const scale = new DOMMatrix(getComputedStyle(picture).transform).a;
  expect(scale).toBeGreaterThan(1 - IMAGE_UNDERZOOM_LIMIT);
  expect(scale).toBeGreaterThan(0.5);
  flushSync(() => pointerAt(stage, "pointerup", x - 50, y, 100, { pointerId: 1, isPrimary: true }));
  await expect.poll(() => picture.style.transform).toBe("translate(0px, 0px) scale(1)");
  expect(picture.getAnimations().length).toBeGreaterThan(0);
  await expect.poll(() => picture.getAnimations().length).toBe(0);
  flushSync(() => pointerAt(stage, "pointerup", x + 50, y, 120, { pointerId: 2, isPrimary: false }));
  expect(document.querySelector(".pwa-file-reader")).not.toBeNull();
  await h.screen.unmount();
});

test("pinching above the zoom limit follows with resistance and springs back to the limit on release", async () => {
  const { h, stage, picture, x, y } = await openImageReader();
  flushSync(() => {
    pointerAt(stage, "pointerdown", x - 10, y, 0, { pointerId: 1, isPrimary: true });
    pointerAt(stage, "pointerdown", x + 10, y, 0, { pointerId: 2, isPrimary: false });
  });
  // 两指距离拉开到 16 倍，是上限的两倍：超出上限的部分带阻尼，不按手指比例放大。
  flushSync(() => { pointerAt(stage, "pointermove", x - 160, y, 50, { pointerId: 1, isPrimary: true }); pointerAt(stage, "pointermove", x + 160, y, 50, { pointerId: 2, isPrimary: false }); });
  await expect.poll(() => new DOMMatrix(getComputedStyle(picture).transform).a).toBeGreaterThan(IMAGE_MAX_ZOOM);
  expect(new DOMMatrix(getComputedStyle(picture).transform).a).toBeLessThan(IMAGE_MAX_ZOOM * 1.5);
  flushSync(() => pointerAt(stage, "pointerup", x - 160, y, 100, { pointerId: 1, isPrimary: true }));
  await expect.poll(() => picture.style.transform).toBe(`translate(0px, 0px) scale(${IMAGE_MAX_ZOOM})`);
  expect(picture.getAnimations().length).toBeGreaterThan(0);
  await expect.poll(() => picture.getAnimations().length).toBe(0);
  expect(new DOMMatrix(getComputedStyle(picture).transform).a).toBe(IMAGE_MAX_ZOOM);
  flushSync(() => pointerAt(stage, "pointerup", x + 160, y, 120, { pointerId: 2, isPrimary: false }));
  expect(document.querySelector(".pwa-file-reader")).not.toBeNull();
  await h.screen.unmount();
});

test("pulling the unzoomed image down follows the finger, springs back when short and closes past the dismiss distance", async () => {
  await page.viewport(390, 844);
  const { h, stage, picture, x, y } = await openImageReader();
  const drag = (dy: number) => flushSync(() => {
    pointerAt(stage, "pointerdown", x, y, 0);
    pointerAt(stage, "pointermove", x, y + 14, 50);
    pointerAt(stage, "pointermove", x, y + 14 + dy, 200);
  });
  drag(50);
  // 位移 = 手指位移 − 方向锁定那一帧的位移；图片随下拉略微缩小，缩放平移状态不变。
  await expect.poll(() => picture.style.translate).toBe("0px 50px");
  expect(Number(picture.style.scale)).toBeLessThan(1);
  expect(Number(picture.style.scale)).toBeGreaterThan(0.9);
  expect(picture.style.transform).toBe("translate(0px, 0px) scale(1)");
  expect(stage.hasAttribute("data-image-pull")).toBe(true);
  // 停稳后松手，停点不足关闭距离：回到原位，阅读器仍打开。
  flushSync(() => pointerAt(stage, "pointerup", x, y + 64, 600));
  await expect.poll(() => picture.style.translate).toBe("");
  expect(stage.hasAttribute("data-image-pull")).toBe(false);
  await expect.poll(() => picture.getAnimations().length).toBe(0);
  expect(document.querySelector(".pwa-file-reader")).not.toBeNull();

  drag(IMAGE_PULL_DISMISS_PX + 20);
  flushSync(() => pointerAt(stage, "pointerup", x, y + 14 + IMAGE_PULL_DISMISS_PX + 20, 600));
  await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  await h.screen.unmount();
});

test("a zoomed image pans under one finger instead of pulling down, and an upward drag at fit does nothing", async () => {
  await page.viewport(390, 844);
  const { h, stage, picture, x, y } = await openImageReader();
  flushSync(() => {
    pointerAt(stage, "pointerdown", x, y, 0);
    pointerAt(stage, "pointermove", x, y - 14, 50);
    pointerAt(stage, "pointermove", x, y - 160, 200);
    pointerAt(stage, "pointerup", x, y - 160, 230);
  });
  await new Promise((resolve) => requestAnimationFrame(resolve));
  expect(picture.style.translate).toBe("");
  expect(document.querySelector(".pwa-file-reader")).not.toBeNull();
  await h.screen.getByRole("button", { name: "Zoom in" }).click();
  await expect.poll(() => picture.getAnimations().length).toBe(0);
  flushSync(() => {
    pointerAt(stage, "pointerdown", x, y, 1000);
    pointerAt(stage, "pointermove", x, y + 14, 1050);
    pointerAt(stage, "pointermove", x, y + 200, 1200);
  });
  await expect.poll(() => picture.style.transform).toBe("translate(0px, 200px) scale(1.5)");
  expect(picture.style.translate).toBe("");
  flushSync(() => pointerAt(stage, "pointerup", x, y + 200, 1230));
  expect(document.querySelector(".pwa-file-reader")).not.toBeNull();
  await h.screen.unmount();
});

test("decode error never loops and retry is explicitly manual inside the reader", async () => {
  const h = await harness({ file: image, items: [event(published(image))], initial: { phase: "ready", receivedBytes: 100, preview: imagePreview, url: blobUrl(new Blob(["not an image"])) } });
  visibility(true);
  const message = "Couldn't display the image. Retry manually.";
  await expect.element(h.screen.getByText(message)).toHaveClass("pwa-published-error");
  expect(document.querySelector(".pwa-published-image img")).toBeNull();
  visibility(false); visibility(true); h.update();
  expect(h.open).not.toHaveBeenCalled();
  await h.screen.getByRole("button", { name: "View image", exact: true }).click();
  const reader = h.screen.getByRole("dialog");
  await expect.element(reader.getByRole("alert")).toHaveTextContent(message);
  expect(h.open).not.toHaveBeenCalled();
  await waitForFileDrawer();
  h.open.mockImplementationOnce(async () => h.publish({ phase: "ready", receivedBytes: 100, preview: imagePreview, url: blobUrl(imageBlob) }));
  const retry = reader.getByRole("button", { name: "Retry", exact: true }).element() as HTMLButtonElement;
  retry.focus();
  await userEvent.keyboard("{Enter}");
  expect(h.open).toHaveBeenCalledExactlyOnceWith(image, "view");
  await expect.element(reader.getByRole("img", { name: image.file_name })).toBeVisible();
  await h.screen.unmount();
});

test("publishing during a run is visible immediately, singleton reader survives removed origin with list focus fallback", async () => {
  await page.viewport(390, 844);
  const second = { ...descriptor, publication_id: "second", file_name: "second.md" };
  const h = await harness({ items: [event(published()), event(published(second))], initial: { phase: "ready", receivedBytes: 20, preview: { kind: "text" }, text: "safe", url: blobUrl() } });
  expect(document.querySelectorAll(".pwa-published-file")).toHaveLength(2);
  expect(document.querySelectorAll(".pwa-turn-meta")).toHaveLength(0);
  const buttons = document.querySelectorAll<HTMLButtonElement>("button.pwa-published-row");
  buttons[0].click();
  await expect.element(h.screen.getByRole("button", { name: "Close file reader" })).toBeVisible();
  // 绕过遮罩模拟另一个入口的点击，不允许创建第二个阅读器。
  buttons[1].click();
  expect(document.querySelectorAll(".pwa-file-reader")).toHaveLength(1);
  expect(h.pin).toHaveBeenCalledTimes(1);
  h.setItems([event(published(second))]);
  await h.screen.getByRole("button", { name: "Close file reader" }).click();
  await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  expect(document.activeElement).toBe(document.querySelector(".pwa-message-list"));
  expect(document.activeElement?.tagName).not.toBe("TEXTAREA");
  await expect.poll(() => h.unpin.mock.calls.length).toBe(1);
  await h.screen.unmount();
});

async function imageReaderHarness() {
  const url = blobUrl(imageBlob);
  const h = await harness({ file: image, items: [event(published(image))], initial: { phase: "ready", receivedBytes: 100, preview: imagePreview, url } });
  const source = h.screen.getByRole("button", { name: "View image", exact: true }).element() as HTMLButtonElement;
  await expect.poll(() => { const image = source.querySelector("img"); return image?.complete && image.naturalWidth > 0; }).toBe(true);
  return { ...h, source };
}
const imageClone = () => document.querySelector<HTMLImageElement>(".pwa-published-image-transition");

test("the lightbox alone owns Back and outside taps over a narrow desktop preview", async () => {
  await page.viewport(960, 844);
  const h = await imageReaderHarness();
  await userEvent.click(h.source);
  await waitForFileDrawer();
  const preview = document.querySelector<HTMLElement>(".pwa-file-reader")!;
  const fullscreen = h.screen.getByRole("button", { name: "View image in fullscreen" });
  await h.screen.getByRole("button", { name: "Zoom in" }).click();
  for (const action of ["back", "outside"] as const) {
    await fullscreen.click();
    await expect.poll(() => history.state?.piAirLightbox).toBe(true);
    const overlay = document.querySelector<HTMLElement>(".pwa-file-reader[data-image-reader]")!;
    await expect.poll(() => overlay.hasAttribute("data-pwa-moving")).toBe(false);
    expect(preview.inert).toBe(true);
    await expect.poll(() => [...document.querySelectorAll(".pwa-scrim")].filter(mask => getComputedStyle(mask).opacity !== "0").map(mask => mask.hasAttribute("data-image-reader"))).toEqual([true]);
    if (action === "back") history.back();
    else await userEvent.click(overlay.querySelector<HTMLElement>(".pwa-file-image-stage")!, { position: { x: 4, y: 4 } });
    await expect.poll(() => overlay.isConnected).toBe(false);
    await expect.poll(() => history.state?.piAirLightbox).toBeUndefined();
    expect(history.state?.piAirFileReader).toBe(true);
    expect(preview.inert).toBe(false);
    expect(preview.textContent).toContain("150%");
    await expect.element(fullscreen).toHaveFocus();
  }
  await fullscreen.click();
  await expect.poll(() => history.state?.piAirLightbox).toBe(true);
  const lightbox = document.querySelector<HTMLElement>(".pwa-file-reader[data-image-reader]")!;
  await expect.poll(() => lightbox.hasAttribute("data-pwa-moving")).toBe(false);
  lightbox.querySelector<HTMLElement>(".pwa-tool-reader-close")!.focus();
  expect(lightbox.contains(document.activeElement)).toBe(true);
  await page.viewport(390, 844);
  await expect.poll(() => history.state?.piAirLightbox).toBeUndefined();
  expect(document.querySelectorAll(".pwa-file-reader")).toHaveLength(1);
  expect(preview.hasAttribute("data-image-reader")).toBe(true);
  await expect.poll(() => preview.contains(document.activeElement)).toBe(true);
  history.back();
  await expect.poll(() => preview.isConnected).toBe(false);
  await h.screen.unmount();
});

test("image source handoff owns one geometric layer and keeps pins until Drawer exit", async () => {
  await page.viewport(390, 844);
  document.documentElement.style.setProperty("--pwa-duration-image-in", "1500ms");
  document.documentElement.style.setProperty("--pwa-duration-image-out", "1500ms");
  const h = await imageReaderHarness();
  h.source.click();
  await expect.poll(imageClone).not.toBeNull();
  const clone = imageClone()!;
  expect(document.querySelectorAll(".pwa-published-image-transition")).toHaveLength(1);
  expect(getComputedStyle(clone).borderRadius).toBe("12px");
  expect(getComputedStyle(h.source.closest(".pwa-media-card")!).borderRadius).toBe("12px");
  expect(getComputedStyle(document.querySelector(".pwa-file-image-stage img")!).borderRadius).toBe("12px");
  const frames = (clone.getAnimations()[0].effect as KeyframeEffect).getKeyframes();
  expect(frames[0].width).not.toBe(frames[1].width);
  expect(getComputedStyle(document.querySelector(".pwa-file-reader")!).transform).toBe("none");
  expect(h.source.querySelector("img")!.style.visibility).toBe("hidden");
  expect(document.querySelector<HTMLImageElement>(".pwa-file-image-stage img")!.style.visibility).toBe("hidden");
  clone.getAnimations()[0].finish();
  await expect.poll(imageClone).toBeNull();
  expect(h.source.querySelector("img")!.style.visibility).toBe("");
  (h.screen.getByRole("button", { name: "Close file reader" }).element() as HTMLButtonElement).click();
  await expect.poll(imageClone).not.toBeNull();
  expect(h.unpin).not.toHaveBeenCalled();
  imageClone()!.getAnimations()[0].finish();
  await expect.poll(imageClone).toBeNull();
  expect(h.unpin).not.toHaveBeenCalled();
  await expect.poll(() => document.querySelector(".pwa-file-reader"), { timeout: 4000 }).toBeNull();
  expect(h.unpin).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(h.source);
  expect(h.source.querySelector("img")!.style.visibility).toBe("");
  await h.screen.unmount();
});

test("image source handoff reverses from its current geometry and cancels on runtime reduced motion", async () => {
  await page.viewport(390, 844);
  document.documentElement.style.setProperty("--pwa-duration-image-in", "1500ms");
  document.documentElement.style.setProperty("--pwa-duration-image-out", "1500ms");
  const h = await imageReaderHarness();
  try {
    h.source.click();
    await expect.poll(imageClone).not.toBeNull();
    const first = imageClone()!;
    first.getAnimations()[0].pause();
    first.getAnimations()[0].currentTime = 400;
    const before = first.getBoundingClientRect();
    flushSync(() => (h.screen.getByRole("button", { name: "Close file reader" }).element() as HTMLButtonElement).click());
    await expect.poll(() => imageClone() !== null && imageClone() !== first).toBe(true);
    const second = imageClone()!;
    second.getAnimations()[0].pause();
    second.getAnimations()[0].currentTime = 0;
    const after = second.getBoundingClientRect();
    expect(Math.round(after.left)).toBe(Math.round(before.left));
    expect(Math.round(after.top)).toBe(Math.round(before.top));
    expect(Math.round(after.width)).toBe(Math.round(before.width));
    expect(document.querySelectorAll(".pwa-published-image-transition")).toHaveLength(1);
    await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await expect.poll(imageClone).toBeNull();
    expect(h.source.querySelector("img")!.style.visibility).toBe("");
    await expect.poll(() => document.querySelector(".pwa-file-reader"), { timeout: 4000 }).toBeNull();
    expect(h.unpin).toHaveBeenCalledTimes(1);
  } finally {
    await h.screen.unmount();
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});

test.each(["scope", "resize", "hidden", "clipped"])("an active image handoff cleans its drawing layer after %s", async action => {
  await page.viewport(390, 844);
  document.documentElement.style.setProperty("--pwa-duration-image-in", "1500ms");
  const h = await imageReaderHarness();
  let hidden: ReturnType<typeof vi.spyOn> | undefined;
  try {
    h.source.click();
    await expect.poll(imageClone).not.toBeNull();
    if (action === "scope") h.replaceScope();
    if (action === "resize") await page.viewport(420, 844);
    if (action === "hidden") {
      hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
    }
    if (action === "clipped") Object.assign(h.source.parentElement!.style, { maxHeight: "96px", overflow: "hidden" });
    await expect.poll(imageClone).toBeNull();
    expect(h.source.querySelector("img")!.style.visibility).toBe("");
    const target = document.querySelector<HTMLImageElement>(".pwa-file-image-stage img");
    if (target) expect(target.style.visibility).toBe("");
    if (action === "scope") {
      expect(document.querySelector(".pwa-file-reader")).toBeNull();
      expect(h.unpin).toHaveBeenCalledTimes(1);
    }
  } finally {
    hidden?.mockRestore();
    document.dispatchEvent(new Event("visibilitychange"));
    await h.screen.unmount();
  }
});

test.each(["removed", "clipped", "animation failure"])("image source handoff falls back when the source is %s", async reason => {
  await page.viewport(390, 844);
  const h = await imageReaderHarness();
  const animate = reason === "animation failure" ? vi.spyOn(HTMLImageElement.prototype, "animate").mockImplementation(() => { throw new Error("unavailable"); }) : null;
  try {
    if (reason === "clipped") Object.assign(h.source.parentElement!.style, { maxHeight: "96px", overflow: "hidden" });
    h.source.click();
    await expect.element(h.screen.getByRole("dialog", { name: image.file_name, exact: true })).toBeVisible();
    if (reason === "removed") {
      imageClone()?.getAnimations()[0].finish();
      await expect.poll(imageClone).toBeNull();
      h.setItems([event(published({ ...descriptor, publication_id: "retained" }))]);
    }
    await expect.poll(() => document.activeElement?.tagName).toBe("H2");
    expect(imageClone()).toBeNull();
    expect(getComputedStyle(document.querySelector(".pwa-file-reader")!).transform).toBe("none");
    (h.screen.getByRole("button", { name: "Close file reader" }).element() as HTMLButtonElement).click();
    await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
    expect(imageClone()).toBeNull();
    expect(h.source.querySelector("img")!.style.visibility).toBe("");
    if (reason === "removed") expect(document.activeElement).toBe(document.querySelector(".pwa-message-list"));
  } finally {
    animate?.mockRestore();
    await h.screen.unmount();
  }
});

test.each([1280, 320])("delivery cards cap width, keep the extension and fit both actions at %s", async width => {
  await page.viewport(width, 844);
  const longName = { ...descriptor, publication_id: "text", file_name: `${"a-very-long-published-document-name-".repeat(4)}.md`, byte_length: 18 * 1024 * 1024 };
  const h = await harness({ items: [event(published(image)), event(published(longName)), event(published({ ...archive, publication_id: "zip" }))] });
  const [imageCard, textCard, downloadCard] = [...document.querySelectorAll<HTMLElement>(".pwa-published-file")];
  const rect = (element: Element) => element.getBoundingClientRect();
  expect(rect(imageCard).width).toBe(Math.min(420, rect(textCard).width));
  expect(rect(textCard).width).toBe(rect(downloadCard).width);
  expect(rect(textCard).width).toBeLessThanOrEqual(560);
  if (width === 1280) expect(rect(textCard).width).toBe(560);
  const preview = imageCard.querySelector(".pwa-published-image")!;
  expect(rect(preview).width).toBe(rect(imageCard).width);
  expect(rect(textCard).top - rect(imageCard).bottom).toBe(8);
  expect(rect(downloadCard).top - rect(textCard).bottom).toBe(8);
  expect(getComputedStyle(textCard).borderRadius).toBe("12px");
  expect(downloadCard.querySelector("button.pwa-published-row")).toBeNull();
  const name = textCard.querySelector<HTMLElement>(".pwa-published-name")!;
  const stem = name.firstElementChild as HTMLElement;
  expect(name.title).toBe(longName.file_name);
  expect(name.textContent).toBe(longName.file_name);
  expect(stem.scrollWidth).toBeGreaterThan(stem.clientWidth);
  expect(getComputedStyle(stem).textOverflow).toBe("ellipsis");
  expect(name.lastElementChild).toHaveTextContent(".md");
  expect(rect(name.lastElementChild!).right).toBeLessThanOrEqual(rect(name).right);
  expect(textCard.querySelector(".pwa-published-meta")).toHaveTextContent("18 MiB");
  const actions = [...textCard.querySelectorAll(".pwa-published-icon-action")];
  expect(actions).toHaveLength(2);
  expect(rect(actions[0]).top).toBe(rect(actions[1]).top);
  expect(actions.every(action => rect(action).width >= 44 && rect(action).height >= 44)).toBe(true);
  expect(rect(actions[1]).right).toBeLessThan(rect(textCard).right);
  await h.screen.unmount();
});
