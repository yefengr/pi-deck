import { createRef, useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { PUBLISHED_FILE_TYPE, type PublishedFileDescriptor } from "@pi-air/protocol/session";
import type { TimelineEvent } from "@/lib/pi-air/protocol-v2/schema";
import { replySelectors, visibleCompletionElement } from "@/lib/pwa/completion-visibility";
import { FILE_CACHE_BYTES, FileMemoryPool, FileTransferCache } from "@/lib/pwa/file-transfer-cache";
import { useSettingsRoute } from "@/lib/pwa/settings-route";
import { renderPwa } from "@/test/browser/render";
import clip from "@/test/fixtures/320x180.mp4?url";
import { MediaContext } from "./media-delivery";
import { MessageList } from "./message-list";
import { ReaderLayoutContext } from "./reader-layout";
import { PublishedFilesProvider, type PublishedFilesView, type PublishedFileViewState } from "./published-files-context";

const base = { session_id: "session", leaf_id: "leaf", group_id: "group", timestamp: 10 };
const reply: TimelineEvent = { ...base, kind: "assistant", event_id: "answer", status: "complete", blocks: [{ type: "text", text: "Here are the results" }] };
const end: TimelineEvent = { ...base, kind: "run_end", status: "complete", event_id: "end" };
const MiB = 1024 * 1024;
const mibBlob = new Blob([new Uint8Array(MiB)]);
const sizedBlob = (bytes: number) => new Blob(Array<Blob>(bytes / MiB).fill(mibBlob));
const media = (i: number, mime = "image/png", size = 8 * MiB): TimelineEvent => ({ ...base, kind: "custom", event_id: `p${i}`, truncated: false,
  payload: { custom_type: PUBLISHED_FILE_TYPE, data: { file_name: `sample.${mime.split("/")[1]}`, mime_type: mime, byte_length: size, tool_call_id: `t${i}` } } });
const movie = (i: number) => media(i, "video/mp4", 20 * MiB);
const zip = (i: number) => media(i, "application/zip");
const images = (n: number) => Array.from({ length: n }, (_, i) => media(i));
const videoReady: PublishedFileViewState = { phase: "ready", url: clip, mimeType: "video/mp4", receivedBytes: 45 * MiB, preview: { kind: "video" } };
const url = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1kAAAAASUVORK5CYII=";
const ready: PublishedFileViewState = { phase: "ready", url, receivedBytes: 8 * MiB, preview: { kind: "image", width: 1, height: 1 } };
const groups = () => [...document.querySelectorAll<HTMLElement>("[data-media-members]")].map(row => JSON.parse(row.dataset.mediaMembers!));
const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!;
const tile = (i: number) => button(`[data-publication-id="p${i}"] button`);
const listButton = () => button("[data-media-list]");
const paint = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

afterEach(async () => {
  vi.restoreAllMocks();
  await page.viewport(1280, 900);
});

async function harness(initial: TimelineEvent[], auto = false) {
  const list = createRef<HTMLDivElement>();
  const bottom = createRef<HTMLDivElement>();
  const states = new Map<string, PublishedFileViewState>();
  const cache = new FileTransferCache(new FileMemoryPool(FILE_CACHE_BYTES), () => {}, id => states.delete(id));
  const reading = vi.fn();
  let dock: HTMLDivElement | null = null;
  let navigation = 0;
  let access: "online" | "retained" | "blocked" = "online";
  let gap: string | undefined;
  let events = initial;
  let update!: () => void;
  let route!: ReturnType<typeof useSettingsRoute>;
  let finish!: () => void;
  let grant = 0;
  const commit = (descriptor: PublishedFileDescriptor, state: PublishedFileViewState) => {
    const id = descriptor.publication_id;
    const bytes = descriptor.byte_length;
    if (!cache.reserve(bytes)) throw new Error("Pinned thumbnails exhausted the cache");
    cache.commit(id, { url: state.url!, blob: sizedBlob(bytes), sha256: "abc" });
    states.set(id, { ...state, receivedBytes: bytes });
    update();
  };
  const open = vi.fn<PublishedFilesView["open"]>(async (file, intent) => {
    if (intent === "auto" && !auto) return;
    const descriptor = file as PublishedFileDescriptor;
    commit(descriptor, descriptor.mime_type === "video/mp4" ? videoReady : ready);
  });
  const download = vi.fn<NonNullable<PublishedFilesView["download"]>>(async file => {
    const descriptor = file as PublishedFileDescriptor;
    const id = descriptor.publication_id;
    const started = grant;
    states.set(id, { phase: "reading", intent: "download", receivedBytes: 4 * MiB });
    update();
    await new Promise<void>(resolve => { finish = resolve; });
    if (started !== grant) return;
    commit(descriptor, { ...videoReady, intent: "download", stage: "save_ready", fileName: descriptor.file_name });
  });
  const view: PublishedFilesView = { scopeToken: {}, get canFetch() { return access === "online"; }, active: false,
    getState: id => states.get(id), open, download, cancel: vi.fn(), pin: id => cache.pin(id), unpin: id => cache.unpin(id), onReadingChange: reading };
  function Feed() {
    const [, refresh] = useState(0);
    route = useSettingsRoute();
    update = () => flushSync(() => refresh(v => v + 1));
    return <ReaderLayoutContext.Provider value={dock ? { target: dock, split: true, setActive: () => {} } : null}>
      <PublishedFilesProvider value={{ ...view }}><MediaContext.Provider value={{ access, navigation }}>
      <MessageList items={events.map(event => ({ kind: "event", event }))} isLive={false} fileSourceCurrent={access !== "blocked"}
        gapBefore={gap ? new Set([gap]) : undefined} listRef={list} bottomSentinelRef={bottom} hasEarlier={false} onScroll={() => {}} />
      </MediaContext.Provider></PublishedFilesProvider>
    </ReaderLayoutContext.Provider>;
  }
  const screen = await renderPwa(<Feed />);
  return { screen, open, download, states, reading, list, update, finish: () => finish(), cache,
    show: (items: TimelineEvent[], before?: string) => { events = items; gap = before; update(); },
    access: (next: typeof access) => {
      if (next === "blocked") { grant++; cache.reset(); states.clear(); }
      access = next;
      update();
    },
    split: (target: HTMLDivElement) => { dock = target; update(); },
    settings: () => flushSync(() => route.openSettings({ kind: "workspace" })),
    notify: () => { route.exitForNotification(); navigation++; update(); },
  };
}

test("only completed deliveries group, across prose but never across gaps, turns, large, extreme or denied files", async () => {
  const items = [media(0), reply, movie(1), zip(2), media(3), media(4), media(5), media(6), media(7, "image/png", 12 * MiB), media(8), media(9)];
  const h = await harness(items);
  try {
    expect(groups()).toEqual([]);
    tile(0).focus();
    h.show([...items, end], "p4");
    await expect.poll(groups).toEqual([["p0", "p1"], ["p4", "p5", "p6"], ["p8", "p9"]]);
    await expect.poll(() => tile(0) === document.activeElement).toBe(true);
    expect(document.querySelectorAll(".pwa-timeline-gap")).toHaveLength(1);
    h.states.set("p5", { ...ready, phase: "opening", url: undefined, preview: { kind: "image", width: 1, height: 5 } });
    h.states.set("p8", { phase: "manual", receivedBytes: 0, preview: { kind: "none" } });
    h.show([...items, { ...end, status: "interrupted" }, { ...media(10), group_id: "next" }, { ...end, group_id: "next", event_id: "next-end" }]);
    expect(groups()).toEqual([["p0", "p1"], ["p3", "p4"]]);
    expect(document.querySelectorAll("[data-publication-id]")).toHaveLength(11);
    expect(document.querySelectorAll("[data-viewport-completion]")).toHaveLength(2);
  } finally { await h.screen.unmount(); }
});

test("collapsed 12: download the last original once, across list close and regroup, without opening a player", async () => {
  const items = [...images(11), movie(11), end];
  const h = await harness(items);
  const save = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  try {
    await expect.poll(() => button("[data-media-expand]")?.textContent).toBe("+4");
    expect(document.querySelectorAll("[data-media-key]")).toHaveLength(8);
    expect(h.open.mock.calls.some(([file]) => (file as PublishedFileDescriptor).publication_id === "p8")).toBe(false);
    listButton().click();
    await expect.element(h.screen.getByRole("dialog")).toBeVisible();
    expect(document.querySelectorAll("[data-list-file]")).toHaveLength(12);
    await expect.poll(() => history.state?.piAirMediaList).toBe(true);
    button('[data-list-file="p11"] button').click();
    await expect.poll(() => document.querySelector(".pwa-media-summary [role=status]")?.textContent).toContain("20%");
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector(".pwa-media-list")).toBeNull();
    await expect.poll(() => document.activeElement === listButton()).toBe(true);
    h.show(items, "p11");
    h.finish();
    const returned = h.screen.getByRole("link", { name: "Save file", exact: true });
    await expect.element(returned).toHaveAttribute("download", "sample.mp4");
    expect(document.querySelector("video, .pwa-file-reader")).toBeNull();
    expect(h.open.mock.calls.filter(([, intent]) => intent !== "auto")).toEqual([]);
    expect(h.download).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ publication_id: "p11" }), "card");
    expect(save).not.toHaveBeenCalled();
  } finally { await h.screen.unmount(); }
});

