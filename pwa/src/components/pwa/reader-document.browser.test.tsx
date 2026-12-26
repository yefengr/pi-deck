import { useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { renderPwa } from "@/test/browser/render";
import { enableTouch, resetTouch, touchDrag, touchOrigin, touchTap } from "@/test/browser/swipe";
import { resetTextSizeStateForTest, setTextSize, TEXT_SIZE_STORAGE_KEY } from "@/lib/ui/text-size";
import { FileTextContent, type DocumentHeading } from "./file-text-content";
import { ReaderDocument, useReaderDocument, type ReaderDocumentProps } from "./reader-document";
import { ReaderToc } from "./reader-toc";
import { ReaderShell } from "./reader-shell";
import { MarkdownContent } from "./timeline-content";
import "./published-files.css";

const markdown = '# Same\n\n## Same\n\n```md\n# fake\n```\n\nSetext\n---\n\n### **Strong** `code` [link](https://example.test)\n\n#### excluded';
const tocPreferenceKey = "pi-deck-reader-toc";
afterEach(() => localStorage.removeItem(tocPreferenceKey));

test("rendered heading descriptors match actual targets, including duplicates and setext headings", async () => {
  const onHeadings = vi.fn();
  const screen = await renderPwa(<FileTextContent text={markdown} markdown onHeadings={onHeadings} />);
  await expect.poll(() => onHeadings.mock.lastCall?.[0]?.length).toBe(4);
  const headings = onHeadings.mock.lastCall![0] as DocumentHeading[];
  expect(headings.map(heading => [heading.level, heading.text])).toEqual([[1, "Same"], [2, "Same"], [2, "Setext"], [3, "Strong code link"]]);
  expect(new Set(headings.map(heading => heading.id)).size).toBe(4);
  for (const heading of headings) expect(document.getElementById(heading.id)?.textContent).toBe(heading.text);
  await screen.unmount();
});

function ControlledDocument(props: ReaderDocumentProps) {
  const reader = useReaderDocument("fixture", null);
  return <><header>{reader.actions}</header><ReaderDocument {...reader.props} {...props} /></>;
}

const frontmatter = '---\nname: example-skill\ndescription: |\n  # literal metadata\n  ![private](https://remote.test/private.png)\n---';

test.each([320, 1280])("frontmatter stays literal, out of the TOC, and lossless in source and code copy at width %s", async width => {
  await page.viewport(width, 740);
  const text = `${frontmatter}\n\n# Body\n\n## Next`;
  const onHeadings = vi.fn();
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const screen = await renderPwa(<div style={{ width: width === 320 ? "288px" : "680px" }}><ControlledDocument text={text} markdown startLine={1} onHeadings={onHeadings} /></div>);
  try {
    await expect.poll(() => onHeadings.mock.lastCall?.[0]?.map((heading: DocumentHeading) => heading.text)).toEqual(["Body", "Next"]);
    const content = document.querySelector<HTMLElement>(".pwa-file-markdown")!;
    const code = content.querySelector<HTMLElement>(".pwa-code-block pre code")!;
    expect(code.textContent).toBe(frontmatter);
    expect(content.querySelector("hr, img")).toBeNull();
    expect(content.scrollWidth).toBe(content.clientWidth);
    expect(Number.parseFloat(getComputedStyle(code).fontSize)).toBeLessThan(Number.parseFloat(getComputedStyle(content.querySelector("h1")!).fontSize));
    await screen.getByRole("button", { name: "Copy code", exact: true }).click();
    expect(copy).toHaveBeenLastCalledWith(frontmatter);
    expect(screen.getByRole("button", { name: "Copy content", exact: true }).query()).toBeNull();
    await screen.getByRole("button", { name: "Source", exact: true }).click();
    expect([...document.querySelectorAll(".pwa-reader-source-text")].map(line => line.textContent).join("\n")).toBe(text);
    await expect.poll(() => onHeadings.mock.lastCall?.[0]).toEqual([]);
  } finally {
    copy.mockRestore();
    await screen.unmount();
    await page.viewport(1280, 900);
  }
});

test.each([
  { startLine: 1, allowFrontmatter: true, recognized: true },
  { startLine: 41, allowFrontmatter: true, recognized: false },
  { startLine: undefined, allowFrontmatter: false, recognized: false },
])("partial preview recognizes metadata only at a confirmed file beginning: %j", async ({ startLine, allowFrontmatter, recognized }) => {
  const text = "---\nname: example-skill\ndescription: metadata\n---\n\n# Body";
  const screen = await renderPwa(<ControlledDocument text={text} markdown partial startLine={startLine} allowFrontmatter={allowFrontmatter} />);
  try {
    await screen.getByRole("button", { name: "Source", exact: true }).click();
    expect(document.querySelector(".pwa-code-language")?.textContent === "yaml").toBe(recognized);
    expect(document.querySelector(".pwa-file-markdown hr") !== null).toBe(!recognized);
    expect(document.querySelector(".pwa-file-markdown h1")?.textContent).toBe("Body");
  } finally {
    await screen.unmount();
  }
});

test("partial Markdown starts in source, preserves file line numbers, and exposes no whole-file copy", async () => {
  const text = '# Title\n\n## Next\n';
  const onHeadings = vi.fn();
  const preview = vi.fn();
  const screen = await renderPwa(<ControlledDocument text={text} markdown partial startLine={41} onHeadings={onHeadings} onPreviewChange={preview} />);
  await expect.element(screen.getByRole("button", { name: "Source", exact: true })).toHaveAttribute("aria-pressed", "true");
  expect([...document.querySelectorAll(".pwa-reader-line-number")].map(element => element.textContent)).toEqual(["41", "42", "43"]);
  expect(document.querySelector(".pwa-file-markdown")).toBeNull();
  expect(screen.getByRole("button", { name: "Copy content", exact: true }).query()).toBeNull();
  await screen.getByRole("button", { name: "Source", exact: true }).click();
  await expect.poll(() => onHeadings.mock.lastCall?.[0]?.length).toBe(2);
  expect(preview).toHaveBeenLastCalledWith(true);
  await screen.getByRole("button", { name: "Source", exact: true }).click();
  await expect.poll(() => onHeadings.mock.lastCall?.[0]).toEqual([]);
  expect(preview).toHaveBeenLastCalledWith(false);
  await screen.unmount();
});

test("source without a reliable starting line never fabricates line numbers", async () => {
  const screen = await renderPwa(<ReaderDocument text="<svg onload='bad'>" markdown={false} />);
  expect(document.querySelector(".pwa-reader-line-number")).toBeNull();
  expect(document.querySelector(".pwa-file-plain")?.textContent).toBe("<svg onload='bad'>");
  expect(document.querySelector("svg[onload]")).toBeNull();
  await screen.unmount();
});

test.each(["standard", "large", "xlarge"] as const)("a single header toggle controls the document without a second toolbar at %s text size", async size => {
  setTextSize(size);
  const screen = await renderPwa(<div style={{ width: "288px" }}><ControlledDocument text="# Title" markdown sourceLabel="Written content" /></div>);
  try {
    const label = document.querySelector<HTMLElement>(".pwa-reader-meta-line")!;
    const toggle = screen.getByRole("button", { name: "Source", exact: true });
    const source = toggle.element();
    expect(label.textContent).toBe("Written content · Markdown");
    expect(document.querySelector(".pwa-reader-document-toolbar, .pwa-reader-document button")).toBeNull();
    expect(source.closest("header")).not.toBeNull();
    expect(source).toHaveAttribute("aria-pressed", "false");
    expect(source).toHaveAttribute("title", "Show Markdown source");
    expect(source.querySelector("svg")).toHaveAttribute("width", "20");
    for (const width of [288, 680]) {
      label.parentElement!.parentElement!.style.width = `${width}px`;
      expect(label.scrollWidth).toBe(label.clientWidth);
      expect(Math.round(source.getBoundingClientRect().width)).toBeGreaterThanOrEqual(44);
      expect(Math.round(source.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    }
    expect(label.parentElement).toHaveAttribute("data-reader-preview", "true");
    await toggle.click();
    expect(source).toHaveAttribute("aria-pressed", "true");
    expect(source).toHaveAttribute("title", "Show Markdown preview");
    expect(label.parentElement).not.toHaveAttribute("data-reader-preview");
    expect(document.querySelector(".pwa-file-plain")?.textContent).toBe("# Title");
  } finally {
    await screen.unmount();
    localStorage.removeItem(TEXT_SIZE_STORAGE_KEY);
    resetTextSizeStateForTest();
  }
});

test.each([320, 1280])("file metadata leads the scrollable document without a toolbar at width %s", async width => {
  await page.viewport(width, 740);
  const screen = await renderPwa(<div style={{ width: width === 320 ? "288px" : "680px" }}><ReaderDocument text="# Title" markdown fileInfo="Markdown · 3 KiB" /></div>);
  try {
    const info = document.querySelector<HTMLElement>(".pwa-reader-document > .pwa-reader-meta-line.pwa-reader-file-info")!;
    const content = document.querySelector<HTMLElement>(".pwa-file-markdown")!;
    expect(info.textContent).toBe("Markdown · 3 KiB");
    expect(document.querySelector(".pwa-reader-document-toolbar")).toBeNull();
    expect(Math.round(content.getBoundingClientRect().top - info.getBoundingClientRect().bottom)).toBe(16);
    expect(Number.parseFloat(getComputedStyle(info).borderBottomWidth)).toBe(0);
    expect(info.scrollWidth).toBe(info.clientWidth);
  } finally {
    await screen.unmount();
    await page.viewport(1280, 900);
  }
});

test.each([288, 680])("document Markdown opens up section and embedded block spacing without changing chat at %ipx", async width => {
  const text = ["# Title", "Opening paragraph", "# Section", "Section paragraph", "## Topic", "Topic paragraph",
    "### Detail", "Detail paragraph", "#### Note", "Before code", "```ts\nconst value = 1;\n```", "Between blocks",
    "| Column |\n| --- |\n| Cell |", "After table"].join("\n\n");
  const screen = await renderPwa(<div style={{ width }}><ReaderDocument text={text} markdown /><MarkdownContent text={text} /></div>);
  try {
    const reader = document.querySelector<HTMLElement>(".pwa-file-markdown")!;
    const chat = document.querySelector<HTMLElement>(".pwa-markdown:not(.pwa-file-markdown)")!;
    const gap = (before: Element, after: Element) => Math.round(after.getBoundingClientRect().top - before.getBoundingClientRect().bottom);
    for (const [body, above, below, around] of [[reader, [32, 32, 24, 24], [12, 12, 8, 8, 8], 12], [chat, [16, 16, 16, 16], [8, 8, 8, 8, 8], 8]] as const) {
      const headings = [...body.querySelectorAll(":scope > :is(h1, h2, h3, h4)")];
      expect(headings).toHaveLength(5);
      expect(getComputedStyle(headings[0]!).marginTop).toBe("0px");
      expect(headings.slice(1).map(heading => gap(heading.previousElementSibling!, heading))).toEqual(above);
      expect(headings.map(heading => gap(heading, heading.nextElementSibling!))).toEqual(below);
      const blocks = body.querySelectorAll(":scope > :is(.pwa-code-block, .pwa-markdown-table)");
      expect(blocks).toHaveLength(2);
      for (const block of blocks) {
        expect(gap(block.previousElementSibling!, block)).toBe(around);
        expect(gap(block, block.nextElementSibling!)).toBe(around);
      }
      expect(body.clientWidth).toBe(width);
      expect(body.scrollWidth).toBe(body.clientWidth);
    }
  } finally {
    await screen.unmount();
  }
});

test("document code blocks retain language and a separate original-code copy action", async () => {
  await page.viewport(320, 740);
  const code = `const value = "${"x".repeat(100)}";\n\nconsole.log(value);`;
  const text = `# Title\n\n\`\`\`typescript\n${code}\n\`\`\`\n\nInline \`value\`.`;
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const screen = await renderPwa(<div style={{ width: "288px" }}><ReaderDocument text={text} markdown /></div>);
  try {
    const block = document.querySelector<HTMLElement>(".pwa-file-markdown .pwa-code-block")!;
    expect(block.querySelector(".pwa-code-language")?.textContent).toBe("typescript");
    expect(block.querySelector("pre code")?.textContent).toBe(code);
    expect(block.querySelector(".hljs, script")).toBeNull();
    const button = screen.getByRole("button", { name: "Copy code", exact: true });
    expect(Math.round(button.element().getBoundingClientRect().width)).toBeGreaterThanOrEqual(44);
    expect(Math.round(button.element().getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    await button.click();
    expect(copy).toHaveBeenLastCalledWith(code);
    expect(screen.getByRole("button", { name: "Copy content", exact: true }).query()).toBeNull();
    const pre = block.querySelector("pre")!;
    expect(pre.scrollWidth).toBeGreaterThan(pre.clientWidth);
    expect(block.parentElement!.scrollWidth).toBe(block.parentElement!.clientWidth);
    expect(block.querySelector(".pwa-code-head")!.contains(button.element())).toBe(true);
  } finally {
    copy.mockRestore();
    await screen.unmount();
    await page.viewport(1280, 900);
  }
});

test("numbered source wraps long lines beneath the first character and keeps a fixed gutter on narrow screens", async () => {
  await page.viewport(320, 740);
  const label = "Read · L999–1000 · Only part of this document is available";
  const text = `${"x".repeat(300)}\nshort\n`;
  const screen = await renderPwa(<div style={{ width: "288px" }}><ControlledDocument text={text} markdown initialSource startLine={999} sourceLabel={label} /></div>);
  try {
    const source = document.querySelector<HTMLElement>(".pwa-reader-source")!;
    const numbers = [...source.querySelectorAll<HTMLElement>(".pwa-reader-line-number")];
    expect(numbers.map(number => number.textContent)).toEqual(["999", "1000"]);
    expect(Math.round(numbers[0].getBoundingClientRect().width)).toBe(Math.round(numbers[1].getBoundingClientRect().width));
    const firstLine = source.querySelector<HTMLElement>(".pwa-reader-source-text")!;
    const range = document.createRange();
    range.selectNodeContents(firstLine);
    const wrapped = [...range.getClientRects()];
    expect(wrapped.length).toBeGreaterThan(1);
    expect(new Set(wrapped.map(rect => Math.round(rect.left))).size).toBe(1);
    expect(Math.round(wrapped[0].left)).toBe(Math.round(firstLine.getBoundingClientRect().left));
    expect(Math.round(wrapped[1].top)).toBeGreaterThan(Math.round(wrapped[0].top));
    expect(Math.round(source.scrollWidth)).toBeLessThanOrEqual(Math.round(source.clientWidth));
    const sourceLabel = document.querySelector<HTMLElement>(".pwa-reader-meta-line")!;
    expect(sourceLabel.textContent).toBe(`${label} · Markdown`);
    expect(sourceLabel.scrollWidth).toBe(sourceLabel.clientWidth);
    expect(sourceLabel.getBoundingClientRect().bottom).toBeLessThanOrEqual(source.getBoundingClientRect().top);
    await screen.getByRole("button", { name: "Source", exact: true }).click();
    expect(document.querySelector(".pwa-reader-source-label")?.textContent).toBe(`${label} · Markdown`);
  } finally {
    await screen.unmount();
    await page.viewport(1280, 900);
  }
});

test("inline consumer callbacks settle and source switches never leave invalid TOC targets", async () => {
  const headingsChanged = vi.fn();
  const previewChanged = vi.fn();
  function Harness() {
    const [headings, setHeadings] = useState<readonly DocumentHeading[]>([]);
    const [preview, setPreview] = useState(false);
    const [revision, setRevision] = useState(0);
    return <><button onClick={() => setRevision(value => value + 1)}>Rerender parent {revision}</button>
      <output data-heading-count>{headings.length}</output>
      {preview ? <ReaderToc headings={headings} scroll={null} /> : null}
      <ControlledDocument text={"# First\n\n## Second"} markdown sourceLabel="Pending write content" onHeadings={value => { headingsChanged(value); setHeadings([...value]); }} onPreviewChange={value => { previewChanged(value); setPreview(value); }} />
    </>;
  }
  const screen = await renderPwa(<Harness />);
  await expect.poll(() => headingsChanged.mock.lastCall?.[0]).toHaveLength(2);
  await expect.element(screen.getByRole("button", { name: "Contents", exact: true })).toBeVisible();
  expect(headingsChanged).toHaveBeenCalledTimes(1);
  expect(previewChanged).toHaveBeenCalledTimes(1);
  await screen.getByRole("button", { name: "Rerender parent 0", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: "Rerender parent 1", exact: true })).toBeVisible();
  expect(headingsChanged).toHaveBeenCalledTimes(1);
  expect(previewChanged).toHaveBeenCalledTimes(1);
  await screen.getByRole("button", { name: "Source", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: "Contents", exact: true })).not.toBeInTheDocument();
  await expect.poll(() => document.querySelector("[data-heading-count]")?.textContent).toBe("0");
  expect(headingsChanged.mock.lastCall?.[0]).toEqual([]);
  expect(previewChanged).toHaveBeenLastCalledWith(false);
  await screen.getByRole("button", { name: "Source", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: "Contents", exact: true })).toBeVisible();
  expect(headingsChanged).toHaveBeenCalledTimes(3);
  expect(previewChanged).toHaveBeenCalledTimes(3);
  for (const heading of headingsChanged.mock.lastCall![0] as DocumentHeading[]) expect(document.getElementById(heading.id)?.textContent).toBe(heading.text);
  expect(document.querySelector(".pwa-reader-source-label")?.textContent).toBe("Pending write content · Markdown");
  await screen.unmount();
});

async function tocHarness(text: string, partial = false) {
  function Harness() {
    const [opened, setOpened] = useState(false);
    const [entered, setEntered] = useState(false);
    const [scroll, setScroll] = useState<HTMLDivElement | null>(null);
    const reader = useReaderDocument("fixture", scroll);
    return <><button onClick={() => setOpened(true)}>Open document</button><ReaderShell opened={opened} onClose={() => setOpened(false)} onEnterTransitionEnd={() => setEntered(true)} title="Document fixture" closeLabel="Close document" historyKey="readerDocumentTest" className="pwa-file-reader" actions={reader.actions}>
      {entered ? <div ref={setScroll} className="pwa-file-reader-scroll"><ReaderDocument text={text} markdown partial={partial} initialSource={false} {...reader.props} /></div> : null}
    </ReaderShell></>;
  }
  const screen = await renderPwa(<Harness />);
  await screen.getByRole("button", { name: "Open document" }).click();
  const dialog = screen.getByRole("dialog", { name: "Document fixture", exact: true });
  await expect.element(dialog).toBeVisible();
  await expect.poll(() => document.querySelector(".pwa-file-markdown")).not.toBeNull();
  const close = async () => {
    if (dialog.query()) await screen.getByRole("button", { name: "Close document", exact: true }).click();
    await expect.poll(() => window.history.state?.readerDocumentTest).toBeFalsy();
    await expect.element(dialog).not.toBeInTheDocument();
    await screen.unmount();
  };
  return { screen, close, dialog };
}

test("TOC needs two rendered headings and disappears in source", async () => {
  const h = await tocHarness("# One\n\n```md\n## fake\n```\n\n#### deep");
  expect(h.screen.getByRole("button", { name: "Contents", exact: true }).query()).toBeNull();
  await h.close();
  localStorage.setItem(tocPreferenceKey, "open");
  const next = await tocHarness("# One\n\n## Two");
  try {
    const trigger = next.screen.getByRole("button", { name: "Contents", exact: true });
    const navigation = next.screen.getByRole("navigation", { name: "Contents" });
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
    await trigger.click();
    await expect.element(navigation).toBeVisible();
    await next.screen.getByRole("button", { name: "Source", exact: true }).click();
    await expect.element(trigger).not.toBeInTheDocument();
    await expect.element(navigation).not.toBeInTheDocument();
    const doc = document.querySelector<HTMLElement>(".pwa-file-reader-scroll")!;
    expect(doc.clientWidth).toBe(doc.parentElement!.clientWidth);
    await next.screen.getByRole("button", { name: "Source", exact: true }).click();
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
    await expect.element(navigation).not.toBeInTheDocument();
    expect(localStorage.getItem(tocPreferenceKey)).toBe("open");
  } finally {
    await next.close();
  }
});

test.each([320, 390, 1280].flatMap(width => (["standard", "large", "xlarge"] as const).map(size => ({ width, size }))))("TOC lays out and toggles inside the drawer at $width / $size", async ({ width, size }) => {
  await page.viewport(width, 740);
  setTextSize(size);
  const h = await tocHarness("# First\n\n## Second");
  try {
    const trigger = h.screen.getByRole("button", { name: "Contents", exact: true });
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
    const button = trigger.element() as HTMLButtonElement;
    expect(Math.round(button.getBoundingClientRect().width)).toBeGreaterThanOrEqual(44);
    expect(Math.round(button.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    button.focus();
    await userEvent.keyboard("{Enter}");
    const navigation = h.dialog.getByRole("navigation", { name: "Contents" });
    await expect.element(navigation).toHaveAttribute("data-layout", "popover");
    const panel = navigation.element();
    await expect.poll(() => getComputedStyle(panel).opacity).toBe("1");
    expect(button.getAttribute("aria-controls")).toBe(panel.id);
    expect(panel.hasAttribute("data-pwa-reader-overlay")).toBe(false);
    const doc = document.querySelector<HTMLElement>(".pwa-file-reader-scroll")!;
    expect(panel.parentElement).toBe(doc.parentElement);
    expect(panel.querySelector(".pwa-reader-toc-head")?.textContent).toBe("Contents");
    const item = panel.querySelector<HTMLElement>(".pwa-reader-toc-item")!;
    expect(getComputedStyle(item).fontSize).toBe(getComputedStyle(panel).getPropertyValue("--pwa-text-body").trim());
    expect(Math.round(Number.parseFloat(getComputedStyle(item).lineHeight))).toBe(Math.round(Number.parseFloat(getComputedStyle(item).fontSize) * 1.4));
    expect(Math.round(item.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    const navRect = panel.getBoundingClientRect();
    const docRect = doc.getBoundingClientRect();
    expect(doc.clientWidth).toBe(doc.parentElement!.clientWidth);
    expect(navRect.left).toBeGreaterThanOrEqual(docRect.left + 8);
    expect(navRect.right).toBeLessThanOrEqual(docRect.right - 8);
    expect(Math.round(navRect.top)).toBe(Math.round(docRect.top));
    expect(item).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(navigation).not.toBeInTheDocument();
    expect(document.activeElement).toBe(button);
    await expect.element(h.dialog).toBeVisible();
  } finally {
    await h.close();
    localStorage.removeItem(TEXT_SIZE_STORAGE_KEY);
    resetTextSizeStateForTest();
    await page.viewport(1280, 900);
  }
});

test.each(["Back", "Escape"])("%s obeys reader history and the local popover's Escape priority", async action => {
  localStorage.setItem(tocPreferenceKey, "open");
  const h = await tocHarness("# First\n\n## Second");
  try {
    const trigger = h.dialog.getByRole("button", { name: "Contents", exact: true });
    await trigger.click();
    const chapter = h.dialog.getByRole("button", { name: "Second", exact: true });
    await expect.element(chapter).toBeVisible();
    (chapter.element() as HTMLButtonElement).focus();
    expect(history.state?.readerDocumentTest).toBeTruthy();
    if (action === "Back") window.history.back();
    else {
      chapter.element().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, isComposing: true }));
      await expect.element(chapter).toBeVisible();
      await userEvent.keyboard("{Escape}");
      await expect.element(trigger).toHaveFocus();
      await expect.element(chapter).not.toBeInTheDocument();
      expect(history.state?.readerDocumentTest).toBeTruthy();
      await userEvent.keyboard("{Escape}");
    }
    await expect.element(h.dialog).not.toBeInTheDocument();
    await expect.poll(() => history.state?.readerDocumentTest).toBeFalsy();
    expect(localStorage.getItem(tocPreferenceKey)).toBe("open");
  } finally {
    await h.close();
  }
});

const longTitle = "A long chapter title with enough words to wrap over multiple lines on a narrow phone viewport";
const longDocument = Array.from({ length: 36 }, (_, index) => `## Chapter ${index} ${longTitle}\n\n${"Paragraph content. ".repeat(30)}`).join("\n\n");

test.each([390, 1280])("popover reveals the current chapter and closes on selection without scrolling the page at width %s", async width => {
  await page.viewport(width, 740);
  localStorage.setItem(tocPreferenceKey, "open");
  const h = await tocHarness(longDocument, true);
  const url = location.href;
  const state = history.state;
  const historyLength = history.length;
  const backgroundY = window.scrollY;
  try {
    const trigger = h.dialog.getByRole("button", { name: "Contents", exact: true });
    await trigger.click();
    const navigation = h.dialog.getByRole("navigation", { name: "Contents" });
    await expect.element(navigation).toBeVisible();
    await expect.poll(() => getComputedStyle(navigation.element()).opacity).toBe("1");
    const list = navigation.element().querySelector<HTMLElement>(".pwa-reader-toc-scroll")!;
    expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
    expect(list.scrollWidth).toBe(list.clientWidth);
    expect(navigation.element().querySelector(".pwa-reader-toc-notice")?.textContent).toContain("preview");
    const scroll = document.querySelector<HTMLElement>(".pwa-file-reader-scroll")!;
    const initial = navigation.getByRole("button", { name: `Chapter 0 ${longTitle}`, exact: true });
    await expect.element(initial).toHaveAttribute("aria-current", "location");
    const heading = (index: number) => scroll.querySelectorAll("h2")[index];
    const chapter = (index: number) => navigation.getByRole("button", { name: `Chapter ${index} ${longTitle}`, exact: true });
    // 正文独立滚动时，远处的当前章节应自动滚进目录视野。
    scroll.scrollTop += heading(18).getBoundingClientRect().top - scroll.getBoundingClientRect().top + 1;
    await expect.element(chapter(18)).toHaveAttribute("aria-current", "location");
    const bounds = list.getBoundingClientRect();
    const item = chapter(18).element().getBoundingClientRect();
    expect(Math.round(item.top)).toBeGreaterThanOrEqual(Math.round(bounds.top));
    expect(Math.round(item.bottom)).toBeLessThanOrEqual(Math.round(bounds.bottom));
    await chapter(22).click();
    await expect.poll(() => Math.abs(heading(22).getBoundingClientRect().top - scroll.getBoundingClientRect().top)).toBeLessThanOrEqual(1);
    await expect.element(navigation).not.toBeInTheDocument();
    await expect.element(trigger).toHaveFocus();
    await trigger.click();
    await expect.element(chapter(22)).toHaveAttribute("aria-current", "location");
    await expect.element(chapter(22)).toHaveFocus();
    await trigger.click();
    expect(location.href).toBe(url);
    expect(history.state).toEqual(state);
    expect(history.length).toBe(historyLength);
    expect(window.scrollY).toBe(backgroundY);
  } finally {
    await h.close();
    await page.viewport(1280, 900);
  }
});

test("mobile TOC scrolls vertically; neither an inner swipe nor a dismissing outer swipe drags the drawer", async () => {
  await page.viewport(390, 740);
  localStorage.setItem(tocPreferenceKey, "open");
  const h = await tocHarness(longDocument);
  try {
    const navigation = h.dialog.getByRole("navigation", { name: "Contents" });
    await enableTouch();
    const trigger = h.dialog.getByRole("button", { name: "Contents", exact: true });
    await touchTap(touchOrigin(trigger.element()));
    await expect.element(navigation).toHaveAttribute("data-layout", "popover");
    await expect.poll(() => getComputedStyle(navigation.element()).opacity).toBe("1");
    const list = navigation.element().querySelector<HTMLElement>(".pwa-reader-toc-scroll")!;
    const scroll = document.querySelector<HTMLElement>(".pwa-file-reader-scroll")!;
    await touchDrag(touchOrigin(list, 100, 300), 0, -190);
    await expect.poll(() => list.scrollTop).toBeGreaterThan(30);
    await touchDrag(touchOrigin(list, 30), 240, 0);
    await expect.element(navigation).toBeVisible();
    await touchDrag(touchOrigin(scroll, 55, 580), 260, 0);
    await expect.element(navigation).not.toBeInTheDocument();
    await expect.element(h.dialog).toBeVisible();
    expect(h.dialog.element().hasAttribute("data-pwa-dragging")).toBe(false);
    expect(scroll.scrollTop).toBe(0);
  } finally {
    await resetTouch();
    await h.close();
    await page.viewport(1280, 900);
  }
});
