import { StrictMode, useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { PublishedFileDescriptor } from "@pi-air/protocol/session";
import { renderPwa } from "@/test/browser/render";
import { enableTouch, resetTouch, touchDrag, touchOrigin } from "@/test/browser/swipe";
import clip from "@/test/fixtures/320x180.mp4?url";
import { MediaContext } from "./media-delivery";
import { PublishedFileReader } from "./published-file-reader";
import { PublishedFilesProvider, type PublishedFilesView, type PublishedFileViewState } from "./published-files-context";
import { ReaderSession } from "./reader-session";

const a = { publication_id: "a", file_name: "first.png", mime_type: "image/png", byte_length: 20, tool_call_id: "publish" };
const b = { ...a, publication_id: "b", file_name: "movie.mp4", mime_type: "video/mp4" };
const c = { ...a, publication_id: "c", file_name: "last.png" };
const imageUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1kAAAAASUVORK5CYII=";
const imageReady = { phase: "ready", receivedBytes: 20, mimeType: "image/png", preview: { kind: "image", width: 1, height: 1 }, url: imageUrl } as const;
const videoReady = { phase: "ready", receivedBytes: 20, mimeType: "video/mp4", preview: { kind: "video" }, url: clip } as const;

afterEach(async () => {
  await page.viewport(1280, 900);
  vi.restoreAllMocks();
});

async function harness({ videoCached = true, accessStart = "online" }: { videoCached?: boolean; accessStart?: "online" | "retained" } = {}) {
  const scopeToken = {};
  const state = new Map<string, PublishedFileViewState>([[a.publication_id, imageReady]]);
  if (videoCached) state.set(b.publication_id, videoReady);
  const calls: string[] = [];
  const change = vi.fn();
  let access: "online" | "retained" = accessStart;
  let group: readonly PublishedFileDescriptor[] = [a, b, c];
  let active: string | undefined;
  let refresh!: () => void;
  let finishDownload!: (success: boolean) => void;
  const files: PublishedFilesView = {
    scopeToken, canFetch: true, get active() { return !!active; }, get activeKey() { return active; },
    get activeIntent() { return active ? "download" : undefined; }, getState: id => state.get(id),
    async download(file, consumer) {
      if (!('publication_id' in file)) throw new Error('unexpected source');
      calls.push(`download:${file.publication_id}:${consumer}`);
      await files.open(file, 'download');
    },
    async open(file, intent) {
      if (!("publication_id" in file)) return;
      const id = file.publication_id;
      calls.push(`open:${id}:${intent}`);
      if (intent === "download") {
        active = id;
        state.set(id, { phase: "reading", intent, receivedBytes: 5, byteLength: file.byte_length });
        refresh();
        const success = await new Promise<boolean>(resolve => { finishDownload = resolve; });
        active = undefined;
        state.set(id, success ? { ...videoReady, intent, stage: 'handed_off' } : { phase: "error", intent, error: "timeout", receivedBytes: 5 });
        refresh();
      } else {
        state.set(id, { phase: "opening", receivedBytes: 0 });
        refresh();
      }
    },
    pin(id) { calls.push(`pin:${id}`); }, unpin(id) { calls.push(`unpin:${id}`); },
    cancel(id, consumer) { calls.push(`cancel:${id}:${consumer}`); },
  };
  function Harness() {
    const [, update] = useState(0);
    const [opened, setOpened] = useState(true);
    refresh = () => update(previous => previous + 1);
    return <MediaContext.Provider value={{ access, navigation: 0 }}><PublishedFilesProvider value={files}>
      <button>Outside reader</button>
      <ReaderSession opened={opened} historyKey="piAirFileReader">
        <PublishedFileReader file={a} media={group} opened={opened} closing={!opened}
          onClose={() => setOpened(false)} onExitTransitionEnd={() => {}} onMediaChange={change} />
      </ReaderSession>
    </PublishedFilesProvider></MediaContext.Provider>;
  }
  const screen = await renderPwa(<StrictMode><Harness /></StrictMode>);
  return { screen, calls, change, finishDownload: (success = true) => finishDownload(success),
    reorder: (items: readonly PublishedFileDescriptor[]) => flushSync(() => { group = items; refresh(); }),
    reconnect: () => flushSync(() => { access = "online"; refresh(); }) };
}

const reader = () => document.querySelector<HTMLElement>(".pwa-file-reader")!;

test("page by frozen identity in a single shell, and explicitly activate even a cached video", async () => {
  await page.viewport(1280, 900);
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const h = await harness();
  await expect.element(h.screen.getByRole("heading", { name: a.file_name })).toBeVisible();
  const shell = reader();
  const initialHistoryLength = history.length;
  expect(h.calls).not.toContain("cancel:a:reader");
  h.reorder([c, b, a]);
  h.reorder([]);
  h.calls.length = 0;
  shell.querySelector("h2")!.focus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(h.screen.getByRole("heading", { name: b.file_name })).toBeVisible();
  expect(reader()).toBe(shell);
  expect(history.length).toBe(initialHistoryLength);
  expect(h.change).toHaveBeenLastCalledWith(b);
  expect(h.calls).toEqual(["unpin:a", "cancel:a:reader"]);
  expect(shell.querySelector("video")).toBeNull();
  expect(play).not.toHaveBeenCalled();
  await h.screen.getByRole("button", { name: `Play video ${b.file_name}` }).click();
  await expect.poll(() => shell.querySelector("video")).not.toBeNull();
  const video = shell.querySelector("video")!;
  expect(play).toHaveBeenCalledOnce();
  expect(h.calls).not.toContain("open:b:view");
  video.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  expect(h.change).toHaveBeenCalledTimes(1);
  h.calls.length = 0;
  await h.screen.getByRole("button", { name: "Next item" }).click();
  await expect.element(h.screen.getByRole("heading", { name: c.file_name })).toBeVisible();
  expect(video.hasAttribute("src")).toBe(false);
  expect(h.calls).toEqual(["unpin:b", "cancel:b:reader", "pin:c", "open:c:view"]);
  await h.screen.getByRole("button", { name: "Close file reader" }).click();
  expect(h.calls.slice(-2)).toEqual(["unpin:c", "cancel:c:reader"]);
});

test("download from a video cover stays owned by the card when a different page needs the channel", async () => {
  await page.viewport(1280, 900);
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const save = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const h = await harness({ videoCached: false });
  await h.screen.getByRole("button", { name: "Next item" }).click();
  await h.screen.getByRole("button", { name: "Save file" }).click();
  await expect.element(h.screen.getByRole("status").filter({ hasText: "25%" })).toBeVisible();
  await h.screen.getByRole("button", { name: "Next item" }).click();
  await expect.element(h.screen.getByText("Another file is downloading. Try again when it finishes.")).toBeVisible();
  expect(h.calls.filter(call => call.startsWith("open"))).toEqual(["open:b:download"]);
  expect(h.calls).toContain("cancel:b:reader");
  expect(h.calls).not.toContain("cancel:b:card");
  h.finishDownload();
  await expect.element(h.screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  expect(h.calls.filter(call => call.startsWith('download:'))).toEqual(['download:b:card']);
  expect(save).not.toHaveBeenCalled();
  expect(h.calls).not.toContain("open:c:view");
  await h.screen.getByRole("button", { name: "Retry" }).click();
  expect(h.calls).toContain("open:c:view");
  expect(play).not.toHaveBeenCalled();
});

test("retry after a failed video cover download saves the original, never requests playback", async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const save = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const h = await harness({ videoCached: false });
  await h.screen.getByRole("button", { name: "Next item" }).click();
  await h.screen.getByRole("button", { name: "Save file" }).click();
  h.finishDownload(false);
  await expect.element(h.screen.getByRole("alert")).toBeVisible();
  await h.screen.getByRole("button", { name: "Retry", exact: true }).last().click();
  expect(h.calls.filter(call => call.startsWith("open"))).toEqual(["open:b:download", "open:b:download"]);
  h.finishDownload();
  await expect.element(h.screen.getByRole("button", { name: `Play video ${b.file_name}` })).toBeVisible();
  expect(h.calls.filter(call => call.startsWith('download:'))).toEqual(['download:b:card', 'download:b:card']);
  expect(save).not.toHaveBeenCalled();
  expect(play).not.toHaveBeenCalled();
});

test("the secondary lightbox stays open while paging to a cover or an unready item", async () => {
  await page.viewport(1280, 900);
  const h = await harness();
  await h.screen.getByRole("button", { name: "View image in fullscreen" }).click();
  const top = h.screen.getByRole("button", { name: "Exit fullscreen" });
  await expect.element(top).toBeVisible();
  const panel = top.element().closest(".pwa-file-reader")!;
  (panel.querySelector("h2") as HTMLElement).focus();
  const initialLength = history.length;
  await userEvent.keyboard("{ArrowRight}");
  await expect.poll(() => panel.querySelector("h2")?.textContent).toBe(b.file_name);
  expect(panel.querySelector("video")).toBeNull();
  await userEvent.keyboard("{ArrowRight}");
  await expect.poll(() => panel.querySelector("h2")?.textContent).toBe(c.file_name);
  expect(history.length).toBe(initialLength);
  expect(h.calls).toContain("open:c:view");
  await userEvent.keyboard("{Escape}");
  await expect.element(top).not.toBeInTheDocument();
  await expect.element(h.screen.getByRole("heading", { name: c.file_name })).toBeVisible();
});

test("mobile swipes page at fit and on the cover without chasing missing originals while retained", async () => {
  await page.viewport(390, 844);
  const h = await harness({ accessStart: "retained" });
  await enableTouch();
  try {
    await expect.poll(() => reader().querySelector("[data-image-ready]")).not.toBeNull();
    const stage = reader().querySelector(".pwa-file-image-stage")!;
    await h.screen.getByRole("button", { name: "Zoom in" }).click();
    await touchDrag(touchOrigin(stage), -100, 0);
    expect(h.change).not.toHaveBeenCalled();
    await h.screen.getByRole("button", { name: "Reset zoom" }).click();
    await expect.poll(() => stage.querySelector("img")?.getAnimations().some(animation => animation.playState === "running")).toBe(false);
    await touchDrag(touchOrigin(stage), -110, 0);
    await expect.element(h.screen.getByRole("heading", { name: b.file_name })).toBeVisible();
    const cover = h.screen.getByRole("button", { name: `Play video ${b.file_name}` }).element();
    await touchDrag(touchOrigin(cover), -110, 0);
    await expect.element(h.screen.getByRole("heading", { name: c.file_name })).toBeVisible();
    await expect.element(h.screen.getByText("Connect and open the original session to fetch")).toBeVisible();
    expect(h.calls.some(call => call.startsWith("open"))).toBe(false);
    expect(reader().querySelector("video")).toBeNull();
    await h.reconnect();
    expect(h.calls.some(call => call.startsWith("open"))).toBe(false);
    await h.screen.getByRole("button", { name: "Retry" }).click();
    expect(h.calls).toContain("open:c:view");
  } finally { await resetTouch(); }
});