test.each([true, false])("visible originals are evictable to fit a 20 MiB video (grouped=%s)", async grouped => {
  const items = images(6).flatMap((image, i) => grouped ? [image] : [image, zip(i + 10)]);
  const h = await harness([...items, movie(6), end]);
  try {
    for (let i = 0; i < 6; i++) {
      const id = `p${i}`;
      expect(h.cache.reserve(8 * MiB)).toBe(true);
      h.cache.commit(id, { blob: sizedBlob(8 * MiB), sha256: id, url });
      h.states.set(id, ready);
    }
    h.update();
    await paint();
    expect(groups()).toHaveLength(grouped ? 1 : 0);
    expect(document.querySelectorAll(".pwa-published-image img")).toHaveLength(6);
    expect(h.cache.reserve(20 * MiB)).toBe(true);
    expect(h.states.has("p0")).toBe(false);
    h.update();
    await paint();
    expect(document.querySelectorAll(".pwa-published-image img")).toHaveLength(5);
  } finally { await h.screen.unmount(); }
});

test("paging releases a 45 MiB original before another 25 MiB video can play", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const h = await harness([media(0, "video/mp4", 45 * MiB), media(1, "video/mp4", 25 * MiB), end]);
  try {
    expect(h.cache.reserve(45 * MiB)).toBe(true);
    h.cache.commit("p0", { url: clip, blob: sizedBlob(45 * MiB), sha256: "first" });
    h.states.set("p0", videoReady);
    h.update();
    tile(0).click();
    await expect.poll(() => document.querySelector("video")).not.toBeNull();
    expect(h.cache.reserve(25 * MiB)).toBe(false);
    await h.screen.getByRole("button", { name: "Next item" }).click();
    expect(document.querySelector("video")).toBeNull();
    expect(h.open).not.toHaveBeenCalled();
    button(".pwa-file-reader .pwa-video-cover").click();
    await expect.poll(() => h.states.get("p1")?.receivedBytes).toBe(25 * MiB);
    expect(h.states.has("p0")).toBe(false);
    await h.screen.getByRole("button", { name: "Close file reader" }).click();
    await expect.poll(() => document.querySelector(".pwa-file-reader")).toBeNull();
  } finally { await h.screen.unmount(); }
});

