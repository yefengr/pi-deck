import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, test, vi } from "vitest";
import { FILE_AUTO_IMAGE_BYTES, type ClientFrame, type FilePreview, type PublishedFileDescriptor } from "@pi-deck/protocol/session";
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
        const visible = visibleIds.includes(element.dataset.publicationId ?? "");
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

async function harness(files: PublishedFileDescriptor[]) {
  const visible = stubVisibility();
  const controller = new FileTransferController();
  const frames: ClientFrame[] = [];
  const scope = { deviceId: "device", endpointId: "endpoint", sessionId: "session", channelId: "channel", selfSenderRef: "owner" };
  controller.connect(scope, frame => { frames.push(frame); });
  const opens = () => frames.filter(frame => frame.type === "file_open");
  const cardState = (file: PublishedFileDescriptor) => controller.snapshot().files.get(file.publication_id);
  const pin = vi.spyOn(controller, "pin");
  const unpin = vi.spyOn(controller, "unpin");
  const view = () => publishedFilesView(controller, controller.snapshot(), true);
  function Cards() {
    const state = useSyncExternalStore(controller.subscribe, controller.snapshot);
    const facade = publishedFilesView(controller, state, true);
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
      protocol_version: 2, type: "file_opened", in_reply_to: request.id, target_channel_id: scope.channelId,
      session_id: scope.sessionId, publication_id: file.publication_id, transfer_id: request.id,
      file_name: fileName, mime_type: mimeType, byte_length: file.byte_length, preview,
    })).toBe(true);
    await expect.poll(() => frames.some(frame => frame.type === "file_read" && frame.transfer_id === request.id)).toBe(true);
  };
  const chunkFromHost = async (data: string, final: boolean, original = data) => {
    const request = frames.filter(frame => frame.type === "file_read").at(-1)!;
    const hash = final ? [...new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(original, char => char.charCodeAt(0))))].map(byte => byte.toString(16).padStart(2, "0")).join("") : "";
    expect(controller.receive({
      protocol_version: 2, type: "file_chunk", in_reply_to: request.id, target_channel_id: scope.channelId,
      session_id: scope.sessionId, transfer_id: request.transfer_id, offset: request.offset, data_base64: btoa(data),
      ...(final ? { final: true as const, total_bytes: request.offset + data.length, sha256: hash } : { final: false as const }),
    })).toBe(true);
  };
  const cleanup = async () => { await screen.unmount(); controller.dispose(); };
  return { visible, opens, view, card, pin, unpin, cardState, openFromHost, chunkFromHost, cleanup };
}

test("visible small images auto-fetch one at a time; known large images stay manual and only visible inline originals pin", async () => {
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
    expect(new Set(h.pin.mock.calls.map(([id]) => id))).toEqual(new Set(["first", "next"]));
    h.unpin.mockClear();
    h.visible("next", "large", "doc");
    await expect.poll(() => h.unpin.mock.calls).toEqual([["first"]]);
  } finally { await h.cleanup(); }
});

test("another explicit transfer blocks unready downloads but not ready links; same-file download outlives reader close and serves complete bytes", async () => {
  const first = note("first");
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
    await h.chunkFromHost("he", false);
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
    await h.chunkFromHost("llo", true, "hello");
    await expect.poll(() => save.mock.calls.length).toBe(1);
    const anchor = save.mock.contexts[0] as HTMLAnchorElement;
    expect(anchor.download).toBe("actual.zip");
    expect(await (await fetch(anchor.href)).text()).toBe("hello");
    expect(h.opens().map(request => request.publication_id)).toEqual(["ready", "first"]);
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
