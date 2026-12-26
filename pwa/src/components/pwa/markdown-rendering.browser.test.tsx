import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setLanguagePreference } from "@/lib/i18n";
import { renderPwa } from "@/test/browser/render";
import { PwaUiProvider } from "./pwa-ui-provider";
import { MarkdownContent } from "./timeline-content";
import { FileReferenceActions } from "./file-reference";
import { PublishedFilesProvider, type PublishedFilesView } from "./published-files-context";

const markdownProbe = vi.hoisted(() => ({ parse: vi.fn() }));
const copyProbe = vi.hoisted(() => ({ render: vi.fn() }));

// 用真实 Markdown 组件做探针，只统计解析次数，不改 DOM 与样式。
vi.mock("react-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-markdown")>();
  const Markdown = actual.default;
  function CountingMarkdown(props: Parameters<typeof Markdown>[0]) {
    markdownProbe.parse();
    return <Markdown {...props} />;
  }
  return { ...actual, default: CountingMarkdown };
});

// CopyButton 只在 CodeBlock 重新渲染时重新执行，用真实组件计数避免把高亮缓存当渲染证据。
vi.mock("./copy-button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./copy-button")>();
  const ActualCopyButton = actual.CopyButton;
  function CountingCopyButton(props: Parameters<typeof ActualCopyButton>[0]) {
    copyProbe.render();
    return <ActualCopyButton {...props} />;
  }
  return { ...actual, CopyButton: CountingCopyButton };
});

const paragraphs = Array.from({ length: 8 }, (_, index) => `Historical paragraph ${index} with **markdown** content.`);

function Transcript({ tail }: { tail: string }) {
  return <div>
    {paragraphs.map(text => <MarkdownContent key={text} text={text} />)}
    <MarkdownContent text={tail} />
  </div>;
}

function transcript(tail: string) {
  return <PwaUiProvider><div className="pwa-root"><Transcript tail={tail} /></div></PwaUiProvider>;
}

function rows(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(".pwa-markdown")];
}

beforeEach(() => { setLanguagePreference("en"); markdownProbe.parse.mockClear(); copyProbe.render.mockClear(); });
afterEach(() => { setLanguagePreference("system"); });

const code = 'const panel = { connected: false };\nconsole.log(panel);';
async function renderCodeCopy() {
  const screen = await renderPwa(<MarkdownContent text={`\`\`\`ts\n${code}\n\`\`\``} />);
  return screen.getByRole("button", { name: "Copy code", exact: true });
}

test("code copy waits for confirmation and clears success on a rejected write", async () => {
  const copy = await renderCodeCopy();
  let finish!: () => void;
  const clipboard = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  try {
    await copy.click();
    expect(clipboard).toHaveBeenCalledExactlyOnceWith(code);
    expect(copy.element().querySelector("[data-copied]")).toBeNull();
    finish();
    await expect.poll(() => copy.element().querySelector("[data-copied]")).not.toBeNull();
    clipboard.mockRejectedValueOnce(new Error("Denied"));
    await copy.click();
    await expect.poll(() => document.querySelector(".pwa-copy-error")).not.toBeNull();
    expect(copy.element().querySelector("[data-copied]")).toBeNull();
  } finally { clipboard.mockRestore(); }
});

test("code copy feedback matches the native clipboard outcome", async () => {
  const copy = await renderCodeCopy();
  const clipboard = vi.spyOn(navigator.clipboard, "writeText");
  try {
    await copy.click();
    expect(clipboard).toHaveBeenCalledExactlyOnceWith(code);
    const succeeded = await clipboard.mock.results[0].value.then(() => true, () => false);
    await expect.poll(() => copy.element().querySelector("[data-copied]") !== null).toBe(succeeded);
    if (!succeeded) await expect.poll(() => document.querySelector(".pwa-copy-error")).not.toBeNull();
  } finally { clipboard.mockRestore(); }
});

test("advancing the tail parses one markdown message and keeps the others mounted", async () => {
  const screen = await renderPwa(<Transcript tail="Streaming tail" />);
  await expect.poll(() => rows().length).toBe(paragraphs.length + 1);
  const initial = rows();
  const before = markdownProbe.parse.mock.calls.length;

  await screen.rerender(transcript("Streaming tail **updated**"));
  await expect.poll(() => initial.at(-1)!.querySelector("strong")?.textContent).toBe("updated");

  expect(markdownProbe.parse.mock.calls.length - before).toBe(1);
  const next = rows();
  for (let index = 0; index < paragraphs.length; index += 1) expect(next[index]).toBe(initial[index]);
});

test("re-rendering unchanged text does not parse markdown again", async () => {
  const screen = await renderPwa(<Transcript tail="Stable tail" />);
  await expect.poll(() => rows().length).toBe(paragraphs.length + 1);
  const initial = rows();
  const before = markdownProbe.parse.mock.calls.length;

  await screen.rerender(transcript("Stable tail"));

  expect(markdownProbe.parse.mock.calls.length - before).toBe(0);
  const next = rows();
  expect(next.length).toBe(initial.length);
  next.forEach((row, index) => expect(row).toBe(initial[index]));
});

