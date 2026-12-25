import { useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import type { AttachmentMetadata } from "@pi-deck/protocol/session";
import { getMessages, setLanguagePreference } from "@/lib/i18n";
import type { TimelineEvent } from "@/lib/pi-deck/protocol-v2/schema";
import type { TimelinePending } from "@/lib/pwa/timeline-runtime";
import { timelineActionHeight } from "@/test/browser/button-height";
import { renderPwa } from "@/test/browser/render";
import { resetTouch, touch, touchOrigin } from "@/test/browser/swipe";
import { PublishedFilesProvider, type PublishedFilesView } from "./published-files-context";
import { UserMessage } from "./user-message";
import { MessageCommandCatalog } from "./message-skill";
import "./timeline-content.css";

const POINTER_FINE = "(hover: hover) and (pointer: fine) and (not (any-pointer: coarse))";
const event = {
  kind: "user", event_id: "user-message", message_id: "user-message", session_id: "session", leaf_id: "leaf",
  group_id: "group", timestamp: 1, origin: "pwa", sender_ref: "self", status: "committed", delivery: "normal",
  blocks: [{ type: "text", text: "  Original first block\n" }, { type: "text", text: "Second block " }],
} satisfies Extract<TimelineEvent, { kind: "user" }>;
const metadata = {
  version: 1, client_request_id: "request", sender_ref: "self", text: "  Actual attachment caption\n",
  attachments: [{ attachment_id: "fixture-file", file_name: "fixture.txt", mime_type: "text/plain", byte_length: 4, sha256: "a".repeat(64) }],
} satisfies AttachmentMetadata;
const fixture = { entering: false, timelineKey: "committed-row" };

beforeEach(async () => {
  setLanguagePreference("en");
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await resetTouch();
  await page.viewport(1280, 900);
  setLanguagePreference("system");
});

test("only a confirmed skill opens read-only details, and copies the original invocation rather than the label", async () => {
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const text = "/skill:review check /skill:other";
  const original = { ...event, blocks: [{ type: "text" as const, text }] };
  const screen = await renderPwa(<MessageCommandCatalog value={[{ source: "skill", name: "skill:review", description: "Review the changes" }]}>
    <UserMessage {...fixture} value={original} />
    <UserMessage {...fixture} value={{ ...original, skill_ref: true }} />
  </MessageCommandCatalog>);
  await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
  const trigger = screen.getByRole("button", { name: "View full description of review" });
  expect(trigger.all()).toHaveLength(1);
  expect(trigger.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "review" });
  await expect.element(dialog).toHaveTextContent("Review the changes");
  await expect.element(dialog.getByRole("button", { name: "Use skill" })).not.toBeInTheDocument();
  await dialog.getByRole("button", { name: getMessages().commands.copyInvocation }).click();
  expect(write).toHaveBeenCalledExactlyOnceWith(text);
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveFocus();
});

test.each([
  { name: "skill:review", source: "skill", label: "review", icon: "sparkles" },
  { name: "write-summary", source: "prompt", label: "/write-summary", icon: "file-text" },
  { name: "ReviewNow", source: "extension", label: "/ReviewNow", icon: "puzzle" },
] as const)("pending $source uses the captured invocation but the formal event does not inherit it", async ({ name, source, label, icon }) => {
  const text = `/${name} check\nsecond line`;
  const pending: TimelinePending = {
    kind: "pending", id: "pending", clientRequestId: "request", requestId: "send", text,
    localCommand: { name, source }, delivery: "pending", createdAt: 0,
  };
  function Handoff() {
    const [submitted, submit] = useState(false);
    return <MessageCommandCatalog value={[{ name, source }]}>
      <button onClick={() => submit(true)}>Commit</button>
      <UserMessage {...fixture} value={submitted ? { ...event, blocks: [{ type: "text", text }] } : pending} />
      <UserMessage {...fixture} value={{ ...pending, id: "mismatch", text: `/${name}-other check` }} />
      <UserMessage {...fixture} value={{ ...pending, id: "unconfirmed", localCommand: undefined }} />
    </MessageCommandCatalog>;
  }
  const screen = await renderPwa(<Handoff />);
  const rows = document.querySelectorAll(".pwa-user-row");
  const row = rows[0];
  const reference = row.querySelector(".pwa-message-command");
  expect(reference?.textContent).toBe(label);
  expect(reference?.querySelector(`svg.lucide-${icon}`)).not.toBeNull();
  expect(row.querySelector(".pwa-user-blocks p")?.textContent).toBe(`${label} check\nsecond line`);
  expect(rows[1].querySelector(".pwa-message-command")).toBeNull();
  expect(rows[1].querySelector(".pwa-user-blocks p")?.textContent).toBe(`/${name}-other check`);
  expect(rows[2].querySelector(".pwa-message-command")).toBeNull();
  expect(rows[2].querySelector(".pwa-user-blocks p")?.textContent).toBe(text);
  await screen.getByRole("button", { name: "Commit" }).click();
  expect(document.querySelector(".pwa-user-row")).toBe(row);
  expect(row.querySelector(".pwa-message-command")).toBeNull();
  expect(row.querySelector(".pwa-user-blocks p")?.textContent).toBe(text);
});

