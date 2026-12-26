import { useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { ClientFrame, ServerFrame, ToolDetailsContent } from "@pi-deck/protocol/session";
import { renderPwa } from "@/test/browser/render";
import { getMessages } from "@/lib/i18n";
import { encodeBase64 } from "@/lib/pi-deck/encoding";
import { ToolDetailsController } from "@/lib/pwa/tool-details";
import { ToolDetailsProvider, type ToolDetailsView } from "./tool-details-context";
import { ToolReader } from "./tool-reader";
import type { ToolValue } from "./tool-presentation";
import { AttachmentCards } from "./attachment-cards";
import { QueuedMessages } from "./queued-messages";

const base = {
  event_id: "event", session_id: "session", leaf_id: "history", group_id: "group", timestamp: 0,
  kind: "tool" as const, tool_call_id: "call", tool: "read", args: { path: "notes.txt" }, status: "complete" as const, truncated: false,
};

function value(result: string): ToolValue {
  return { ...base, result };
}

afterEach(async () => { await page.viewport(1280, 900); });

type DetailsOpen = Extract<ClientFrame, { type: "tool_details_open" }>;
type DetailsError = Extract<ServerFrame, { type: "tool_details_error" }>;
const toolRef = { call_entry_id: "entry", tool_call_id: base.tool_call_id };
const summary = {
  protocol_version: 2, type: "timeline_partial", kind: "tool", partial_id: "partial", session_id: base.session_id,
  leaf_id: base.leaf_id, group_id: base.group_id, tool_call_id: base.tool_call_id, tool_ref: toolRef, tool: base.tool,
  representation: "summary", summary: { action: "read", path: base.args.path }, status: "running",
} satisfies ToolValue;

function detailsContent(source: ToolDetailsContent["source"], text: string): ToolDetailsContent {
  return { tool_ref: toolRef, tool: base.tool, args: base.args, source, status: source === "preview" ? "running" : "complete", result: text, limited: source === "preview" };
}

async function mountDetails(online = true, cached?: ToolDetailsContent) {
  const requests: DetailsOpen[] = [];
  const controller = new ToolDetailsController({ get: async () => cached, put: async () => {} });
  const sourceKey = "test-details-source";
  const view: ToolDetailsView = {
    controller, sourceKey, online, scope: { ownerId: "owner", deviceId: "device", endpointId: "endpoint", sessionId: base.session_id },
    connection: () => ({ channelId: "channel", sessionId: base.session_id, leafId: base.leaf_id, generation: "control", send: async frame => {
      if (frame.type === "tool_details_open") requests.push(frame);
    } }),
  };
  const screen = await renderPwa(<ToolDetailsProvider value={view}><ToolReader sourceKey={sourceKey} value={summary} opened onClose={() => {}} /></ToolDetailsProvider>);
  return { screen, requests, controller, body: () => document.querySelector<HTMLElement>(".pwa-tool-reader-scroll")! };
}

function detailsReply(request: DetailsOpen) {
  return { protocol_version: 2, target_channel_id: request.channel_id, in_reply_to: request.id, session_id: request.session_id,
    leaf_id: request.leaf_id, group_id: request.group_id, tool_ref: request.tool_ref, revision: 1 } as const;
}

test.each([1280, 320])("delayed details show a separate spinner and only retryable terminal failures can issue a new request at width %s", async width => {
  await page.viewport(width, 844);
  const { common, tools } = getMessages();
  const { screen, requests, controller, body } = await mountDetails();
  const retry = screen.getByRole("button", { name: common.retry, exact: true });
  try {
    await expect.poll(() => requests.length).toBe(1);
    await expect.element(screen.getByText(tools.detailsLoading, { exact: true })).toBeVisible();
    const spinner = body().querySelector("[role='status'] > .pwa-spin")!;
    expect(spinner).toHaveAttribute("aria-hidden", "true");
    expect(getComputedStyle(spinner).animationName).toBe("pwa-rotate");
    expect(body()).toHaveAttribute("aria-busy", "true");
    const execution = document.querySelector(".pwa-tool-reader-status")!;
    expect(execution.textContent).toBe(tools.status.running);
    await expect.element(retry).not.toBeInTheDocument();

    const first = requests[0]!;
    const failure: DetailsError = { ...detailsReply(first), type: "tool_details_error", code: "busy", terminal: true, retryable: true };
    controller.receive(failure);
    const alert = screen.getByRole("alert");
    await expect.element(alert).toHaveTextContent(tools.detailsUnavailable);
    expect(body()).toHaveAttribute("aria-busy", "false");
    expect(body().querySelector(".pwa-spin")).toBeNull();
    expect(execution.textContent).toBe(tools.status.running);
    await expect.element(retry).toHaveAttribute("data-variant", "transparent");
    const reason = alert.element();
    const button = retry.element();
    const card = reason.closest(".pwa-reader-error")!;
    expect(reason.querySelector("svg.lucide-circle-alert")).toHaveAttribute("aria-hidden", "true");
    expect(button).toHaveClass("pwa-button");
    expect(button.closest(".pwa-reader-error")).toBe(card);
    expect(reason.contains(button)).toBe(false);

    const cardBox = card.getBoundingClientRect();
    const reasonBox = reason.getBoundingClientRect();
    const buttonBox = button.getBoundingClientRect();
    expect(buttonBox.height).toBeGreaterThanOrEqual(44);
    expect(buttonBox.width).toBeGreaterThanOrEqual(44);
    expect(buttonBox.right).toBeLessThanOrEqual(cardBox.right);
    expect(buttonBox.bottom).toBeLessThanOrEqual(cardBox.bottom);
    expect(body().scrollWidth).toBe(body().clientWidth);
    if (width === 1280) {
      expect(buttonBox.left).toBeGreaterThan(reasonBox.right);
      expect(reasonBox.top + reasonBox.height / 2).toBeCloseTo(buttonBox.top + buttonBox.height / 2, 0);
    } else {
      expect(buttonBox.top).toBeGreaterThan(reasonBox.bottom);
      const notice = reason.querySelector("p")!;
      expect(notice.clientHeight).toBeGreaterThan(parseFloat(getComputedStyle(notice).lineHeight));
    }

    await retry.click();
    await expect.poll(() => requests.length).toBe(2);
    const second = requests[1]!;
    expect(second.id).not.toBe(first.id);
    await expect.element(screen.getByText(tools.detailsLoading, { exact: true })).toBeVisible();
    expect(body()).toHaveAttribute("aria-busy", "true");
    controller.receive({ ...failure, ...detailsReply(second), code: "too_large", retryable: false });
    await expect.element(alert).toHaveTextContent(tools.detailsTooLarge);
    expect(alert.element().closest(".pwa-reader-error")).not.toBeNull();
    expect(body()).toHaveAttribute("aria-busy", "false");
    await expect.element(retry).not.toBeInTheDocument();
    expect(requests).toHaveLength(2);
  } finally { await screen.unmount(); controller.cancel(); }
});

test("an available preview remains readable during a nonterminal detail update", async () => {
  const { tools } = getMessages();
  const { screen, requests, controller, body } = await mountDetails();
  const text = "Tool preview remains readable";
  try {
    await expect.poll(() => requests.length).toBe(1);
    const envelope = detailsReply(requests[0]!);
    const toggle = screen.getByRole("button", { name: "Source", exact: true });
    expect(toggle.query()).toBeNull();
    const bytes = new TextEncoder().encode(JSON.stringify({ ...detailsContent("preview", text), args: { path: "delayed.md" } }));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const sha256 = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
    controller.receive({ ...envelope, type: "tool_details_chunk", index: 0, data_base64: encodeBase64(bytes), final: true, total_bytes: bytes.length, sha256 });
    await expect.element(screen.getByText(tools.detailsPreview, { exact: true })).toBeVisible();
    const preview = screen.getByText(text, { exact: true });
    await expect.element(preview).toBeVisible();
    await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
    const previewNode = preview.element();
    expect(body()).toHaveAttribute("aria-busy", "false");

    controller.receive({ ...envelope, type: "tool_details_error", revision: 2, code: "busy", terminal: false, retryable: true });
    await expect.element(screen.getByText(tools.detailsLoading, { exact: true })).toBeVisible();
    expect(preview.element()).toBe(previewNode);
    expect(body()).toHaveAttribute("aria-busy", "true");
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  } finally { await screen.unmount(); controller.cancel(); }
});

test.each([false, true])("offline details respect cached content (cached: %s) without a request or retry", async cached => {
  const { tools, common } = getMessages();
  const text = "Previously saved tool details";
  const { screen, requests, controller, body } = await mountDetails(false, cached ? detailsContent("session", text) : undefined);
  try {
    if (cached) await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
    else await expect.element(screen.getByRole("alert")).toHaveTextContent(tools.detailsOffline);
    expect(body()).toHaveAttribute("aria-busy", "false");
    expect(body().querySelector(".pwa-spin")).toBeNull();
    expect(requests).toHaveLength(0);
    await expect.element(screen.getByRole("button", { name: common.retry, exact: true })).not.toBeInTheDocument();
  } finally { await screen.unmount(); controller.cancel(); }
});

test.each([1280, 390])("reader images stay 12px and small thumbnails stay 4px at width %s", async width => {
  await page.viewport(width, 844);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const data = canvas.toDataURL("image/jpeg").split(",")[1];
  const current: ToolValue = { ...base, result: [{ type: "image", mimeType: "image/jpeg", data }] };
  function Harness() {
    const [opened, setOpened] = useState(false);
    return <>
      <AttachmentCards items={[{ id: "thumbnail", fileName: "thumbnail.jpg", byteLength: atob(data).length, status: "draft", preview: { mime_type: "image/jpeg", data, byte_length: atob(data).length, width: 32, height: 32 } }]} />
      <QueuedMessages items={[{ id: "queued", text: "Queued image fixture", images: [{ mime: "image/jpeg", data }], status: "Queued", canManage: false }]} isOnline={false} onInsert={() => {}} onCancel={() => {}} />
      <button type="button" onClick={() => setOpened(true)}>Open image fixture</button>
      <ToolReader value={current} opened={opened} onClose={() => setOpened(false)} />
    </>;
  }
  const screen = await renderPwa(<Harness />);
  const previousScheme = document.documentElement.getAttribute("data-mantine-color-scheme");
  try {
    const thumbnail = document.querySelector<HTMLImageElement>("img.pwa-attachment-thumb")!;
    const queued = document.querySelector<HTMLImageElement>(".pwa-queued-message-images img")!;
    await expect.poll(() => [thumbnail, queued].every(image => image.complete && image.naturalWidth > 0)).toBe(true);
    for (const scheme of ["light", "dark"]) {
      document.documentElement.setAttribute("data-mantine-color-scheme", scheme);
      expect(getComputedStyle(thumbnail).borderRadius).toBe("4px");
      expect(getComputedStyle(queued).borderRadius).toBe("4px");
      expect(Math.round(thumbnail.getBoundingClientRect().width)).toBe(32);
      expect(Math.round(queued.getBoundingClientRect().width)).toBe(24);
      await screen.getByRole("button", { name: "Open image fixture" }).click();
      await expect.element(screen.getByRole("dialog")).toBeVisible();
      await expect.poll(() => {
        const image = document.querySelector<HTMLImageElement>(".pwa-tool-reader img");
        return image?.complete === true && image.naturalWidth > 0;
      }).toBe(true);
      const readerImage = document.querySelector<HTMLImageElement>(".pwa-tool-reader img")!;
      expect(getComputedStyle(readerImage).borderRadius).toBe("12px");
      expect(getComputedStyle(readerImage).maxHeight).toBe("none");
      await userEvent.keyboard("{Escape}");
      await expect.poll(() => document.querySelector(".pwa-tool-reader")).toBeNull();
      await expect.poll(() => window.history.state?.piDeckToolReader === true).toBe(false);
    }
  } finally {
    if (previousScheme === null) document.documentElement.removeAttribute("data-mantine-color-scheme");
    else document.documentElement.setAttribute("data-mantine-color-scheme", previousScheme);
    await screen.unmount();
  }
});

test("Run shows the original command and log on the shared background with separate copy actions", async () => {
  const command = "pnpm --filter pwa test:unit --reporter=verbose --coverage --project browser --project node";
  const current: ToolValue = { ...base, tool: "bash", args: { command, timeout: 30 }, result: [{ type: "text", text: "3 passed" }] };
  const copied = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const screen = await renderPwa(<ToolReader value={current} opened onClose={() => {}} />);
  try {
    await expect.element(screen.getByRole("button", { name: "Copy command", exact: true })).toBeVisible();
    const body = document.querySelector<HTMLElement>(".pwa-tool-reader-scroll")!;
    const call = body.querySelector<HTMLElement>(".pwa-reader-command")!;
    expect(call.querySelector("pre")!.textContent).toBe(`$ ${command}`);
    expect(body.textContent).not.toContain("timeout:");
    expect(body.querySelector("details, .pwa-tool-reader-command")).toBeNull();
    expect(getComputedStyle(call).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(getComputedStyle(call).borderRadius).toBe("0px");
    expect(getComputedStyle(body).backgroundColor).toBe(getComputedStyle(document.querySelector(".pwa-tool-reader-header")!).backgroundColor);
    await screen.getByRole("button", { name: "Copy command", exact: true }).click();
    expect(copied).toHaveBeenLastCalledWith(command);
    await screen.getByRole("button", { name: "Copy log", exact: true }).click();
    expect(copied).toHaveBeenLastCalledWith("3 passed");
  } finally { copied.mockRestore(); await screen.unmount(); }
});

test.each(["pwa/src", undefined])("Search separates its term, real scope and matching results with scope %s", async scope => {
  await page.viewport(320, 740);
  const term = `TOOL_TYPE_ICONS ${"long-search-term-".repeat(16)}`;
  const output = "pwa/src/a.ts:12: TOOL_TYPE_ICONS\npwa/src/b.ts:4: TOOL_TYPE_ICONS";
  const current: ToolValue = { ...base, tool: "grep", args: { pattern: term, ...(scope ? { path: scope } : {}) }, result: [{ type: "text", text: output }] };
  const copied = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const screen = await renderPwa(<ToolReader value={current} opened onClose={() => {}} />);
  try {
    const search = document.querySelector<HTMLElement>(".pwa-reader-search")!;
    expect(search.querySelector(".pwa-reader-toolbar span")?.textContent).toBe(scope ? `Search · ${scope}` : "Search");
    expect(search.querySelector(".pwa-reader-text")?.textContent).toBe(term);
    expect(search.querySelector(".pwa-reader-file-path")).toBeNull();
    const result = document.querySelector<HTMLElement>(".pwa-reader-block")!;
    expect(result.querySelector(".pwa-reader-toolbar span")?.textContent).toBe("Matching results");
    expect(result.querySelector("pre")?.textContent).toBe(output);
    const body = document.querySelector<HTMLElement>(".pwa-tool-reader-scroll")!;
    expect(body.scrollWidth).toBe(body.clientWidth);
    await screen.getByRole("button", { name: "Copy search term", exact: true }).click();
    expect(copied).toHaveBeenLastCalledWith(term);
    await screen.getByRole("button", { name: "Copy search results", exact: true }).click();
    expect(copied).toHaveBeenLastCalledWith(output);
  } finally { copied.mockRestore(); await screen.unmount(); }
});

test("structured search results use the same matching-results section", async () => {
  const current: ToolValue = { ...base, tool: "grep", args: { pattern: "needle", path: "src" }, result: { matches: [{ path: "src/a.ts", line: 12, text: "needle" }] } };
  const screen = await renderPwa(<ToolReader value={current} opened onClose={() => {}} />);
  try {
    await expect.element(screen.getByRole("region", { name: "Matching results", exact: true })).toBeVisible();
    expect(document.querySelector(".pwa-reader-block pre")?.textContent).toContain("src/a.ts:12");
  } finally { await screen.unmount(); }
});

test("Edit without saved differences retains the confirmed title and explanatory empty state", async () => {
  const current: ToolValue = { ...base, tool: "edit", args: { path: "src/a.ts", oldText: "PRIVATE_OLD", newText: "PRIVATE_NEW" }, result: [{ type: "text", text: "Successfully replaced 1 block(s) in src/a.ts." }] };
  const screen = await renderPwa(<ToolReader value={current} opened onClose={() => {}} />);
  try {
    await expect.element(screen.getByRole("heading", { name: "No diff was returned for this operation", exact: true })).toBeVisible();
    await expect.element(screen.getByText("The details of this edit are not available.", { exact: true })).toBeVisible();
    const empty = document.querySelector<HTMLElement>(".pwa-reader-diff-empty")!;
    expect(getComputedStyle(empty).paddingTop).toBe("24px");
    expect(getComputedStyle(empty.querySelector("h2")!).fontWeight).toBe("600");
    expect(document.querySelector(".pwa-tool-reader-scroll")?.textContent).not.toMatch(/PRIVATE_|Successfully replaced/);
    expect(document.querySelector(".pwa-reader-diff")).toBeNull();
  } finally { await screen.unmount(); }
});

test.each([
  { tool: "read", offset: undefined, recognized: true },
  { tool: "read", offset: 41, recognized: false },
  { tool: "read", offset: 0, recognized: false },
  { tool: "write", offset: undefined, recognized: true },
])("Markdown frontmatter follows the real tool source origin: %j", async ({ tool, offset, recognized }) => {
  const text = "---\nname: example-skill\ndescription: metadata\n---\n\n# Body";
  const current: ToolValue = { ...base, tool, args: { path: "notes.md", ...(offset === undefined ? {} : { offset }), ...(tool === "write" ? { content: text } : {}) }, result: [{ type: "text", text: tool === "write" ? "Successfully wrote to notes.md" : text }] };
  const screen = await renderPwa(<ToolReader value={current} opened onClose={() => {}} />);
  try {
    const toggle = screen.getByRole("button", { name: "Source", exact: true });
    await expect.element(toggle).toHaveAttribute("aria-pressed", String(!recognized));
    if (!recognized) await toggle.click();
    const body = document.querySelector(".pwa-tool-reader-scroll")!;
    expect(body.querySelector(".pwa-code-language")?.textContent === "yaml").toBe(recognized);
    expect(body.querySelector(".pwa-file-markdown hr") !== null).toBe(!recognized);
    expect(body.querySelector(".pwa-file-markdown h1")?.textContent).toBe("Body");
    expect(screen.getByRole("button", { name: "Copy content", exact: true }).query()).toBeNull();
    expect(document.querySelector(".pwa-tool-reader-header")?.contains(toggle.element())).toBe(true);
  } finally { await screen.unmount(); }
});

test("Read shows actual file lines and no source switch or whole-file copy for plain text", async () => {
  const current: ToolValue = { ...base, args: { path: "notes.txt", offset: 20, limit: 100 }, result: [{ type: "text", text: "alpha\nbeta\n\n[3 more lines in file. Use offset=22 to continue.]" }] };
  const screen = await renderPwa(<ToolReader value={current} opened onClose={() => {}} />);
  try {
    await expect.element(screen.getByText("Showing lines 20–21")).toBeVisible();
    const body = document.querySelector<HTMLElement>(".pwa-tool-reader-scroll")!;
    expect(body.textContent).not.toContain("offset:");
    expect(body.textContent).toContain("3 more lines in file");
    expect(screen.getByRole("button", { name: "Copy content", exact: true }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Source", exact: true }).query()).toBeNull();
    expect([...body.querySelectorAll(".pwa-reader-source-text")].map(line => line.textContent)).toEqual(["alpha", "beta"]);
    expect(body.querySelector(".pwa-tool-reader-command")).toBeNull();
  } finally { await screen.unmount(); }
});

test("Read preserves a selected empty last line and its original newline", async () => {
  const current: ToolValue = { ...base, args: { path: "a.ts", offset: 1, limit: 2 }, result: [{ type: "text", text: "alpha\n\n\n[2 more lines in file. Use offset=3 to continue.]" }] };
  const screen = await renderPwa(<ToolReader value={current} opened onClose={() => {}} />);
  try {
    await expect.element(screen.getByText("Showing lines 1–2")).toBeVisible();
    const rows = document.querySelectorAll(".pwa-reader-source-row");
    expect(rows).toHaveLength(2);
    expect(rows[1].querySelector(".pwa-reader-line-number")?.textContent).toBe("2");
    expect(rows[1].querySelector(".pwa-reader-source-text")?.textContent).toBe("");
    expect([...rows].map(row => row.querySelector(".pwa-reader-source-text")?.textContent).join("\n")).toBe("alpha\n");
  } finally { await screen.unmount(); }
});

test.each([390, 320])("full paths wrap without a toggle or body overflow at %s", async width => {
  await page.viewport(width, 844);
  const path = `docs/${"very-long-directory/".repeat(8)}20260824-pwa-hardening.md`;
  const current: ToolValue = { ...base, args: { path, offset: 53, limit: 60 }, result: [{ type: "text", text: "body" }] };
  const screen = await renderPwa(<ToolReader value={current} opened onClose={() => {}} />);
  try {
    await expect.element(screen.getByText("Showing lines 53–53 · Markdown", { exact: true })).toBeVisible();
    const body = document.querySelector<HTMLElement>(".pwa-tool-reader-scroll")!;
    const pathNode = body.querySelector<HTMLElement>(".pwa-reader-file-path")!;
    expect(pathNode.textContent).toBe(path);
    expect(getComputedStyle(pathNode).userSelect).toBe("text");
    expect(body.textContent?.split(path)).toHaveLength(2);
    expect(pathNode.clientHeight).toBeGreaterThan(parseFloat(getComputedStyle(pathNode).lineHeight));
    expect(body.scrollWidth).toBeLessThanOrEqual(body.clientWidth);
    expect(body.querySelector("details, [aria-expanded]")).toBeNull();
    const status = document.querySelector(".pwa-tool-reader-status")!.getBoundingClientRect();
    const back = document.querySelector(".pwa-topbar-back")!.getBoundingClientRect();
    expect(Math.round(status.left)).toBeGreaterThanOrEqual(Math.round(back.right));
  } finally { await screen.unmount(); }
});

test("Write presents submitted content once, hides the receipt and keeps real failure reasons", async () => {
  const current = { ...base, tool: "write", args: { path: "a.ts", content: "const FILE_BODY = 1;" }, result: [{ type: "text", text: "Successfully wrote to a.ts" }] } satisfies ToolValue;
  let fail!: () => void;
  function Harness() {
    const [value, setValue] = useState<ToolValue>(current);
    fail = () => setValue({ ...current, status: "error", error: "Disk is full", result: [{ type: "text", text: "Disk is full" }] });
    return <ToolReader value={value} opened onClose={() => {}} />;
  }
  const screen = await renderPwa(<Harness />);
  try {
    await expect.element(screen.getByText("Written content")).toBeVisible();
    const body = document.querySelector(".pwa-tool-reader-scroll")!;
    expect(body.textContent?.split("FILE_BODY")).toHaveLength(2);
    expect(body.textContent).not.toContain("Successfully wrote");
    expect(body.textContent).not.toContain("content:");
    flushSync(fail);
    await expect.element(screen.getByText("Attempted write content")).toBeVisible();
    const alert = screen.getByRole("alert");
    await expect.element(alert).toHaveTextContent("Disk is full");
    expect(alert.element()).toHaveClass("pwa-reader-error");
    expect(getComputedStyle(alert.element()).flexWrap).toBe("nowrap");
  } finally { await screen.unmount(); }
});

test("Edit hides hunk headers visually, preserves gaps and copies the full returned patch", async () => {
  const patch = "--- a/a.ts\n+++ b/a.ts\n@@ -18,2 +18,2 @@\n-old\n+new\n context\n@@ -90 +90 @@\n-last\n+end\n";
  const current: ToolValue = { ...base, tool: "edit", args: { path: "src/a.ts", oldText: "PRIVATE_OLD", newText: "PRIVATE_NEW" }, result: { content: [{ type: "text", text: "Successfully replaced 1 block(s) in src/a.ts." }], details: { patch } } };
  const copied = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const screen = await renderPwa(<ToolReader value={current} opened onClose={() => {}} />);
  try {
    await expect.element(screen.getByRole("region", { name: "Unified diff: old and new line numbers" })).toBeVisible();
    const body = document.querySelector(".pwa-tool-reader-scroll")!;
    expect(body.textContent).not.toMatch(/@@|PRIVATE_|Successfully replaced/);
    expect(body.querySelector(".pwa-reader-diff-omission")?.getAttribute("aria-label")).toBe("Content in between is omitted");
    const counts = body.querySelector(".pwa-tool-diff")!;
    expect([...counts.children].map((child) => child.textContent)).toEqual(["+2", "−2"]);
    expect(counts.getAttribute("aria-label")).toBe("2 lines added, 2 removed");
    await screen.getByRole("button", { name: "Copy diff", exact: true }).click();
    expect(copied).toHaveBeenLastCalledWith(patch);
  } finally { copied.mockRestore(); await screen.unmount(); }
});

test.each(["patch", "native"] as const)("Edit keeps aligned columns and colors the full changed rows in %s differences", async format => {
  await page.viewport(320, 740);
  const source = format === "patch" ? "--- a/a.ts\n+++ b/a.ts\n@@ -999,2 +1000,2 @@\n-before\n+after\n same" : "-999 before\n+1000 after\n 1000 same";
  const current: ToolValue = { ...base, tool: "edit", args: { path: "a.ts" }, result: { content: [], details: { [format === "patch" ? "patch" : "diff"]: source } } };
  const screen = await renderPwa(<ToolReader value={current} opened onClose={() => {}} />);
  const root = document.documentElement;
  const previousScheme = root.getAttribute("data-mantine-color-scheme");
  try {
    const region = screen.getByRole("region", { name: "Unified diff: old and new line numbers" });
    await expect.element(region).toBeVisible();
    const rows = [...region.element().querySelectorAll<HTMLElement>(".pwa-reader-diff-row")];
    expect(rows).toHaveLength(3);
    for (const selector of [".pwa-reader-diff-text", ".pwa-reader-diff-sign"]) {
      expect(new Set(rows.map(row => Math.round(row.querySelector(selector)!.getBoundingClientRect().left))).size).toBe(1);
    }
    const signs = rows.map(row => row.querySelector<HTMLElement>(".pwa-reader-diff-sign")!);
    expect(signs.map(sign => sign.textContent?.trim())).toEqual(["−", "+", ""]);
    const scroll = document.querySelector<HTMLElement>(".pwa-tool-reader-scroll")!;
    const probe = document.createElement("span");
    scroll.append(probe);
    for (const scheme of ["light", "dark"]) {
      root.setAttribute("data-mantine-color-scheme", scheme);
      for (const [index, token] of ["error", "complete"].entries()) {
        const sign = getComputedStyle(signs[index]!);
        probe.style.color = `var(--pwa-${token})`;
        probe.style.backgroundColor = `var(--pwa-${token}-wash)`;
        expect(sign.color).toBe(getComputedStyle(probe).color);
        expect(getComputedStyle(rows[index]!).backgroundColor).toBe(getComputedStyle(probe).backgroundColor);
      }
      for (const sign of signs) expect(getComputedStyle(sign).backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(getComputedStyle(rows[2]!).backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(scroll.scrollWidth).toBe(scroll.clientWidth);
    }
  } finally {
    if (previousScheme === null) root.removeAttribute("data-mantine-color-scheme");
    else root.setAttribute("data-mantine-color-scheme", previousScheme);
    await screen.unmount();
  }
});

test("unknown tools keep real results without exposing their arguments", async () => {
  const current: ToolValue = { ...base, tool: "deploy", args: { target: "PRIVATE_ARG" }, result: [{ type: "text", text: "Published: https://example.test/preview" }] };
  const screen = await renderPwa(<ToolReader value={current} opened onClose={() => {}} />);
  try {
    await expect.element(screen.getByRole("dialog", { name: "deploy", exact: true })).toBeVisible();
    await expect.element(screen.getByText("Published: https://example.test/preview")).toBeVisible();
    expect(document.querySelector(".pwa-tool-reader-scroll")!.textContent).not.toContain("PRIVATE_ARG");
    expect(document.querySelector(".pwa-reader-block .pwa-reader-toolbar span")?.textContent).toBe("Result");
  } finally { await screen.unmount(); }
});

test("the desktop header identifies the action with readable status and keeps close available", async () => {
  const current: ToolValue = { ...base, tool: "bash", args: { command: "pnpm test" }, result: [{ type: "text", text: "3 passed" }] };
  const screen = await renderPwa(<ToolReader value={current} opened onClose={() => {}} />);
  try {
    await expect.element(screen.getByRole("dialog", { name: "Run pnpm test", exact: true })).toBeVisible();
    const title = document.querySelector<HTMLElement>(".pwa-tool-reader-title")!;
    const status = document.querySelector<HTMLElement>(".pwa-tool-reader-status")!;
    expect(title.textContent).toBe("Runpnpm test");
    expect(getComputedStyle(title).fontSize).toBe("18px");
    expect(status.textContent).toBe("Complete");
    expect(status.querySelector(".pwa-sr-only")?.textContent).toBe("Complete");
    expect(status).toHaveAttribute("title", "Complete");
    expect(status.querySelector("svg")).toHaveAttribute("width", "16");
    expect(status.getBoundingClientRect().width).toBe(status.querySelector("svg")!.getBoundingClientRect().width);
    expect(Math.round(status.getBoundingClientRect().left)).toBeGreaterThanOrEqual(Math.round(title.getBoundingClientRect().right));
    expect(document.querySelector(".pwa-tool-reader-actions .pwa-tool-reader-close")).not.toBeNull();
  } finally { await screen.unmount(); }
});

test("the mobile full-screen reader stays square while it slides", async () => {
  await page.viewport(390, 844);
  const current: ToolValue = { ...base, tool: "bash", args: { command: "pnpm test" }, result: [{ type: "text", text: "3 passed" }] };
  let setOpened: (opened: boolean) => void = () => {};
  function Harness() {
    const [opened, update] = useState(false);
    setOpened = update;
    return <ToolReader value={current} opened={opened} onClose={() => update(false)} />;
  }
  const screen = await renderPwa(<Harness />);
  const reader = () => document.querySelector<HTMLElement>(".pwa-tool-reader");
  try {
    flushSync(() => setOpened(true));
    await expect.poll(reader).not.toBeNull();
    expect(reader()!.hasAttribute("data-pwa-moving")).toBe(true);
    expect(getComputedStyle(reader()!).borderRadius).toBe("0px");
    await expect.poll(() => reader()!.hasAttribute("data-pwa-moving")).toBe(false);
    expect(getComputedStyle(reader()!).borderRadius).toBe("0px");
    flushSync(() => setOpened(false));
    expect(reader()!.hasAttribute("data-pwa-moving")).toBe(true);
    expect(getComputedStyle(reader()!).borderRadius).toBe("0px");
    await expect.poll(reader).toBeNull();
  } finally {
    await screen.unmount();
  }
});

test("the mobile reader header starts with a back button like the settings top bar", async () => {
  await page.viewport(390, 844);
  const current: ToolValue = { ...base, tool: "bash", args: { command: "pnpm test" }, result: [{ type: "text", text: "3 passed" }] };
  const events: string[] = [];
  const screen = await renderPwa(<ToolReader value={current} opened onClose={() => events.push("close")} />);
  try {
    const back = screen.getByRole("button", { name: "Close tool details" });
    await expect.element(back).toBeVisible();
    const header = document.querySelector<HTMLElement>(".pwa-tool-reader-header")!;
    await expect.poll(() => Math.round(header.getBoundingClientRect().left)).toBe(0);
    expect(back.element().closest(".pwa-tool-reader-actions")).toBeNull();
    expect(header.firstElementChild).toBe(back.element());
    // 返回按钮距左缘 4px，标题与其相距 4px：与移动标题区、设置页同一位置。
    const backBox = back.element().getBoundingClientRect();
    expect(Math.round(backBox.left)).toBe(4);
    expect(Math.round(document.querySelector(".pwa-tool-reader-title")!.getBoundingClientRect().left)).toBe(52);
    expect(Math.round(header.getBoundingClientRect().height)).toBe(48);
    await back.click();
    expect(events).toEqual(["close"]);
  } finally {
    await screen.unmount();
  }
});

test("the desktop reader header clears a translucent status bar", async () => {
  const safeTop = 24;
  await page.viewport(1024, 768);
  document.documentElement.style.setProperty("--pwa-safe-top", `${safeTop}px`);
  try {
    const screen = await renderPwa(<ToolReader value={value("done")} opened onClose={() => {}} />);
    await expect.element(screen.getByRole("dialog")).toBeVisible();
    const header = document.querySelector<HTMLElement>(".pwa-tool-reader-header")!;
    // 安全区下方留 12px，关闭按钮在 64px 标题带内垂直居中。
    const children = [...header.children].filter(child => child.getBoundingClientRect().height > 0);
    expect(children.length).toBeGreaterThan(0);
    for (const child of children) expect(Math.round(child.getBoundingClientRect().top), child.className).toBeGreaterThanOrEqual(safeTop);
    expect(Math.round(header.getBoundingClientRect().height)).toBe(76 + safeTop);
    const close = header.querySelector(".pwa-tool-reader-close")!.getBoundingClientRect();
    expect(Math.abs(close.top + close.height / 2 - (safeTop + 44))).toBeLessThanOrEqual(1);
  } finally {
    document.documentElement.style.removeProperty("--pwa-safe-top");
  }
});

test("the desktop reader adds the right safe area outside its 720px content and mobile insets both sides", async () => {
  document.documentElement.style.setProperty("--pwa-safe-left", "30px");
  document.documentElement.style.setProperty("--pwa-safe-right", "47px");
  try {
    await page.viewport(1280, 900);
    let screen = await renderPwa(<ToolReader value={value("done")} opened onClose={() => {}} />);
    await expect.element(screen.getByRole("dialog")).toBeVisible();
    const content = document.querySelector<HTMLElement>(".mantine-Drawer-content")!;
    await expect.poll(() => Math.round(content.getBoundingClientRect().width)).toBe(720 + 47);
    expect(getComputedStyle(document.querySelector(".pwa-tool-reader-header")!).paddingRight).toBe(`${8 + 47}px`);
    expect(getComputedStyle(document.querySelector(".pwa-tool-reader-scroll")!).paddingRight).toBe(`${20 + 47}px`);
    expect(getComputedStyle(document.querySelector(".pwa-tool-reader-scroll")!).paddingLeft).toBe("20px");
    await screen.unmount();
    await page.viewport(740, 360);
    document.documentElement.style.setProperty("--pwa-safe-bottom", "34px");
    screen = await renderPwa(<ToolReader value={value("done")} opened onClose={() => {}} />);
    await expect.element(screen.getByRole("dialog")).toBeVisible();
    const header = getComputedStyle(document.querySelector(".pwa-tool-reader-header")!);
    expect([header.paddingLeft, header.paddingRight]).toEqual([`${4 + 30}px`, `${4 + 47}px`]);
    const scroll = getComputedStyle(document.querySelector(".pwa-tool-reader-scroll")!);
    expect([scroll.paddingLeft, scroll.paddingRight]).toEqual([`${16 + 30}px`, `${16 + 47}px`]);
    // 全屏阅读器底部取 16 与底部安全区中的较大值，末尾内容不进入安全区。
    expect(scroll.paddingBottom).toBe("34px");
    await screen.unmount();
  } finally {
    document.documentElement.style.removeProperty("--pwa-safe-left");
    document.documentElement.style.removeProperty("--pwa-safe-right");
    document.documentElement.style.removeProperty("--pwa-safe-bottom");
    await page.viewport(1280, 900);
  }
});