test("appending prose after a closed fence does not re-render the code block", async () => {
  const code = "```ts\nconst answer = 42;\n```";
  const screen = await renderPwa(<MarkdownContent text={code} />);
  await expect.poll(() => document.querySelector(".pwa-code-copy")).not.toBeNull();
  const block = document.querySelector(".pwa-code-block");
  const renders = copyProbe.render.mock.calls.length;
  expect(renders).toBeGreaterThan(0);

  await screen.rerender(<PwaUiProvider><div className="pwa-root"><MarkdownContent text={`${code}\n\nAfter the fence`} /></div></PwaUiProvider>);
  await expect.poll(() => document.querySelector(".pwa-markdown")?.textContent).toContain("After the fence");

  expect(copyProbe.render.mock.calls.length).toBe(renders);
  expect(document.querySelector(".pwa-code-block")).toBe(block);
});

test("changing code text or language still updates the code block", async () => {
  const screen = await renderPwa(<MarkdownContent text={"```ts\nconst answer = 1;\n```"} />);
  await expect.poll(() => document.querySelector(".pwa-code-language")?.textContent).toBe("ts");
  const renders = copyProbe.render.mock.calls.length;

  await screen.rerender(<PwaUiProvider><div className="pwa-root"><MarkdownContent text={"```js\nconst answer = 2;\n```"} /></div></PwaUiProvider>);
  await expect.poll(() => document.querySelector(".pwa-code-language")?.textContent).toBe("js");
  await expect.poll(() => document.querySelector(".pwa-code-block code")?.textContent).toContain("const answer = 2;");
  expect(copyProbe.render.mock.calls.length).toBeGreaterThan(renders);
});

test("assistant links use Markdown node positions across chunks, tables, CRLF and UTF-16", async () => {
  const text = ["说明 😀 [首项](./README.md)", "", "```sh", "[命令](./README.md)", "```", "", "| 链接 |", "| --- |", "| 😀 [报告](<docs/中文 报告.md>) |", "", "[首项](./README.md) · [官网](https://example.com) · [目录](#section) · `./README.md`"].join("\r\n");
  const refreshReference = vi.fn<NonNullable<PublishedFilesView["refreshReference"]>>().mockResolvedValue(undefined);
  const files: PublishedFilesView = { scopeToken: {}, canFetch: true, active: false, refreshReference, getState: () => undefined,
    open: vi.fn(), cancel: vi.fn(), pin: vi.fn(), unpin: vi.fn() };
  const fileOrigin = { event_id: "answer", block_index: 3 };
  const body = (mode: "streaming" | "formal" | "offline" | "other") => <PublishedFilesProvider value={files}>
    <FileReferenceActions.Provider value={{ live: mode !== "offline", canOpen: () => true, onRead: vi.fn() }}>
      <MarkdownContent text={text} streaming={mode === "streaming"} fileOrigin={mode === "streaming" ? null : mode === "other" ? undefined : fileOrigin} />
    </FileReferenceActions.Provider>
  </PublishedFilesProvider>;
  const render = (mode: Parameters<typeof body>[0]) => <PwaUiProvider><div className="pwa-root">{body(mode)}</div></PwaUiProvider>;
  const screen = await renderPwa(body("streaming"));
  await expect.element(screen.getByText("报告", { exact: true })).toBeVisible();
  expect(document.querySelectorAll(".pwa-markdown a, .pwa-file-reference")).toHaveLength(2);
  expect(refreshReference).not.toHaveBeenCalled();

  await screen.rerender(render("formal"));
  const first = screen.getByRole("button", { name: "首项" }).first();
  const last = screen.getByRole("button", { name: "首项" }).last();
  await first.click();
  await screen.getByRole("button", { name: "报告" }).click();
  await last.click();
  expect(refreshReference.mock.calls).toEqual([
    [{ reference: { ...fileOrigin, offset: text.indexOf("[首项]") } }, "view"],
    [{ reference: { ...fileOrigin, offset: text.indexOf("[报告]") } }, "view"],
    [{ reference: { ...fileOrigin, offset: text.lastIndexOf("[首项]") } }, "view"],
  ]);
  await expect.element(screen.getByRole("link", { name: "官网" })).toHaveAttribute("href", "https://example.com");
  await expect.element(screen.getByRole("link", { name: "目录" })).toHaveAttribute("href", "#section");
  expect(document.querySelectorAll(".pwa-file-reference")).toHaveLength(3);
  await screen.rerender(render("offline"));
  expect(document.querySelectorAll(".pwa-markdown a, .pwa-file-reference")).toHaveLength(2);
  await screen.rerender(render("other"));
  await expect.element(screen.getByRole("link", { name: "首项" }).first()).toHaveAttribute("href", "./README.md");
  expect(refreshReference).toHaveBeenCalledTimes(3);
});

test("locale updates still reach controls inside unchanged markdown", async () => {
  await renderPwa(<MarkdownContent text={"```ts\nconst answer = 42;\n```"} />);
  const copy = () => document.querySelector<HTMLElement>(".pwa-code-copy");
  await expect.poll(() => copy()?.getAttribute("aria-label")).toBe("Copy code");
  const before = markdownProbe.parse.mock.calls.length;

  setLanguagePreference("zh");
  await expect.poll(() => copy()?.getAttribute("aria-label")).toBe("复制代码");

  expect(markdownProbe.parse.mock.calls.length - before).toBe(0);
});
