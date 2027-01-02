import { useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, test, vi } from "vitest";
import { FILE_AUTO_IMAGE_BYTES, type ClientFrame, type FilePreview, type PublishedFileDescriptor } from "@pi-air/protocol/session";
import { FileTransferController } from "@/lib/pwa/file-transfer";
import { renderPwa } from "@/test/browser/render";
import { PublishedFile } from "./published-file";
import { publishedFilesView } from "./published-files-bridge";
import { PublishedFilesProvider } from "./published-files-context";

const png = atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1kAAAAASUVORK5CYII=");
const note = (id: string, fileName = `${id}.md`): PublishedFileDescriptor => ({
  publication_id: id, file_name: fileName, mime_type: "text/markdown", byte_length: 5, tool_call_id: "tool",
});
const photo = (id: string, byte_length = png.length): PublishedFileDescriptor => ({ ...note(id, `${id}.png`), mime_type: "image/png", byte_length });
const pngPreview = { kind: "image", width: 1, height: 1 } as const;

function stubVisibility() {
  const observers = new Map<IntersectionObserver, () => void>();
  let visibleIds: string[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private callback: IntersectionObserverCallback) {}
    observe(element: HTMLElement) {
      const observer = this as unknown as IntersectionObserver;
      observers.set(observer, () => {
        const visible = visibleIds.includes(element.closest<HTMLElement>("[data-publication-id]")?.dataset.publicationId ?? "");
        const bounds = element.getBoundingClientRect();
        this.callback([{ isIntersecting: visible, target: element, boundingClientRect: bounds, intersectionRatio: visible ? 1 : 0,
          intersectionRect: visible ? bounds : new DOMRect(), rootBounds: null, time: performance.now() }], observer);
      });
    }
    disconnect() { observers.delete(this as unknown as IntersectionObserver); }
  });
  return (...ids: string[]) => flushSync(() => {
    visibleIds = ids;
    for (const notify of observers.values()) notify();
  });
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function harness(files: PublishedFileDescriptor[], cacheBytes?: number) {
  const visible = stubVisibility();
  const controller = new FileTransferController({ cacheBytes });
  let showSource!: (show: boolean) => void;
  let sourceVisible = true;
  const canShowSource = () => sourceVisible;
  const frames: ClientFrame[] = [];
  const scope = { deviceId: "device", endpointId: "endpoint", sessionId: "session", channelId: "channel", selfSenderRef: "owner" };
  let data = new Uint8Array();
  let release = Promise.withResolvers<void>();
  controller.connect(scope, frame => { frames.push(frame); }, undefined, async (_id, offset, length) => {
    if (offset) await release.promise;
    return data.slice(offset, offset + length);
  });
  const opens = () => frames.filter(frame => frame.type === "file_open");
  const cardState = (file: PublishedFileDescriptor) => controller.snapshot().files.get(file.publication_id);
  const pin = vi.spyOn(controller, "pin");
  const unpin = vi.spyOn(controller, "unpin");
  const view = () => publishedFilesView(controller, controller.snapshot(), true, undefined, undefined, canShowSource);
  function Cards() {
    const state = useSyncExternalStore(controller.subscribe, controller.snapshot);
    const [, setVisible] = useState(true);
    showSource = show => flushSync(() => { sourceVisible = show; setVisible(show); });
    const facade = publishedFilesView(controller, state, true, undefined, undefined, canShowSource);
    if (!sourceVisible) return <h2>Other conversation</h2>;
    return <PublishedFilesProvider value={facade}>{files.map(file => <div key={file.publication_id} data-testid={file.publication_id}>
      <PublishedFile file={file} live onRead={source => { void facade.open(source, "view"); }} />
    </div>)}</PublishedFilesProvider>;
  }
  const screen = await renderPwa(<Cards />);
  const card = (file: PublishedFileDescriptor) => screen.getByTestId(file.publication_id);
  const openFromHost = async (file: PublishedFileDescriptor, preview: FilePreview, fileName = file.file_name, mimeType = file.mime_type) => {
    await expect.poll(() => opens().at(-1)?.publication_id).toBe(file.publication_id);
    const request = opens().at(-1)!;
    expect(controller.receive({
      protocol_version: 3, type: "file_opened", in_reply_to: request.id, target_channel_id: scope.channelId,
      session_id: scope.sessionId, publication_id: file.publication_id, transfer_id: request.id,
      file_version: "f".repeat(64), resume_anchor: crypto.randomUUID(),
      file_name: fileName, mime_type: mimeType, byte_length: file.byte_length, preview,
    })).toBe(true);
    await expect.poll(() => frames.some(frame => frame.type === "file_digest" && frame.transfer_id === request.id)).toBe(true);
  };
  const chunkFromHost = async (original: string, final: boolean) => {
    const request = frames.filter(frame => frame.type === "file_digest").at(-1)!;
    data = Uint8Array.from(original, char => char.charCodeAt(0));
    release = Promise.withResolvers<void>();
    if (final) release.resolve();
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map(byte => byte.toString(16).padStart(2, "0")).join("");
    expect(controller.receive({
      protocol_version: 3, type: "file_digest_result", in_reply_to: request.id, target_channel_id: scope.channelId,
      session_id: scope.sessionId, transfer_id: request.transfer_id, file_version: "f".repeat(64), byte_length: data.length, sha256: hash,
    })).toBe(true);
  };
  const cleanup = async () => { await screen.unmount(); controller.dispose(); };
  return { screen, visible, opens, view, card, pin, unpin, cardState, openFromHost, chunkFromHost, showSource, resume: () => release.resolve(), cleanup };
}

