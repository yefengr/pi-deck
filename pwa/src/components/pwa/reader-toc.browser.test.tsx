import { useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { renderPwa } from "@/test/browser/render";
import { enableTouch, pointer, resetTouch, touchOrigin, touchTap } from "@/test/browser/swipe";
import { ReaderDocument, useReaderDocument } from "./reader-document";
import "./tool-reader.css";

const preferenceKey = "pi-deck-reader-toc";
beforeEach(() => localStorage.removeItem(preferenceKey));
afterEach(async () => {
  localStorage.removeItem(preferenceKey);
  await resetTouch();
  await page.viewport(1280, 900);
});

function SplitDocument({ width, text = "# First\n\n## Second", identity = "first" }: { width: number; text?: string; identity?: string }) {
  const [scroll, setScroll] = useState<HTMLDivElement | null>(null);
  const reader = useReaderDocument(identity, scroll);
  return <section className="pwa-tool-reader" aria-label="Split reader" style={{ width, height: 420 }}>
    <header className="pwa-topbar pwa-tool-reader-header"><h2 className="pwa-tool-reader-title">Document</h2>{reader.actions}</header>
    <div className="pwa-tool-reader-body">
      <div className="pwa-tool-reader-scroll" ref={setScroll}><ReaderDocument key={identity} text={text} markdown {...reader.props} /></div>
    </div>
  </section>;
}

const toggle = () => page.getByRole("button", { name: "Contents", exact: true });
const navigation = () => page.getByRole("navigation", { name: "Contents" });
const reader = () => document.querySelector<HTMLElement>(".pwa-tool-reader")!;

test("760 usable pixels enables the side layout; a changing right safe area counts only once", async () => {
  const screen = await renderPwa(<SplitDocument width={759} />);
  try {
    await expect.element(toggle()).toHaveAttribute("aria-expanded", "false");
    const scroll = reader().querySelector<HTMLElement>(".pwa-tool-reader-scroll")!;
    await toggle().click();
    await expect.element(navigation()).toHaveAttribute("data-layout", "popover");
    expect(scroll.clientWidth).toBe(scroll.parentElement!.clientWidth);
    reader().style.width = "760px";
    await expect.element(navigation()).toHaveAttribute("data-layout", "side");
    expect(scroll.clientWidth).toBeLessThan(scroll.parentElement!.clientWidth);
    reader().style.setProperty("--pwa-safe-right", "40px");
    await expect.element(navigation()).not.toBeInTheDocument();
    expect(scroll.clientWidth).toBe(scroll.parentElement!.clientWidth);
    reader().style.width = "800px";
    await expect.element(navigation()).toHaveAttribute("data-layout", "side");
    expect(localStorage.getItem(preferenceKey)).toBeNull();
  } finally { await screen.unmount(); }
});

test("mobile always uses a closed popover, even when 760px fit; crossing to desktop restores side mode", async () => {
  await page.viewport(767, 740);
  localStorage.setItem(preferenceKey, "open");
  const screen = await renderPwa(<SplitDocument width={760} />);
  try {
    await expect.element(toggle()).toHaveAttribute("aria-expanded", "false");
    await toggle().click();
    await expect.element(navigation()).toHaveAttribute("data-layout", "popover");
    await page.viewport(768, 740);
    await expect.element(navigation()).toHaveAttribute("data-layout", "side");
    await page.viewport(767, 740);
    await expect.element(navigation()).not.toBeInTheDocument();
    expect(localStorage.getItem(preferenceKey)).toBe("open");
  } finally { await screen.unmount(); }
});

test.each(["closed", "open"])("only side mode saves a choice (%s), independent of transient popovers", async preference => {
  const screen = await renderPwa(<SplitDocument width={800} />);
  try {
    await expect.element(toggle()).toHaveAttribute("aria-expanded", "true");
    await toggle().click();
    if (preference === "open") await toggle().click();
    expect(localStorage.getItem(preferenceKey)).toBe(preference);
    reader().style.width = "680px";
    await expect.element(toggle()).toHaveAttribute("aria-expanded", "false");
    await toggle().click();
    await expect.element(navigation()).toHaveAttribute("data-layout", "popover");
    await toggle().click();
    expect(localStorage.getItem(preferenceKey)).toBe(preference);
  } finally { await screen.unmount(); }
  const reopened = await renderPwa(<SplitDocument width={760} />);
  try {
    await expect.element(toggle()).toHaveAttribute("aria-expanded", String(preference === "open"));
  } finally { await reopened.unmount(); }
});

test("source switches and item changes reset only the temporary popover", async () => {
  function Harness() {
    const [identity, setIdentity] = useState("one");
    return <><button onClick={() => setIdentity("two")}>Next document</button><SplitDocument identity={identity} width={680} /></>;
  }
  const screen = await renderPwa(<Harness />);
  try {
    await toggle().click();
    await expect.element(navigation()).toBeVisible();
    // 键盘换项，不触发点外关闭。
    (screen.getByRole("button", { name: "Next document" }).element() as HTMLButtonElement).click();
    await expect.element(navigation()).not.toBeInTheDocument();
    await toggle().click();
    const source = screen.getByRole("button", { name: "Source", exact: true });
    (source.element() as HTMLButtonElement).click();
    await expect.element(toggle()).not.toBeInTheDocument();
    await source.click();
    await expect.element(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(localStorage.getItem(preferenceKey)).toBeNull();
  } finally { await screen.unmount(); }
});

test("popover follows the trigger during resizing and clamps to safe edges and short heights", async () => {
  const screen = await renderPwa(<SplitDocument width={680} text={"## Chapter\n\n".repeat(30)} />);
  try {
    reader().style.setProperty("--pwa-safe-left", "24px");
    reader().style.setProperty("--pwa-safe-right", "32px");
    reader().style.setProperty("--pwa-safe-bottom", "20px");
    reader().style.height = "240px";
    const header = reader().querySelector("header")!;
    header.style.paddingRight = "96px";
    await toggle().click();
    await expect.poll(() => getComputedStyle(navigation().element()).opacity).toBe("1");
    const nav = navigation().element();
    const body = reader().querySelector(".pwa-tool-reader-body")!;
    expect(getComputedStyle(body).isolation).toBe("isolate");
    expect(getComputedStyle(nav).zIndex).toBe("2");
    expect(nav.getBoundingClientRect().right).toBeCloseTo(toggle().element().getBoundingClientRect().right, 0);
    expect(nav.getBoundingClientRect().bottom).toBeLessThanOrEqual(body.getBoundingClientRect().bottom - 20);
    header.style.paddingRight = "48px";
    reader().style.width = "560px";
    await expect.poll(() => nav.getBoundingClientRect().right).toBeCloseTo(toggle().element().getBoundingClientRect().right, 0);
    reader().style.width = "320px";
    await expect.poll(() => nav.getBoundingClientRect().left).toBeGreaterThanOrEqual(body.getBoundingClientRect().left + 24);
    expect(nav.getBoundingClientRect().right).toBeLessThanOrEqual(body.getBoundingClientRect().right - 32);
  } finally { await screen.unmount(); }
});

test("mouse and pen close the popover without swallowing a link or reclaiming external focus", async () => {
  const screen = await renderPwa(<><button>External</button><SplitDocument width={700} text={"[Example](https://example.test)\n\n# First\n\n## Second"} /></>);
  try {
    const link = screen.getByRole("link", { name: "Example" }).element();
    const click = vi.fn((event: Event) => event.preventDefault());
    link.addEventListener("click", click);
    await toggle().click();
    await expect.element(navigation()).toBeVisible();
    await userEvent.click(link);
    expect(click).toHaveBeenCalledOnce();
    await expect.element(navigation()).not.toBeInTheDocument();
    expect(link).toHaveFocus();
    await toggle().click();
    await expect.element(navigation()).toBeVisible();
    const external = screen.getByRole("button", { name: "External" }).element() as HTMLButtonElement;
    external.focus();
    pointer(link, "pointerdown", 0, 0, { pointerType: "pen" });
    await expect.element(navigation()).not.toBeInTheDocument();
    expect(external).toHaveFocus();
    expect(link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))).toBe(false);
    expect(click).toHaveBeenCalledTimes(2);
  } finally { await screen.unmount(); }
});

