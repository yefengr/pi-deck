import { useState } from "react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { renderPwa } from "@/test/browser/render";
import type { DocumentHeading } from "./file-text-content";
import { ReaderDocument } from "./reader-document";
import { ReaderToc } from "./reader-toc";
import "./tool-reader.css";

const preferenceKey = "pi-deck-reader-toc";
beforeEach(() => localStorage.removeItem(preferenceKey));
afterEach(() => localStorage.removeItem(preferenceKey));

function SplitDocument({ width, text = "# First\n\n## Second" }: { width: number; text?: string }) {
  const [scroll, setScroll] = useState<HTMLDivElement | null>(null);
  const [headings, setHeadings] = useState<readonly DocumentHeading[]>([]);
  const [preview, setPreview] = useState(false);
  return <section className="pwa-tool-reader" aria-label="Split reader" style={{ width, height: 420 }}>
    <header className="pwa-topbar pwa-tool-reader-header">Document {preview ? <ReaderToc headings={headings} scroll={scroll} /> : null}</header>
    <div className="pwa-tool-reader-body">
      <div className="pwa-tool-reader-scroll" ref={setScroll}><ReaderDocument text={text} markdown onHeadings={setHeadings} onPreviewChange={setPreview} /></div>
    </div>
  </section>;
}

test("default follows the opening width, but an open directory changes orientation at 540px", async () => {
  const screen = await renderPwa(<SplitDocument width={639} />);
  try {
    const button = screen.getByRole("button", { name: "Contents", exact: true });
    const navigation = screen.getByRole("navigation", { name: "Contents" });
    const reader = screen.getByRole("region", { name: "Split reader" });
    await expect.element(button).toHaveAttribute("aria-expanded", "false");
    const resize = (width: number) => { (reader.element() as HTMLElement).style.width = `${width}px`; };
    resize(700);
    await expect.element(navigation).not.toBeInTheDocument();
    await button.click();
    await expect.element(navigation).toHaveAttribute("data-layout", "side");
    const scroll = reader.element().querySelector<HTMLElement>(".pwa-tool-reader-scroll")!;
    expect(scroll.clientWidth).toBeLessThan(scroll.parentElement!.clientWidth);
    resize(539);
    await expect.element(navigation).toHaveAttribute("data-layout", "strip");
    expect(scroll.clientWidth).toBe(scroll.parentElement!.clientWidth);
    resize(540);
    await expect.element(navigation).toHaveAttribute("data-layout", "side");
    expect(scroll.clientWidth).toBeLessThan(scroll.parentElement!.clientWidth);
  } finally {
    await screen.unmount();
  }
});

test("opening at 640px defaults to expanded and survives a round trip through source", async () => {
  const screen = await renderPwa(<SplitDocument width={640} />);
  try {
    const navigation = screen.getByRole("navigation", { name: "Contents" });
    await expect.element(navigation).toHaveAttribute("data-layout", "side");
    await screen.getByRole("button", { name: "Source", exact: true }).click();
    await expect.element(navigation).not.toBeInTheDocument();
    (screen.getByRole("region", { name: "Split reader" }).element() as HTMLElement).style.width = "380px";
    await screen.getByRole("button", { name: "Preview", exact: true }).click();
    await expect.element(navigation).toHaveAttribute("data-layout", "strip");
    expect(localStorage.getItem(preferenceKey)).toBeNull();
  } finally {
    await screen.unmount();
  }
});

test.each([{ first: 660, next: 680 }, { first: 500, next: 480 }])("manual choice overrides width on a fresh reader ($first → $next)", async ({ first, next }) => {
  const wasOpen = first >= 640;
  const screen = await renderPwa(<SplitDocument width={first} />);
  const button = screen.getByRole("button", { name: "Contents", exact: true });
  try {
    await expect.element(button).toHaveAttribute("aria-expanded", String(wasOpen));
    await button.click();
    await expect.element(button).toHaveAttribute("aria-expanded", String(!wasOpen));
  } finally {
    await screen.unmount();
  }
  const reopened = await renderPwa(<SplitDocument width={next} />);
  try {
    await expect.element(reopened.getByRole("button", { name: "Contents", exact: true })).toHaveAttribute("aria-expanded", String(!wasOpen));
    const navigation = reopened.getByRole("navigation", { name: "Contents" });
    if (wasOpen) await expect.element(navigation).not.toBeInTheDocument();
    else await expect.element(navigation).toHaveAttribute("data-layout", "strip");
  } finally {
    await reopened.unmount();
  }
});

test("duplicate chapter labels jump to separate rendered headings without closing the TOC", async () => {
  const paragraph = "Paragraph content. ".repeat(100);
  const text = `# Same\n\n${paragraph}\n\n## Same\n\n${paragraph}\n\n### Near the end\n\n### Last`;
  const screen = await renderPwa(<SplitDocument width={680} text={text} />);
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
  } finally {
    await screen.unmount();
  }
});
