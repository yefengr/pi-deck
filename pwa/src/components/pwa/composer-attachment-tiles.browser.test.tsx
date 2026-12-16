import type { ReactNode } from "react";
import { expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { renderPwa } from "@/test/browser/render";
import { enableTouch, resetTouch, touchTap } from "@/test/browser/swipe";
import { PwaUiProvider } from "./pwa-ui-provider";
import type { ComposerAttachmentItem } from "./attachment-cards";
import { ComposerAttachmentTiles, LaunchAttachmentTiles } from "./composer-attachment-tiles";

const file: ComposerAttachmentItem = { id: "file", fileName: "notes.txt", byteLength: 2048, status: "draft" };
const many = Array.from({ length: 10 }, (_, index) => ({ ...file, id: `file-${index}`, fileName: `file-${index}.log` }));

function Card({ children }: { children: ReactNode }) {
  return <div className="pwa-composer-card" style={{ width: 340, margin: 40 }}>{children}</div>;
}

test.each([1280, 390])("names ordinary and undecodable tiles through upload and pause at %ipx", async width => {
  await page.viewport(width, 844);
  const broken = URL.createObjectURL(new Blob(["not an image"], { type: "image/jpeg" }));
  const names = ["README", "demo.properties", "项目文档记录超长文件名.txt"];
  const onRemove = vi.fn();
  const view = (status: ComposerAttachmentItem["status"], receivedBytes: number) => {
    const items = names.map((fileName, index) => ({ ...file, status, receivedBytes, id: String(index), fileName, previewUrl: index === 2 ? broken : undefined }));
    return <div style={width === 390 ? { fontSize: 21, "--pwa-text-meta": "16px" } as React.CSSProperties : undefined}>
      <Card><ComposerAttachmentTiles items={items} onRemove={onRemove} /></Card>
      <LaunchAttachmentTiles items={items} />
    </div>;
  };
  const screen = await renderPwa(view("uploading", 512));
  try {
    const rows = document.querySelectorAll(".pwa-attachment-tiles");
    expect(rows).toHaveLength(2);
    await expect.poll(() => document.querySelectorAll(".pwa-attachment-tile-name").length).toBe(6);
    for (const [status, bytes] of ([["uploading", 512], ["paused", 512], ["uploading", 1536]] as const)) {
      await screen.rerender(<PwaUiProvider><div className="pwa-root">{view(status, bytes)}</div></PwaUiProvider>);
      for (const row of rows) {
        const readOnly = row.classList.contains("pwa-launch-tiles");
        const tiles = row.querySelectorAll<HTMLElement>(".pwa-attachment-tile");
        const fullNames = [...tiles].map(tile => tile.querySelector<HTMLElement>(".pwa-attachment-tile-name")!.textContent);
        expect(fullNames).toEqual(names);
        expect(row.querySelectorAll("button")).toHaveLength(readOnly ? 0 : names.length);
        for (const [index, tile] of tiles.entries()) {
          const fileName = names[index]!;
          const paused = status === "paused";
          expect(tile.getAttribute("aria-label")).toBe(!readOnly && paused ? `${fileName}，Paused` : fileName);
          expect(tile.title).toBe(paused ? `${fileName} · Paused` : fileName);
          if (readOnly && paused) expect(document.getElementById(tile.getAttribute("aria-describedby")!)?.textContent).toBe("Paused");
          expect(tile.querySelector(".pwa-tile-pause") !== null).toBe(paused);
          expect(tile.querySelector("img, .pwa-attachment-tile-ext, .lucide-file")).toBeNull();
          const name = tile.querySelector<HTMLElement>(".pwa-attachment-tile-name")!;
          const progress = tile.querySelector<HTMLElement>('[role="progressbar"]')!;
          const size = tile.querySelector(".pwa-attachment-tile-size")!;
          expect(progress.getAttribute("aria-label")).toBe(`Upload progress for ${fileName}`);
          expect(progress.getAttribute("aria-valuenow")).toBe(bytes === 512 ? "25" : "75");
          expect(size.textContent).toBe("2 KiB");
          const box = tile.getBoundingClientRect();
          const nameBox = name.getBoundingClientRect();
          const ring = progress.getBoundingClientRect();
          expect([box.width, box.height]).toEqual([72, 72]);
          expect(nameBox.bottom).toBeLessThan(ring.top);
          expect(size.getBoundingClientRect().top).toBeGreaterThan(ring.bottom);
          expect(nameBox.width).toBeGreaterThan(0);
          if (index > 0) {
            expect(getComputedStyle(name).textOverflow).toBe("ellipsis");
            expect(name.scrollWidth).toBeGreaterThan(name.clientWidth);
          }
          if (!readOnly) {
            const cancel = tile.querySelector("button")!;
            expect(cancel.getAttribute("aria-label")).toBe(`Cancel ${fileName}`);
            expect(nameBox.right).toBeLessThan(cancel.querySelector(".pwa-attachment-tile-badge")!.getBoundingClientRect().left);
          }
        }
      }
    }
    await screen.getByRole("button", { name: "Cancel README" }).click();
    expect(onRemove).toHaveBeenCalledExactlyOnceWith("0");
  } finally {
    await screen.unmount();
    URL.revokeObjectURL(broken);
    await page.viewport(1280, 900);
  }
});

test("keeps every tile on one scrolling row without folding, so each remove stays reachable by keyboard", async () => {
  await page.viewport(390, 844);
  const onRemove = vi.fn();
  const screen = await renderPwa(<Card><ComposerAttachmentTiles items={many} onRemove={onRemove} /></Card>);
  try {
    const row = document.querySelector<HTMLElement>(".pwa-attachment-tiles")!;
    const tiles = [...row.querySelectorAll<HTMLElement>(".pwa-attachment-tile")];
    expect(tiles).toHaveLength(10);
    expect(new Set(tiles.map(tile => Math.round(tile.getBoundingClientRect().top))).size).toBe(1);
    expect(row.scrollWidth).toBeGreaterThan(row.clientWidth);
    expect(getComputedStyle(row).overflowX).toBe("auto");
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    const removes = [...row.querySelectorAll<HTMLButtonElement>(".pwa-attachment-tile-remove")];
    expect(removes).toHaveLength(10);
    removes[9]!.focus();
    await userEvent.keyboard("{Enter}");
    expect(onRemove).toHaveBeenCalledWith("file-9");
    // 聚焦到行尾的角标时滚动区跟随，角标没有被滚动容器裁切。
    const last = removes[9]!.getBoundingClientRect();
    expect(last.right).toBeLessThanOrEqual(row.getBoundingClientRect().right + 0.5);
  } finally {
    await screen.unmount();
  }
});

test("file and image remove badges use neutral theme colors without shrinking their keyboard targets", async () => {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const drawing = canvas.getContext("2d")!;
  drawing.fillStyle = "white";
  drawing.fillRect(0, 0, 32, 32);
  drawing.fillStyle = "black";
  drawing.fillRect(16, 0, 16, 32);
  const data = canvas.toDataURL("image/jpeg").split(",")[1]!;
  const image = { ...file, id: "image", fileName: "preview.jpg", preview: { mime_type: "image/jpeg" as const, data, byte_length: atob(data).length, width: 32, height: 32 } };
  const onRemove = vi.fn();
  const screen = await renderPwa(<Card><ComposerAttachmentTiles items={[file, image]} onRemove={onRemove} /></Card>);
  const root = document.documentElement;
  const previousScheme = root.getAttribute("data-mantine-color-scheme");
  try {
    const buttons = [screen.getByRole("button", { name: "Remove notes.txt", exact: true }), screen.getByRole("button", { name: "Remove preview.jpg", exact: true })];
    await expect.poll(() => document.querySelector<HTMLImageElement>(".pwa-attachment-tile-image")?.naturalWidth).toBe(32);
    const probe = document.createElement("span");
    probe.style.color = "var(--pwa-secondary)";
    probe.style.backgroundColor = "var(--pwa-surface)";
    probe.style.outlineColor = "var(--pwa-accent)";
    buttons[0]!.element().parentElement!.append(probe);
    for (const scheme of ["light", "dark"]) {
      root.setAttribute("data-mantine-color-scheme", scheme);
      const palette = getComputedStyle(probe);
      for (const button of buttons) {
        const badge = button.element().querySelector(".pwa-attachment-tile-badge")!;
        const box = button.element().getBoundingClientRect();
        const visual = badge.getBoundingClientRect();
        expect([box.width, box.height, visual.width, visual.height]).toEqual([44, 44, 20, 20]);
        expect(getComputedStyle(badge).backgroundColor).toBe(palette.backgroundColor);
        expect(getComputedStyle(badge.querySelector("svg")!).color).toBe(palette.color);
        expect(getComputedStyle(badge).boxShadow).toContain("inset");
      }
    }
    await userEvent.keyboard("{Tab}");
    await expect.element(buttons[0]!).toHaveFocus();
    await userEvent.keyboard("{Tab}");
    await expect.element(buttons[1]!).toHaveFocus();
    const focus = getComputedStyle(buttons[1]!.element(), "::after");
    expect(focus.content).not.toBe("none");
    expect([focus.outlineStyle, focus.outlineWidth, focus.outlineColor]).toEqual(["solid", "2px", getComputedStyle(probe).outlineColor]);
    await userEvent.keyboard("{Enter}");
    expect(onRemove).toHaveBeenCalledExactlyOnceWith("image");
  } finally {
    if (previousScheme === null) root.removeAttribute("data-mantine-color-scheme");
    else root.setAttribute("data-mantine-color-scheme", previousScheme);
    await screen.unmount();
  }
});

test.each(["light", "dark"])("%s keeps a legible disc and retry over the original image, and file labels clear of the ring", async scheme => {
  const root = document.documentElement;
  const previous = root.getAttribute("data-mantine-color-scheme");
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d")!;
  context.fillStyle = scheme === "dark" ? "white" : "black";
  context.fillRect(0, 0, canvas.width, canvas.height);
  const url = URL.createObjectURL(await new Promise<Blob>(resolve => canvas.toBlob(blob => resolve(blob!))));
  const media = { ...file, previewUrl: url, fileName: "scene.webm", video: true };
  const screen = await renderPwa(<Card><ComposerAttachmentTiles items={[
    { ...media, status: "paused", receivedBytes: 1024 }, { ...media, id: "retry", status: "failed" },
    { ...file, id: "doc", status: "paused", byteLength: 300900, receivedBytes: 65536 },
  ]} onRemove={() => {}} onRetry={() => {}} /></Card>);
  try {
    root.setAttribute("data-mantine-color-scheme", scheme);
    const [paused, retry, doc] = document.querySelectorAll<HTMLElement>(".pwa-attachment-tile");
    await expect.poll(() => paused.querySelector("img")?.naturalWidth).toBeGreaterThan(0);
    expect(paused.querySelector(".pwa-tile-video")).not.toBeNull();
    expect(paused.querySelector(".pwa-tile-pause")).not.toBeNull();
    const panel = getComputedStyle(paused.querySelector(".pwa-attachment-tile-face")!).backgroundColor;
    expect(getComputedStyle(paused.querySelector(".pwa-attachment-tile-overlay")!).backgroundColor).toContain("0.32");
    expect(getComputedStyle(paused.querySelector(".pwa-tile-ring")!).backgroundColor).toBe(panel);
    const retryButton = retry.querySelector(".pwa-attachment-tile-retry")!;
    await userEvent.hover(doc);
    await expect.poll(() => getComputedStyle(retryButton, "::before").backgroundColor).toBe(panel);
    expect(getComputedStyle(retryButton.querySelector("svg")!).boxShadow).toBe("none");
    if (matchMedia("(hover: hover)").matches) {
      const probe = document.createElement("span");
      probe.style.backgroundColor = "var(--pwa-hover)";
      retry.append(probe);
      await userEvent.hover(retryButton);
      await expect.poll(() => getComputedStyle(retryButton, "::before").backgroundColor).toBe(getComputedStyle(probe).backgroundColor);
    }
    expect(retry.querySelector('[role="progressbar"]')).toBeNull();
    doc.style.setProperty("--pwa-text-meta", "16px");
    doc.style.fontSize = paused.style.fontSize = "21px";
    const ring = doc.querySelector(".pwa-tile-ring")!.getBoundingClientRect();
    const pause = doc.querySelector(".pwa-tile-pause")!.getBoundingClientRect();
    expect.soft(pause.right).toBeLessThan(ring.left);
    const name = doc.querySelector<HTMLElement>(".pwa-attachment-tile-name")!;
    expect(name.textContent).toBe(file.fileName);
    expect.soft(pause.top).toBeGreaterThan(name.getBoundingClientRect().bottom);
    for (const marker of paused.querySelectorAll(".pwa-tile-pause, .pwa-tile-video")) {
      const box = marker.getBoundingClientRect();
      const disc = paused.querySelector(".pwa-tile-ring")!.getBoundingClientRect();
      const x = disc.left + disc.width / 2;
      expect.soft(Math.hypot(Math.min(Math.abs(x - box.left), Math.abs(x - box.right)), box.top - disc.top - disc.height / 2)).toBeGreaterThan(disc.width / 2);
    }
    const size = doc.querySelector<HTMLElement>(".pwa-attachment-tile-size")!;
    expect(name.getBoundingClientRect().bottom).toBeLessThan(ring.top);
    expect(size.getBoundingClientRect().top).toBeGreaterThan(ring.bottom);
    expect(size.scrollWidth).toBeLessThanOrEqual(size.clientWidth);
  } finally {
    if (previous === null) root.removeAttribute("data-mantine-color-scheme");
    else root.setAttribute("data-mantine-color-scheme", previous);
    await screen.unmount(); URL.revokeObjectURL(url);
  }
});

test("gives the file name and status as a native hint without a custom tooltip", async () => {
  const screen = await renderPwa(<Card><ComposerAttachmentTiles items={[file, { ...file, id: "paused", fileName: "paused.bin", status: "paused", receivedBytes: 1024 }]} onRemove={() => {}} /></Card>);
  try {
    expect(screen.getByRole("group", { name: "notes.txt" }).element().getAttribute("title")).toBe("notes.txt");
    expect(screen.getByRole("group", { name: /paused\.bin/ }).element().getAttribute("title")).toBe("paused.bin · Paused");
    await userEvent.hover(screen.getByRole("group", { name: "notes.txt" }));
    expect(document.querySelector("[role='tooltip']")).toBeNull();
  } finally {
    await screen.unmount();
  }
});

test("draws a 36px ring with the percentage for uploads and lets a failed tile retry", async () => {
  const onRetry = vi.fn();
  const screen = await renderPwa(<Card><ComposerAttachmentTiles items={[
    { ...file, id: "uploading", fileName: "uploading.txt", status: "uploading", receivedBytes: 1536 },
    { ...file, id: "failed", fileName: "failed.txt", status: "failed", errorText: "Disk full" },
  ]} onRemove={() => {}} onRetry={onRetry} /></Card>);
  try {
    const ring = screen.getByRole("progressbar", { name: "Upload progress for uploading.txt" });
    await expect.element(ring).toHaveAttribute("aria-valuenow", "75");
    const box = ring.element().getBoundingClientRect();
    expect([Math.round(box.width), Math.round(box.height)]).toEqual([36, 36]);
    expect(ring.element().textContent).toBe("75");
    const retry = screen.getByRole("button", { name: "Retry failed.txt" });
    (retry.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
    expect(onRetry).toHaveBeenCalledWith("failed");
    await expect.element(screen.getByRole("group", { name: "failed.txt，Disk full" })).toBeInTheDocument();
  } finally {
    await screen.unmount();
  }
});

test("makes the failed tile retry except at its circular remove target, without stealing taps from its neighbor", async () => {
  await page.viewport(390, 844);
  const onRetry = vi.fn();
  const onRemove = vi.fn();
  const items: ComposerAttachmentItem[] = [{ ...file, status: "failed" }, { ...file, id: "next", fileName: "next.txt", status: "failed" }];
  const screen = await renderPwa(<Card><ComposerAttachmentTiles items={items} onRemove={onRemove} onRetry={onRetry} /></Card>);
  try {
    await enableTouch();
    await expect.poll(() => matchMedia("(pointer: coarse)").matches).toBe(true);
    const retry = screen.getByRole("button", { name: "Retry notes.txt" }).element();
    const remove = screen.getByRole("button", { name: "Remove notes.txt" }).element();
    const next = screen.getByRole("button", { name: "Retry next.txt" }).element();
    const row = retry.closest(".pwa-attachment-tiles")!;
    const tile = retry.closest(".pwa-attachment-tile")!.getBoundingClientRect();
    // 等行展开到完整尺寸，再测量未被滚动容器裁切的几何和命中。
    await expect.poll(() => row.getBoundingClientRect().bottom - tile.bottom).toBeCloseTo(8, 0);
    const retryBox = retry.getBoundingClientRect();
    const iconBox = retry.querySelector(".lucide-refresh-cw")!.getBoundingClientRect();
    const removeBox = remove.getBoundingClientRect();
    const nextBox = next.getBoundingClientRect();
    const iconX = iconBox.left + iconBox.width / 2;
    const iconY = iconBox.top + iconBox.height / 2;
    const removeX = removeBox.left + removeBox.width / 2;
    const removeY = removeBox.top + removeBox.height / 2;
    expect([tile.width, tile.height, retryBox.width, retryBox.height]).toEqual([72, 72, 72, 72]);
    expect([iconBox.width, iconBox.height, removeBox.width, removeBox.height]).toEqual([20, 20, 44, 44]);
    expect([getComputedStyle(retry).borderRadius, getComputedStyle(remove).zIndex]).toEqual(["12px", "1"]);
    expect(retryBox.left - tile.left).toBeCloseTo(0, 0);
    expect(retryBox.top - tile.top).toBeCloseTo(0, 0);
    expect(iconX - tile.left).toBeCloseTo(36, 0);
    expect(iconY - tile.top).toBeCloseTo(36, 0);
    expect(removeX - tile.left).toBeCloseTo(66, 0);
    expect(removeY - tile.top).toBeCloseTo(6, 0);
    expect(removeBox.top - row.getBoundingClientRect().top).toBeCloseTo(0, 0);
    expect(nextBox.left - tile.right).toBeCloseTo(16, 0);
    expect(removeBox.right - nextBox.left).toBeCloseTo(0, 0);
    expect(getComputedStyle(row).paddingRight).toBe("16px");

    const tap = async (button: Element, x: number, y: number) => {
      expect(document.elementFromPoint(x, y)?.closest("button")).toBe(button);
      await touchTap({ x, y, id: 1 });
    };
    // RefreshCw 的可见线条距中心 7.5px，不拿 20px SVG 外框当作图形边缘。
    const iconEdge = 7.5;
    const retryPoints = [
      [iconX, iconY], [iconX, iconY - iconEdge], [iconX, iconY + iconEdge],
      [iconX - iconEdge, iconY], [iconX + iconEdge, iconY],
      [tile.left + 8, tile.bottom - 8],
      // 在移除按钮外接矩形内、但圆形热区外，仍由重试接收。
      [removeBox.left + 3, removeBox.bottom - 3],
    ] as const;
    for (const [index, [x, y]] of retryPoints.entries()) {
      await tap(retry, x, y);
      await expect.poll(() => onRetry.mock.calls.length).toBe(index + 1);
    }
    expect(onRetry.mock.calls).toEqual(retryPoints.map(() => ["file"]));
    expect(onRemove).not.toHaveBeenCalled();

    await tap(remove, removeX, removeY);
    await expect.poll(() => onRemove.mock.calls.length).toBe(1);
    // 朝重试方向的圆形内边缘，以及同一高度下相邻方块接缝的两侧。
    await tap(remove, removeX - 14, removeY + 14);
    await expect.poll(() => onRemove.mock.calls.length).toBe(2);
    await tap(remove, nextBox.left - 2, removeY + 4);
    await expect.poll(() => onRemove.mock.calls).toEqual([["file"], ["file"], ["file"]]);
    expect(onRetry).toHaveBeenCalledTimes(retryPoints.length);
    await tap(next, nextBox.left + 2, removeY + 4);
    await expect.poll(() => onRetry.mock.lastCall).toEqual(["next"]);
    expect(onRemove).toHaveBeenCalledTimes(3);
  } finally {
    await screen.unmount();
    await resetTouch();
    await page.viewport(1280, 900);
  }
});

test("tiles slide from where they are drawn at the moment of removal, even after the row moved without re-rendering", async () => {
  const two = [{ ...file, id: "a", fileName: "a.txt" }, { ...file, id: "b", fileName: "b.txt" }];
  const tree = (items: ComposerAttachmentItem[]) => <PwaUiProvider><div className="pwa-root"><div data-testid="spacer" /><Card><ComposerAttachmentTiles items={items} onRemove={() => {}} /></Card></div></PwaUiProvider>;
  const screen = await renderPwa(<><div data-testid="spacer" /><Card><ComposerAttachmentTiles items={two} onRemove={() => {}} /></Card></>);
  try {
    const second = screen.getByRole("group", { name: "b.txt" }).element() as HTMLElement;
    await expect.poll(() => getComputedStyle(second).opacity).toBe("1");
    await expect.poll(() => document.getAnimations().length).toBe(0);
    // 周围布局把整行下推（如展开动画、输入框长高），附件行自身没有重新渲染。
    screen.getByTestId("spacer").element().style.height = "120px";
    const top = Math.round(second.getBoundingClientRect().top);
    const left = Math.round(second.getBoundingClientRect().left);

    await screen.rerender(tree(two.slice(1)));
    // 起点是移除那一刻的绘制位置：只有横向补位，不从下推前的旧位置跳过来。
    expect(Math.round(second.getBoundingClientRect().top)).toBe(top);
    expect(Math.round(second.getBoundingClientRect().left)).toBe(left);
    expect(second.getAnimations().length).toBeGreaterThan(0);
    await expect.poll(() => second.getAnimations().length).toBe(0);
    expect(Math.round(second.getBoundingClientRect().top)).toBe(top);
    expect(Math.round(second.getBoundingClientRect().left)).toBeLessThan(left);
  } finally {
    await screen.unmount();
  }
});

test("a new tile fades in; a removed tile fades out in place while the others slide into its space", async () => {
  const two = [{ ...file, id: "a", fileName: "a.txt" }, { ...file, id: "b", fileName: "b.txt" }];
  const tree = (items: ComposerAttachmentItem[]) => <PwaUiProvider><div className="pwa-root"><Card><ComposerAttachmentTiles items={items} onRemove={() => {}} /></Card></div></PwaUiProvider>;
  const screen = await renderPwa(<Card><ComposerAttachmentTiles items={two.slice(0, 1)} onRemove={() => {}} /></Card>);
  try {
    await screen.rerender(tree(two));
    const second = screen.getByRole("group", { name: "b.txt" }).element() as HTMLElement;
    expect(getComputedStyle(second).transitionProperty).toContain("opacity");
    await expect.poll(() => getComputedStyle(second).opacity).toBe("1");
    const secondLeft = Math.round(second.getBoundingClientRect().left);
    const first = document.querySelector<HTMLElement>('.pwa-attachment-tile[aria-label="a.txt"]')!;
    const firstLeft = Math.round(first.getBoundingClientRect().left);

    await screen.rerender(tree(two.slice(1)));
    // 离开的方块脱离布局、原位淡出，不可操作；后面的方块从原位置滑到空出的位置。
    expect(first.getAttribute("data-presence")).toBe("leaving");
    expect(first.hasAttribute("inert")).toBe(true);
    expect(getComputedStyle(first).position).toBe("absolute");
    expect(Math.round(first.getBoundingClientRect().left)).toBe(firstLeft);
    expect(Math.round(second.getBoundingClientRect().left)).toBe(secondLeft);
    expect(second.getAnimations().length).toBeGreaterThan(0);
    await expect.poll(() => Math.round(second.getBoundingClientRect().left)).toBe(firstLeft);
    await expect.poll(() => document.querySelector('.pwa-attachment-tile[data-presence="leaving"]')).toBeNull();

    // 移除最后一件：整行原位淡出，高度暂留到淡出结束后一次收回；附件行在卡片内部，没有可退回的背后。
    const row = document.querySelector<HTMLElement>(".pwa-attachment-tiles")!;
    const rowHeight = Math.round(row.getBoundingClientRect().height);
    await screen.rerender(tree([]));
    expect(row.getAttribute("data-presence")).toBe("leaving");
    expect(row.hasAttribute("inert")).toBe(true);
    expect(Math.round(row.getBoundingClientRect().height)).toBe(rowHeight);
    expect(getComputedStyle(second).transitionProperty).toContain("opacity");
    await expect.poll(() => document.querySelector(".pwa-attachment-tiles")).toBeNull();
  } finally {
    await screen.unmount();
  }
});

test("attachments handed off with the message during the own-send transition leave at once and never take space again", async () => {
  const tree = (items: ComposerAttachmentItem[]) => <PwaUiProvider><div className="pwa-root"><div className="pwa-chat-footer" data-own-send=""><Card><ComposerAttachmentTiles items={items} onRemove={() => {}} /></Card></div></div></PwaUiProvider>;
  const screen = await renderPwa(<div className="pwa-chat-footer" data-own-send=""><Card><ComposerAttachmentTiles items={[file]} onRemove={() => {}} /></Card></div>);
  try {
    const card = document.querySelector<HTMLElement>(".pwa-composer-card")!;
    const withTiles = Math.round(card.getBoundingClientRect().height);
    await screen.rerender(tree([]));
    // 交接：附件改由气泡呈现，附件行立即不占位；要么已移除，要么在移除前隐藏。
    const row = document.querySelector<HTMLElement>(".pwa-attachment-tiles");
    if (row) expect(getComputedStyle(row).display).toBe("none");
    const settled = Math.round(card.getBoundingClientRect().height);
    expect(settled).toBeLessThan(withTiles);
    delete document.querySelector<HTMLElement>(".pwa-chat-footer")!.dataset.ownSend;
    expect(Math.round(card.getBoundingClientRect().height)).toBe(settled);
    await expect.poll(() => document.querySelector(".pwa-attachment-tiles")).toBeNull();
  } finally {
    await screen.unmount();
  }
});