test("visible small images auto-fetch one at a time; known large images stay manual and even visible thumbnails are evictable", async () => {
  const first = photo("first");
  const next = photo("next");
  const large = photo("large", FILE_AUTO_IMAGE_BYTES + 1);
  const doc = note("doc");
  const h = await harness([first, next, large, doc]);
  try {
    h.visible("first", "next", "large", "doc");
    await h.openFromHost(first, pngPreview);
    expect(h.opens().map(request => request.publication_id)).toEqual(["first"]);
    expect(h.view().activeIntent).toBe("auto");
    await h.chunkFromHost(png, true);
    await h.openFromHost(next, pngPreview);
    await h.chunkFromHost(png, true);
    await expect.element(h.card(first).getByRole("img", { name: first.file_name })).toBeVisible();
    await expect.element(h.card(next).getByRole("img", { name: next.file_name })).toBeVisible();
    await expect.element(h.card(large).getByText("Large image — click to fetch")).toBeVisible();
    expect(h.card(large).element().querySelector(".pwa-published-image")).toBeNull();
    expect(h.opens().map(request => request.publication_id)).toEqual(["first", "next"]);
    expect(h.pin).not.toHaveBeenCalled();
    h.visible("next", "large", "doc");
    expect(h.unpin).not.toHaveBeenCalled();
  } finally { await h.cleanup(); }
});