test("late attachment metadata replaces the fallback without copying filenames or truncating multiline captions", async () => {
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const text = "/skill:review";
  const value = { ...event, skill_ref: true as const, blocks: [{ type: "text" as const, text: `${text}\nfixture.txt` }] };
  const caption = `${text} check\nsecond line`;
  function LateMetadata() {
    const [bound, bind] = useState(false);
    return <><button onClick={() => bind(true)}>Bind</button>
      <UserMessage {...fixture} value={value} metadata={bound ? { ...metadata, text: caption } : undefined} /></>;
  }
  const screen = await renderPwa(<LateMetadata />);
  const copy = screen.getByRole("button", { name: getMessages().timeline.copyUserMessage });
  await expect.element(copy).not.toBeInTheDocument();
  expect(document.querySelector(".pwa-user-blocks p")?.textContent).toBe("review\nfixture.txt");
  await screen.getByRole("button", { name: "Bind" }).click();
  await expect.element(copy).toBeInTheDocument();
  await userEvent.hover(document.querySelector(".pwa-user-blocks p")!);
  await copy.click();
  expect(write).toHaveBeenCalledExactlyOnceWith(caption);
});

test("desktop actions reveal on bubble hover and keyboard focus without resizing or covering the text", async () => {
  await page.viewport(1280, 900);
  expect(matchMedia(POINTER_FINE).matches).toBe(true);
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const onWithdraw = vi.fn();
  const screen = await renderPwa(<main style={{ width: 600 }}>
    <button type="button">Before message</button>
    <UserMessage {...fixture} value={event} onWithdraw={onWithdraw} />
    <p>Next row</p>
  </main>);
  const before = screen.getByRole("button", { name: "Before message" }).element() as HTMLButtonElement;
  const withdraw = screen.getByRole("button", { name: getMessages().confirm.withdrawConfirm }).element() as HTMLButtonElement;
  const copy = screen.getByRole("button", { name: getMessages().timeline.copyUserMessage }).element() as HTMLButtonElement;
  const row = copy.closest(".pwa-user-row")!;
  const actions = copy.closest(".pwa-user-actions")!;
  const bubble = row.querySelector("article")!;
  const content = row.querySelector(".pwa-user-blocks p")!;
  const next = screen.getByText("Next row").element();
  const geometry = () => [row, bubble, next].map(element => element.getBoundingClientRect().toJSON());
  const opacity = () => getComputedStyle(actions).opacity;
  const hiddenGeometry = geometry();
  const withdrawRect = withdraw.getBoundingClientRect();
  const copyRect = copy.getBoundingClientRect();
  expect(withdraw.querySelector(".lucide-undo-2, .lucide-undo2")).not.toBeNull();
  expect(copyRect.right).toBe(bubble.getBoundingClientRect().right);
  expect(withdrawRect.right).toBeLessThan(copyRect.left);
  expect(withdrawRect.top).toBeGreaterThanOrEqual(bubble.getBoundingClientRect().bottom);
  expect(copyRect.top).toBe(withdrawRect.top);
  for (const button of [withdrawRect, copyRect]) {
    expect(button.width).toBeCloseTo(timelineActionHeight(), 1);
    expect(button.height).toBeCloseTo(timelineActionHeight(), 1);
  }

  await userEvent.hover(before);
  await expect.poll(opacity).toBe("0");
  expect(getComputedStyle(copy).pointerEvents).toBe("none");
  await userEvent.hover(content);
  await expect.poll(opacity).toBe("1");
  expect(geometry()).toEqual(hiddenGeometry);
  const { left, top, width, height } = content.getBoundingClientRect();
  expect(document.elementFromPoint(left + width / 2, top + height / 2)).toBe(content);
  expect(getComputedStyle(content).userSelect).not.toBe("none");
  await userEvent.hover(copy);
  expect(copy.contains(document.elementFromPoint(copyRect.left + copyRect.width / 2, copyRect.bottom - 2))).toBe(true);
  await userEvent.hover(before);
  await expect.poll(opacity).toBe("0");
  expect(geometry()).toEqual(hiddenGeometry);

  before.focus();
  await userEvent.keyboard("{Tab}");
  expect(document.activeElement).toBe(withdraw);
  await expect.poll(opacity).toBe("1");
  await userEvent.keyboard("{Tab}{Enter}");
  expect(document.activeElement).toBe(copy);
  expect(write).toHaveBeenCalledExactlyOnceWith("  Original first block\n\nSecond block ");
  expect(onWithdraw).not.toHaveBeenCalled();
  await expect.poll(() => copy.querySelector(".pwa-copy-icons")?.hasAttribute("data-copied")).toBe(true);
  expect(geometry()).toEqual(hiddenGeometry);

  before.focus();
  await userEvent.hover(content);
  await userEvent.click(copy);
  await userEvent.hover(before);
  expect(document.activeElement).toBe(copy);
  await expect.poll(opacity).toBe("0");
});