test("outside touch dismisses once without activating the source toggle", async () => {
  const screen = await renderPwa(<SplitDocument width={680} />);
  try {
    await enableTouch();
    await touchTap(touchOrigin(toggle().element()));
    await expect.element(navigation()).toBeVisible();
    const source = screen.getByRole("button", { name: "Source", exact: true });
    await touchTap(touchOrigin(source.element()));
    await expect.element(navigation()).not.toBeInTheDocument();
    expect(source.element()).toHaveAttribute("aria-pressed", "false");
    await touchTap(touchOrigin(source.element()));
    await expect.element(source).toHaveAttribute("aria-pressed", "true");
  } finally { await screen.unmount(); }
});

test("duplicate chapter labels jump to separate rendered headings without closing the side TOC", async () => {
  const paragraph = "Paragraph content. ".repeat(100);
  const text = `# Same\n\n${paragraph}\n\n## Same\n\n${paragraph}\n\n### Near the end\n\n### Last`;
  const screen = await renderPwa(<SplitDocument width={760} text={text} />);
  try {
    const navigation = screen.getByRole("navigation", { name: "Contents" });
    const entries = navigation.getByRole("button", { name: "Same", exact: true });
    await expect.element(entries.nth(0)).toHaveAttribute("aria-current", "location");
    const scroll = document.querySelector<HTMLElement>(".pwa-tool-reader-scroll")!;
    const relativeTop = (level: string) => scroll.querySelector(level)!.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    await entries.nth(1).click();
    await expect.poll(() => Math.abs(relativeTop("h2"))).toBeLessThanOrEqual(1);
    await expect.element(entries.nth(1)).toHaveAttribute("aria-current", "location");
    expect(relativeTop("h1")).toBeLessThan(0);
    await entries.nth(0).click();
    await expect.poll(() => Math.abs(relativeTop("h1"))).toBeLessThanOrEqual(1);
    await expect.element(entries.nth(0)).toHaveAttribute("aria-current", "location");
    const nearEnd = navigation.getByRole("button", { name: "Near the end", exact: true });
    await nearEnd.click();
    await expect.poll(() => scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop).toBeLessThanOrEqual(1);
    await expect.element(nearEnd).toHaveAttribute("aria-current", "location");
    await expect.element(navigation).toBeVisible();
    const items = navigation.getByRole("button").elements();
    const indentation = items.map(item => Number.parseFloat(getComputedStyle(item).paddingInlineStart));
    expect(indentation[1]).toBeGreaterThan(indentation[0]);
    expect(indentation[2]).toBeGreaterThan(indentation[1]);
  } finally { await screen.unmount(); }
});
