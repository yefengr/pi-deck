import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, test, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { renderPwa } from "@/test/browser/render";
import { setLanguagePreference } from "@/lib/i18n";
import { enableTouch, resetTouch, touchDrag, touchOrigin } from "@/test/browser/swipe";
import { MessageList } from "./message-list";
import type { SummaryEvent } from "./summary-presentation";
import type { TimelineEvent } from "@/lib/pi-deck/protocol-v2/schema";

const base = { event_id: "summary", session_id: "session", leaf_id: "leaf", timestamp: 1 };
const summary: SummaryEvent = { ...base, kind: "compaction", payload: { summary: "## Original heading\n\nOriginal English instructions.", details: "HIDDEN_DETAIL", internal_id: "HIDDEN_ID" }, truncated: false };
const error = { ...base, group_id: "group", kind: "provider_error" } satisfies SummaryEvent;
const oldError = { ...error, message: "HTTP 429 Authorization: Bearer PRIVATE_TOKEN\nrequest body\nstack trace" };

afterEach(async () => {
  vi.restoreAllMocks();
  await page.viewport(1280, 900);
});

async function harness(initial: TimelineEvent[], reading = vi.fn()) {
  let update!: (events: TimelineEvent[]) => void;
  function Harness() {
    const [events, setEvents] = useState(initial);
    update = events => flushSync(() => setEvents(events));
    return <main className="pwa-main" style={{ width: "100vw", height: "100vh" }}>
      <MessageList items={events.map(event => ({ kind: "event", event }))} hasEarlier={false} listRef={useRef<HTMLDivElement>(null)} bottomSentinelRef={useRef<HTMLDivElement>(null)} onScroll={() => {}} onReadingChange={reading} />
    </main>;
  }
  const screen = await renderPwa(<Harness />);
  return { screen, update, reading };
}

async function openReader(trigger = document.querySelector<HTMLButtonElement>(".pwa-summary-action")!) {
  trigger.focus();
  await userEvent.click(trigger);
  await expect.poll(() => document.querySelector("[role='dialog'].pwa-summary-reader")).not.toBeNull();
  await expect.poll(() => window.history.state?.piDeckSummaryReader).toBe(true);
  return document.querySelector<HTMLElement>(".pwa-summary-reader")!;
}

async function closed() {
  await expect.poll(() => window.history.state?.piDeckSummaryReader === true).toBe(false);
  await expect.poll(() => document.querySelector(".pwa-summary-reader")).toBeNull();
}

test.each([1280, 390, 320])("summary entry opens a named, scrollable reader with safe-area header, no whole-text copy and focus return at %ipx", async width => {
  await page.viewport(width, 844);
  const body = `${"Original paragraph.\n\n".repeat(150)}FINAL_SUMMARY_LINE`;
  const { screen, reading } = await harness([{ ...summary, payload: { summary: `## Original heading\n\n${body}`, details: "HIDDEN_DETAIL" } }]);
  expect(document.querySelector(".pwa-message-list")?.textContent).not.toContain("Original heading");
  const trigger = document.querySelector<HTMLButtonElement>(".pwa-summary-action")!;
  expect(Math.round(trigger.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  expect(trigger.textContent).toBe("Context compacted");
  expect(trigger).toHaveAccessibleDescription("View summary");
  expect(trigger.querySelector("svg")).toBeNull();
  const row = trigger.closest(".pwa-summary-entry")!;
  const rowBox = row.getBoundingClientRect();
  const buttonBox = trigger.getBoundingClientRect();
  expect(buttonBox.left - rowBox.left).toBeCloseTo(rowBox.right - buttonBox.right, 1);
  for (const side of ["::before", "::after"]) {
    const line = getComputedStyle(row, side);
    expect(parseFloat(line.width)).toBeGreaterThan(0);
    expect(parseFloat(line.borderTopWidth)).toBeGreaterThan(0);
  }
  expect(Math.round(trigger.scrollWidth)).toBeLessThanOrEqual(Math.round(trigger.clientWidth));
  expect(Math.round(trigger.getBoundingClientRect().right)).toBeLessThanOrEqual(width);
  const list = document.querySelector<HTMLElement>(".pwa-message-list")!;
  const before = list.scrollTop;
  const reader = await openReader(trigger);
  await expect.element(screen.getByRole("dialog", { name: "Context summary", exact: true })).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "Original heading", exact: true })).toBeVisible();
  await expect.poll(() => Math.round(reader.getBoundingClientRect().right)).toBe(width);
  expect(Math.round(reader.getBoundingClientRect().width)).toBe(width >= 768 ? 720 : width);
  expect(Math.round(reader.getBoundingClientRect().height)).toBe(844);
  expect(document.querySelector(".pwa-root")?.contains(reader)).toBe(true);
  expect(reading).toHaveBeenLastCalledWith(true);
  const scroll = reader.querySelector<HTMLElement>(".pwa-summary-reader-scroll")!;
  scroll.scrollTop = scroll.scrollHeight;
  expect(scroll.scrollTop).toBeGreaterThan(0);
  expect(Math.round(scroll.scrollTop + scroll.clientHeight)).toBe(Math.round(scroll.scrollHeight));
  expect(scroll.textContent).toContain("FINAL_SUMMARY_LINE");
  expect(reader.textContent).not.toContain("HIDDEN_DETAIL");
  expect(screen.getByRole("button", { name: "Copy reader text" }).query()).toBeNull();
  expect(reader.querySelector("header")!.getBoundingClientRect().height).toBe(width >= 768 ? 76 : 48);
  await userEvent.keyboard("{Escape}");
  await closed();
  expect(reading).toHaveBeenLastCalledWith(false);
  expect(document.activeElement).toBe(trigger);
  expect(list.scrollTop).toBe(before);
});