test("a late list download cannot save after a grant was revoked and restored", async () => {
  const h = await harness([movie(0), movie(1), end]);
  const save = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  try {
    listButton().click();
    await expect.element(h.screen.getByRole("dialog")).toBeVisible();
    button('[data-list-file="p0"] button').click();
    await expect.poll(() => h.download.mock.calls.length).toBe(1);
    h.access("blocked");
    expect(document.querySelector(".pwa-media-list")).toBeNull();
    h.access("online");
    h.finish();
    await paint();
    expect(h.states.has("p0")).toBe(false);
    expect(document.querySelector('[data-publication-id="p0"] a[download]')).toBeNull();
    expect(save).not.toHaveBeenCalled();
  } finally { await h.screen.unmount(); }
});

test("re-expanding ten large thumbnails never automatically reloads evicted originals", async () => {
  await page.viewport(1200, 1900);
  const h = await harness([...images(10), end], true);
  try {
    await expect.poll(() => h.open.mock.calls.length).toBe(8);
    button("[data-media-expand]").click();
    await expect.poll(() => h.open.mock.calls.length).toBe(10);
    expect(h.states.size).toBe(8);
    await h.screen.getByRole("button", { name: "Collapse", exact: true }).click();
    await expect.poll(() => document.activeElement === button("[data-media-expand]")).toBe(true);
    button("[data-media-expand]").click();
    await expect.poll(() => document.querySelectorAll("[data-media-key]").length).toBe(10);
    await paint();
    expect(h.open).toHaveBeenCalledTimes(10);
  } finally { await h.screen.unmount(); }
});