test("another explicit transfer blocks unready downloads but not ready links; same-file download outlives reader close and serves complete bytes", async () => {
  const original = "hello".repeat(128 * 1024);
  const first = { ...note("first"), byte_length: original.length };
  const blocked = note("blocked");
  const ready = note("ready");
  const h = await harness([first, blocked, ready]);
  const save = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  try {
    void h.view().open(ready, "view");
    await h.openFromHost(ready, { kind: "text" });
    await h.chunkFromHost("hello", true);
    const readyLink = h.card(ready).getByRole("link", { name: "Download", exact: true });
    await expect.element(readyLink).toHaveAttribute("download", ready.file_name);
    expect(h.pin).not.toHaveBeenCalled();

    await h.card(first).getByRole("button", { name: `Preview ${first.file_name}`, exact: true }).click();
    await expect.element(h.card(blocked).getByRole("button", { name: "Download", exact: true })).toBeDisabled();
    await expect.element(readyLink).not.toHaveAttribute("aria-disabled");
    expect(h.view().activeKey).toBe("first");
    await h.card(first).getByRole("button", { name: "Download", exact: true }).click();
    h.view().cancel(first.publication_id, "reader");
    expect(h.view().activeIntent).toBe("download");
    await h.openFromHost(first, { kind: "none" }, "actual.zip", "application/zip");
    await h.chunkFromHost(original, false);
    await expect.element(h.card(first).getByRole("status")).toHaveTextContent("40%");
    const track = h.card(first).element().querySelector<HTMLElement>(".pwa-published-progress-track")!;
    const bar = track.firstElementChild as HTMLElement;
    const themed = (token: string) => {
      const probe = document.createElement("span");
      probe.style.backgroundColor = `var(${token})`;
      track.append(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    };
    expect(getComputedStyle(track).backgroundColor).toBe(themed("--pwa-neutral-active"));
    expect(getComputedStyle(bar).backgroundColor).toBe(themed("--pwa-accent"));
    expect(bar.style.width).toBe("40%");
    await expect.element(h.card(first).getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
    expect(h.card(first).getByRole("button", { name: "View", exact: true }).query()).toBeNull();
    expect(save).not.toHaveBeenCalled();
    h.resume();
    await expect.poll(() => save.mock.calls.length).toBe(1);
    const anchor = save.mock.contexts[0] as HTMLAnchorElement;
    expect(anchor.download).toBe("actual.zip");
    expect(await (await fetch(anchor.href)).text()).toBe(original);
    h.showSource(false);
    h.showSource(true);
    await expect.element(h.card(first).getByRole("link", { name: "Save file", exact: true })).toHaveAttribute("href", anchor.href);
    expect(save).toHaveBeenCalledTimes(1);
    expect(h.opens().map(request => request.publication_id)).toEqual(["ready", "first"]);
  } finally { await h.cleanup(); }
});

test("a temporary original completed away is saved and explicitly released only from the original card", async () => {
  const file = { ...note("background", "background.zip"), mime_type: "application/zip" };
  const h = await harness([file], 0);
  const automaticSave = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  try {
    await h.card(file).getByRole("button", { name: "Download", exact: true }).click();
    await h.openFromHost(file, { kind: "none" });
    h.showSource(false);
    await h.chunkFromHost("hello", true);
    await expect.poll(() => h.cardState(file)?.stage).toBe("save_ready");
    expect(h.cardState(file)?.result?.temporary).toBe(true);
    await expect.element(h.screen.getByRole("heading", { name: "Other conversation" })).toBeVisible();
    expect(h.screen.getByRole("link", { name: "Save file" }).query()).toBeNull();
    expect(automaticSave).not.toHaveBeenCalled();

    h.showSource(true);
    const save = h.card(file).getByRole("link", { name: "Save file", exact: true });
    await expect.element(save).toHaveAttribute("download", file.file_name);
    const anchor = save.element() as HTMLAnchorElement;
    const url = anchor.href;
    expect(await (await fetch(url)).text()).toBe("hello");
    anchor.addEventListener("click", event => event.preventDefault(), { once: true });
    await save.click();
    await expect.poll(() => h.cardState(file)?.stage).toBe("handed_off");
    expect(await (await fetch(url)).text()).toBe("hello");
    expect(h.opens()).toHaveLength(1);
    expect(automaticSave).not.toHaveBeenCalled();

    const release = h.card(file).getByRole("button", { name: "File saved — release temporary copy" });
    await expect.element(release).toBeVisible();
    await release.click();
    await expect.poll(() => h.cardState(file)?.phase).toBe("idle");
    await expect.poll(async () => await fetch(url).then(() => true, () => false)).toBe(false);
    expect(save.query()).toBeNull();
    expect(release.query()).toBeNull();
    await expect.element(h.card(file).getByRole("button", { name: "Download", exact: true })).toBeVisible();
    expect(h.opens()).toHaveLength(1);
  } finally { await h.cleanup(); }
});

test("returning to the original card allows canceling a transfer already in progress", async () => {
  const original = "hello".repeat(128 * 1024);
  const file = { ...note("cancel"), byte_length: original.length };
  const h = await harness([file]);
  const automaticSave = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  try {
    await h.card(file).getByRole("button", { name: "Download", exact: true }).click();
    await h.openFromHost(file, { kind: "none" });
    await h.chunkFromHost(original, false);
    await expect.element(h.card(file).getByRole("status")).toHaveTextContent("40%");
    h.showSource(false);
    expect(h.cardState(file)?.phase).toBe("reading");
    h.showSource(true);
    const cancel = h.card(file).getByRole("button", { name: "Cancel", exact: true });
    await expect.element(cancel).toBeVisible();
    await cancel.click();
    h.resume();
    await expect.poll(() => h.cardState(file)?.error).toBe("cancelled");
    expect(cancel.query()).toBeNull();
    expect(h.card(file).getByRole("link", { name: "Save file" }).query()).toBeNull();
    expect(automaticSave).not.toHaveBeenCalled();
    expect(h.opens()).toHaveLength(1);
  } finally { await h.cleanup(); }
});

test("canceling the card download leaves its same-file preview in flight but never saves automatically", async () => {
  const file = note("shared");
  const h = await harness([file]);
  const save = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  try {
    await h.card(file).getByRole("button", { name: "Download", exact: true }).click();
    await h.openFromHost(file, { kind: "text" });
    await h.card(file).getByRole("button", { name: "View", exact: true }).click();
    await h.card(file).getByRole("button", { name: "Cancel", exact: true }).click();
    expect(h.view().activeKey).toBe(file.publication_id);
    expect(h.view().activeIntent).toBe("view");
    await h.chunkFromHost("hello", true);
    await expect.element(h.card(file).getByRole("link", { name: "Download", exact: true })).toBeVisible();
    expect(h.cardState(file)?.result?.text).toBe("hello");
    expect(save).not.toHaveBeenCalled();
    expect(h.opens()).toHaveLength(1);
  } finally { await h.cleanup(); }
});

test("an explicit download can take the channel from an unrelated auto image without restarting it", async () => {
  const image = photo("automatic");
  const doc = note("manual");
  const h = await harness([image, doc]);
  const save = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  try {
    h.visible(image.publication_id);
    await expect.poll(() => h.view().activeKey).toBe(image.publication_id);
    expect(h.view().activeIntent).toBe("auto");
    await h.card(doc).getByRole("button", { name: "Download", exact: true }).click();
    expect(h.view().activeIntent).toBe("download");
    await h.openFromHost(doc, { kind: "text" });
    await h.chunkFromHost("hello", true);
    await expect.poll(() => save.mock.calls.length).toBe(1);
    expect(h.cardState(image)?.error).toBe("cancelled");
    h.visible();
    h.visible(image.publication_id);
    expect(h.opens().map(request => request.publication_id)).toEqual([image.publication_id, doc.publication_id]);
  } finally { await h.cleanup(); }
});

test.each([".hidden.md", "without-extension", "fake.extraordinaryextension"])("%s ellipsizes as one part", async fileName => {
  const file = note("extension", fileName);
  const h = await harness([file]);
  try {
    const name = h.card(file).element().querySelector(".pwa-published-name")!;
    expect(name).toHaveAttribute("title", fileName);
    expect(name.firstElementChild?.textContent).toBe(fileName);
    expect(name.children).toHaveLength(1);
  } finally { await h.cleanup(); }
});