test.each([
  { body: "\n  \r\n# Context summary\r\n\r\nBody\n\n## Context summary", count: 1 },
  { body: "## Context summary\n\nBody", count: 0 },
  { body: "### Context summary\n\nBody", count: 1 },
  { body: "## Context summary extra\n\nBody", count: 1 },
  { body: "Body\n\n## Context summary", count: 1 },
  { body: "```md\n# Context summary\n```\n\nBody", count: 1 },
  { body: "    # Context summary\n\nBody", count: 1 },
])("only an exact first H1/H2 duplicating the reader title is removed: $body", async ({ body, count }) => {
  await harness([{ ...summary, payload: body }]);
  const reader = await openReader();
  const scroll = reader.querySelector(".pwa-summary-reader-scroll")!;
  expect(scroll.textContent).toContain("Body");
  expect(scroll.textContent?.match(/Context summary/g) ?? []).toHaveLength(count);
  if (body.startsWith("```")) expect(scroll.querySelector("code")?.textContent).toContain("# Context summary");
  await userEvent.keyboard("{Escape}");
  await closed();
});

test.each(["compaction", "branch_summary"] as const)("Chinese %s outcome stays visible at 320px without changing reader title", async kind => {
  await page.viewport(320, 844);
  setLanguagePreference("zh");
  try {
    const title = kind === "compaction" ? "上下文摘要" : "分支摘要";
    const { screen } = await harness([{ ...summary, kind, payload: `## ${title}\n\n正文` }]);
    const trigger = document.querySelector<HTMLButtonElement>(".pwa-summary-action")!;
    expect(trigger.textContent).toBe(kind === "compaction" ? "上下文已压缩" : "已生成分支摘要 · 查看摘要");
    expect(trigger.querySelectorAll("svg")).toHaveLength(kind === "compaction" ? 0 : 2);
    expect(Math.round(trigger.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    const text = trigger.querySelector(".mantine-Button-label > span")!;
    const range = document.createRange(); range.selectNodeContents(text);
    const bounds = trigger.getBoundingClientRect();
    for (const rect of range.getClientRects()) {
      expect(Math.round(rect.left)).toBeGreaterThanOrEqual(Math.round(bounds.left));
      expect(Math.round(rect.right)).toBeLessThanOrEqual(Math.round(bounds.right));
      expect(Math.round(rect.bottom)).toBeLessThanOrEqual(Math.round(bounds.bottom));
    }
    await openReader(trigger);
    await expect.element(screen.getByRole("dialog", { name: title, exact: true })).toBeVisible();
    expect(document.querySelector(".pwa-summary-reader-scroll")?.textContent?.trim()).toBe("正文");
    await userEvent.keyboard("{Escape}"); await closed();
  } finally { setLanguagePreference("system"); }
});

test("browser back closes only the branch reader and a later open starts with fresh content", async () => {
  const { update, reading } = await harness([{ ...summary, kind: "branch_summary", payload: "Branch-only original" }]);
  const url = window.location.href;
  expect(document.querySelector(".pwa-summary-action")?.textContent).toBe("Branch summary created · View summary");
  await openReader();
  await expect.poll(() => document.querySelector("[role='dialog']")?.getAttribute("aria-labelledby")).not.toBeNull();
  expect(document.querySelector(".pwa-summary-reader")?.textContent).toContain("Branch-only original");
  window.history.back();
  await closed();
  expect(window.location.href).toBe(url);
  expect(reading).toHaveBeenLastCalledWith(false);
  update([{ ...summary, kind: "branch_summary", payload: { details: "MUST_NOT_RENDER" } }]);
  await openReader();
  expect(document.querySelector(".pwa-summary-reader")?.textContent).toContain("Summary text is unavailable.");
  expect(document.body.textContent).not.toContain("MUST_NOT_RENDER");
  await userEvent.click(document.querySelector<HTMLButtonElement>(".pwa-summary-reader .pwa-tool-reader-close")!);
  await closed();
});

test("provider error entry stays unchanged and legacy messages never reach the reader or clipboard", async () => {
  const { screen } = await harness([oldError]);
  expect(document.querySelector(".pwa-message-list")?.textContent).toBe("Model service error");
  expect(document.querySelector(".pwa-summary-entry[data-compaction]")).toBeNull();
  expect(document.querySelector(".pwa-summary-action .lucide-circle-alert")).not.toBeNull();
  const reader = await openReader();
  const text = "No error details can be safely displayed.";
  expect(reader.querySelector(".pwa-summary-reader-scroll")?.textContent).toBe(text);
  expect(document.body.textContent).not.toMatch(/PRIVATE_TOKEN|429|request body|stack trace/);
  expect(screen.getByRole("button", { name: "Copy reader text" }).query()).toBeNull();
  await userEvent.keyboard("{Escape}");
  await closed();
});

test("provider error details wrap as plain text and never drop a matching title", async () => {
  await page.viewport(320, 844);
  const description = `## Model service error\n\n503 Service Unavailable [status](#status) ![detail](./fixture.png) <strong>${"x".repeat(120)}</strong>`;
  const { screen } = await harness([{ ...error, description, model: "example-model", retry_count: 2 }]);
  const reader = await openReader();
  const scroll = reader.querySelector<HTMLElement>(".pwa-summary-reader-scroll")!;
  const content = scroll.querySelector<HTMLElement>(".pwa-summary-error-text")!;
  const text = `${description}\n\nModel: example-model\nRetry count: 2`;
  expect(content.textContent).toBe(text);
  expect(content.querySelector("a, img, strong")).toBeNull();
  expect(getComputedStyle(content).whiteSpace).toBe("pre-wrap");
  expect(scroll.scrollWidth).toBeLessThanOrEqual(scroll.clientWidth);
  expect(screen.getByRole("button", { name: "Copy reader text" }).query()).toBeNull();
  await userEvent.keyboard("{Escape}");
  await closed();
});

test.each(["remove", "session"])("invalidated summary closes and releases reading with list fallback (%s)", async change => {
  const { update, reading } = await harness([summary]);
  const reader = await openReader();
  // Drawer 挂载后异步接管焦点，先确认焦点已在阅读器内，再验证失效回退。
  await expect.poll(() => reader.contains(document.activeElement)).toBe(true);
  update(change === "remove" ? [{ event_id: "other", session_id: "session", leaf_id: "leaf", timestamp: 2, kind: "compaction", payload: "Other summary", truncated: false }] : [{ ...summary, session_id: "other-session", payload: "Different session" }]);
  await closed();
  expect(reading).toHaveBeenLastCalledWith(false);
  expect(document.activeElement).toBe(document.querySelector(".pwa-message-list"));
});

test("summary preserves another manually expanded group's reading hold until that group closes", async () => {
  const tool: TimelineEvent = { event_id: "reading-tool", session_id: "session", leaf_id: "leaf", timestamp: 0, group_id: "group", kind: "tool", tool_call_id: "reading-tool", tool: "read", args: { path: "pwa/src/components/pwa/summary-reader.tsx" }, status: "complete", result: "Reader-only output", truncated: false };
  const { reading } = await harness([tool, summary]);
  const toggle = document.querySelector<HTMLButtonElement>("button.pwa-process-head")!;
  await userEvent.click(toggle);
  await openReader();
  await userEvent.keyboard("{Escape}");
  await closed();
  expect(reading).toHaveBeenLastCalledWith(true);
  await userEvent.click(toggle);
  expect(reading).toHaveBeenLastCalledWith(false);
});

test("reduced motion uses the existing short fade and closes through the shared shell", async () => {
  await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  try {
    await harness([summary]);
    const reader = await openReader();
    expect(getComputedStyle(reader).transitionProperty).not.toContain("transform");
    expect(parseFloat(getComputedStyle(reader).transitionDuration)).toBeLessThanOrEqual(0.12);
    await userEvent.keyboard("{Escape}");
    await closed();
  } finally {
    await cdp().send("Emulation.setEmulatedMedia", { features: [] });
  }
});

test("mobile summary reuses right-swipe close and status-bar safe-area layout", async () => {
  await page.viewport(390, 844);
  const { reading } = await harness([summary]);
  const root = document.querySelector<HTMLElement>(".pwa-root")!;
  root.style.setProperty("--pwa-safe-top", "24px");
  const trigger = document.querySelector<HTMLButtonElement>(".pwa-summary-action")!;
  await enableTouch();
  try {
    const reader = await openReader(trigger);
    const header = reader.querySelector<HTMLElement>(".pwa-topbar")!;
    expect(Math.round(header.getBoundingClientRect().height)).toBe(72);
    const scroll = reader.querySelector<HTMLElement>(".pwa-summary-reader-scroll")!;
    expect(getComputedStyle(scroll).touchAction).toBe("pan-y");
    // 触控模拟下主指针为粗指针，正文取触控基准 17px（DESIGN「字号与行高」）。
    expect(matchMedia("(pointer: coarse)").matches).toBe(true);
    expect(getComputedStyle(scroll).fontSize).toBe("17px");
    expect(getComputedStyle(scroll).lineHeight).toBe("28.05px");
    await expect.poll(() => reader.hasAttribute("data-pwa-moving")).toBe(false);
    await touchDrag(touchOrigin(scroll, 80, 32), 200, 0);
    await closed();
    expect(reading).toHaveBeenLastCalledWith(false);
    expect(document.activeElement).toBe(trigger);
  } finally {
    root.style.removeProperty("--pwa-safe-top");
    await resetTouch();
  }
});