test("320px and short landscape: modal transitions keep the grid stationary and controls remain reachable", async () => {
  await page.viewport(320, 710);
  const h = await harness([movie(0), movie(1), zip(2), media(3), end]);
  const grid = document.querySelector<HTMLElement>(".pwa-media-grid")!;
  const frames: number[] = [];
  const top = grid.getBoundingClientRect().top;
  let drift = 0;
  let frame = 0;
  const sample = () => {
    const modal = document.querySelector(".pwa-media-list");
    if (modal) frames.push(Number(getComputedStyle(modal).opacity));
    drift = Math.max(drift, Math.abs(grid.getBoundingClientRect().top - top));
    frame = requestAnimationFrame(sample);
  };
  try {
    expect(tile(1).getBoundingClientRect().top).toBeGreaterThan(tile(0).getBoundingClientRect().top);
    expect(listButton().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    sample();
    listButton().click();
    await expect.poll(() => frames.at(-1)).toBe(1);
    expect(frames.some(opacity => opacity > 0 && opacity < 1)).toBe(true);
    const list = document.querySelector<HTMLElement>(".pwa-media-list")!;
    expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
    expect(list.querySelectorAll("[data-list-file]")).toHaveLength(2);
    for (const control of list.querySelectorAll("button")) {
      const box = control.getBoundingClientRect();
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    }
    frames.length = 0;
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => list.isConnected).toBe(false);
    expect(frames.some(opacity => opacity > 0 && opacity < 1)).toBe(true);
    expect(drift).toBeLessThan(1);
    expect(document.activeElement).toBe(listButton());
    cancelAnimationFrame(frame);
    await page.viewport(660, 260);
    await expect.poll(() => document.querySelector('[data-publication-id="p3"]')?.hasAttribute("data-compact")).toBe(true);
    expect(groups()).toEqual([["p0", "p1"]]);
  } finally { cancelAnimationFrame(frame); await h.screen.unmount(); }
});