test("copy uses the displayed attachment caption, keeps failure local and leaves the card independently clickable", async () => {
  const write = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("clipboard denied"));
  const onReadFile = vi.fn();
  const onWithdraw = vi.fn();
  const view: PublishedFilesView = {
    scopeToken: {}, canFetch: true, active: false, getState: () => undefined,
    open: vi.fn(), cancel: vi.fn(), pin: vi.fn(), unpin: vi.fn(),
  };
  const value = { ...event, blocks: [{ type: "text" as const, text: "Internal attachment path: /fixture/internal/staged.txt" }] };
  const screen = await renderPwa(<PublishedFilesProvider value={view}>
    <UserMessage {...fixture} value={value} metadata={metadata} onReadFile={onReadFile} onWithdraw={onWithdraw} withdrawDisabled />
  </PublishedFilesProvider>);
  const read = screen.getByRole("button", { name: "View fixture.txt" });
  const withdraw = screen.getByRole("button", { name: getMessages().confirm.withdrawConfirm });
  const copy = screen.getByRole("button", { name: getMessages().timeline.copyUserMessage });
  await expect.element(withdraw).toBeDisabled();
  const cardBox = read.element().getBoundingClientRect();
  const copyBox = copy.element().getBoundingClientRect();
  expect(copyBox.top).toBeGreaterThanOrEqual(cardBox.bottom);
  await read.click();
  expect(onReadFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ attachment_id: "fixture-file" }), read.element());
  expect(write).not.toHaveBeenCalled();
  expect(onWithdraw).not.toHaveBeenCalled();
  await copy.click();
  expect(write).toHaveBeenCalledExactlyOnceWith(metadata.text);
  await expect.poll(() => document.querySelector(".pwa-copy-error")?.textContent).toBe(getMessages().workspace.copyFailed);
  expect(copy.element().getBoundingClientRect().toJSON()).toEqual(copyBox.toJSON());
});

test("attachment-only events omit copy but retain withdrawal; pending only has its existing queue action", async () => {
  const onWithdraw = vi.fn();
  const onCancelQueued = vi.fn();
  const value = { ...metadata, text: "" };
  const pending: TimelinePending = {
    kind: "pending", id: "pending", clientRequestId: "queued-id", requestId: "sent-id", text: "Queued text",
    delivery: "accepted", createdAt: 0, cancelable: true,
  };
  const screen = await renderPwa(<>
    <UserMessage {...fixture} value={event} metadata={value} onWithdraw={onWithdraw} />
    <UserMessage {...fixture} value={pending} timelineKey="pending-row" onWithdraw={onWithdraw} onCancelQueued={onCancelQueued} />
  </>);
  const actions = document.querySelectorAll(".pwa-user-actions");
  expect(actions).toHaveLength(1);
  expect(actions[0].querySelectorAll("button")).toHaveLength(1);
  expect(document.querySelector(".pwa-attachment-card")).not.toBeNull();
  await expect.element(screen.getByRole("button", { name: getMessages().timeline.copyUserMessage })).not.toBeInTheDocument();
  const undo = screen.getByRole("button", { name: getMessages().confirm.withdrawConfirm });
  await userEvent.hover(document.querySelector(".pwa-user-bubble-frame")!);
  await undo.click();
  expect(onWithdraw).toHaveBeenCalledExactlyOnceWith({ sessionId: event.session_id, messageId: event.message_id, text: "", attachments: value.attachments }, undo.element());
  await screen.getByRole("button", { name: getMessages().timeline.cancelQueued }).click();
  expect(onCancelQueued).toHaveBeenCalledExactlyOnceWith("queued-id");
});

test("touch actions are visible without hover and copy through the lower edge of the button", async () => {
  await page.viewport(390, 844);
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  expect(matchMedia("(any-pointer: coarse)").matches).toBe(true);
  setLanguagePreference("zh");
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const screen = await renderPwa(<UserMessage {...fixture} value={event} onWithdraw={vi.fn()} />);
  const copy = screen.getByRole("button", { name: "复制消息原文" }).element() as HTMLButtonElement;
  const actions = copy.closest(".pwa-user-actions")!;
  expect(getComputedStyle(actions).opacity).toBe("1");
  expect(getComputedStyle(copy).pointerEvents).toBe("auto");
  expect(copy.getBoundingClientRect().height).toBeCloseTo(timelineActionHeight(), 1);
  const top = copy.getBoundingClientRect().top;
  const feedback = () => getComputedStyle(copy, "::before").backgroundColor;
  const resting = feedback();
  await touch("touchStart", [touchOrigin(copy, undefined, copy.offsetHeight - 2)]);
  await expect.poll(feedback).not.toBe(resting);
  await touch("touchCancel", []);
  await expect.poll(feedback).toBe(resting);
  expect(write).not.toHaveBeenCalled();
  await touch("touchStart", [touchOrigin(copy, undefined, copy.offsetHeight - 2)]);
  await touch("touchEnd", []);
  await expect.poll(() => write.mock.calls).toEqual([["  Original first block\n\nSecond block "]]);
  expect(copy.getBoundingClientRect().top).toBe(top);
});