test("same-session notification exits list, reader + lightbox and settings without competing history.back calls", async () => {
  const h = await harness([media(0), movie(1), end]);
  const back = vi.spyOn(history, "back");
  const go = vi.spyOn(history, "go");
  try {
    h.states.set("p0", ready);
    h.update();
    listButton().click();
    await expect.poll(() => history.state?.piAirMediaList).toBe(true);
    h.notify();
    await expect.poll(() => history.state?.piAirMediaList).not.toBe(true);
    expect(h.reading).toHaveBeenLastCalledWith(false);
    expect(document.querySelector(".pwa-media-list")).toBeNull();
    tile(0).click();
    await expect.poll(() => history.state?.piAirFileReader).toBe(true);
    await h.screen.getByRole("button", { name: "View image in fullscreen" }).click();
    await expect.poll(() => history.state?.piAirLightbox).toBe(true);
    h.settings();
    expect(history.state?.piAirSettings).toBeDefined();
    h.notify();
    await expect.poll(() => history.state?.piAirSettings).toBeUndefined();
    expect(history.state?.piAirFileReader).not.toBe(true);
    expect(document.querySelector(".pwa-file-reader")).toBeNull();
    expect(go.mock.calls).toEqual([[-1], [-3]]);
    expect(back).not.toHaveBeenCalled();
    expect(h.reading).toHaveBeenLastCalledWith(false);
  } finally { await h.screen.unmount(); }
});

test("a notification over the secondary lightbox releases the split reader and lets it switch items again", async () => {
  const h = await harness([media(0), media(1), end]);
  const dock = document.createElement("div");
  h.list.current!.parentElement!.append(dock);
  try {
    h.states.set("p0", ready);
    h.states.set("p1", ready);
    h.split(dock);
    tile(0).click();
    await h.screen.getByRole("button", { name: "View image in fullscreen" }).click();
    await expect.poll(() => history.state?.piAirLightbox).toBe(true);
    expect(h.reading).toHaveBeenLastCalledWith(true);
    h.notify();
    await expect.poll(() => history.state?.piAirFileReader).not.toBe(true);
    expect(h.reading).toHaveBeenLastCalledWith(false);
    expect(dock.querySelector(".pwa-file-reader")).toBeNull();
    tile(0).click();
    await expect.poll(() => dock.querySelector(".pwa-media-reader-position")?.textContent).toBe("1 / 2");
    expect(h.reading).toHaveBeenLastCalledWith(false);
    tile(1).click();
    await expect.poll(() => dock.querySelector(".pwa-media-reader-position")?.textContent).toBe("2 / 2");
    await h.screen.getByRole("button", { name: "Close file reader" }).click();
    await expect.poll(() => dock.querySelector(".pwa-file-reader")).toBeNull();
  } finally { await h.screen.unmount(); dock.remove(); }
});

test("W23: only the visible answer counts, never a large group or its modal; access loss removes all media controls", async () => {
  await page.viewport(390, 740);
  const events = [reply, ...images(12), end];
  const h = await harness(events);
  try {
    const list = h.list.current!;
    Object.assign(list.style, { height: "340px", flex: "none", overflow: "auto", width: "358px", display: "block" });
    const selectors = replySelectors(events, end);
    expect(selectors).toHaveLength(1);
    const row = list.querySelector<HTMLElement>(selectors[0]!)!;
    const seen = () => visibleCompletionElement(row, list);
    await paint();
    list.scrollTop = list.scrollHeight;
    expect(seen()).toBe(false);
    list.scrollTop = 0;
    await expect.poll(seen).toBe(true);
    listButton().click();
    await expect.poll(seen).toBe(false);
    history.back();
    await expect.poll(seen).toBe(true);
    h.states.set("p0", ready);
    h.access("retained");
    expect(groups()).toHaveLength(1);
    expect(tile(0)).not.toBeNull();
    expect(tile(1)).toBeNull();
    h.access("blocked");
    expect(groups()).toEqual([]);
    expect(list.querySelectorAll(".pwa-published-file")).toHaveLength(12);
    expect(list.querySelector(".pwa-published-file :is(button, a, img)")).toBeNull();
  } finally { await h.screen.unmount(); }
});
