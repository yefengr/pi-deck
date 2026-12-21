import { expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import type { AttachmentMetadata } from "@pi-deck/protocol/session";
import type { TimelineEvent } from "@/lib/pi-deck/protocol-v2/schema";
import type { TimelinePending } from "@/lib/pwa/timeline-runtime";
import { renderPwa } from "@/test/browser/render";
import { enableTouch, resetTouch, touchOrigin, touchTap } from "@/test/browser/swipe";
import { PwaUiProvider } from "./pwa-ui-provider";
import { UserMessage, type UploadPresentation } from "./user-message";
import "./timeline-content.css";

const pending: TimelinePending = {
  kind: "pending", id: "request", clientRequestId: "request", requestId: "wire-request",
  text: "Review these files", createdAt: 1, delivery: "pending",
};
const event = {
  kind: "user", event_id: "event", message_id: "message", session_id: "session", leaf_id: "leaf",
  group_id: "group", timestamp: 1, origin: "pwa", sender_ref: "self", status: "committed", delivery: "normal",
  blocks: [{ type: "text", text: pending.text }],
} satisfies Extract<TimelineEvent, { kind: "user" }>;
const metadata = {
  version: 1, client_request_id: pending.clientRequestId, sender_ref: "self", text: pending.text,
  attachments: [{ attachment_id: "saved", file_name: "saved.txt", mime_type: "text/plain", byte_length: 2048, sha256: "a".repeat(64) }],
} satisfies AttachmentMetadata;

function renderMessage(upload: UploadPresentation, value: typeof event | TimelinePending = pending) {
  return <UserMessage value={value} metadata={value.kind === "user" ? metadata : undefined} entering timelineKey="row"
    cold={{ ...upload, unconfirmed: false }} />;
}

test.each([1280, 390])("keeps uploads and per-file actions in the pending bubble before same-node handoff at %ipx", async width => {
  await page.viewport(width, 844);
  const upload: UploadPresentation = {
    clientRequestId: pending.clientRequestId, text: pending.text, onRetry: vi.fn(), onRemove: vi.fn(), disabled: false,
    tiles: [
      { id: "sending", fileName: "sending.txt", byteLength: 2048, status: "uploading", receivedBytes: 512 },
      { id: "retry", fileName: "retry.txt", byteLength: 2048, status: "failed" },
      { id: "saved", fileName: "saved.txt", byteLength: 2048, status: "complete" },
    ],
  };
  const screen = await renderPwa(renderMessage(upload));
  const update = (next: UploadPresentation, value?: typeof event | TimelinePending) =>
    screen.rerender(<PwaUiProvider><div className="pwa-root">{renderMessage(next, value)}</div></PwaUiProvider>);
  try {
    if (width === 390) await enableTouch();
    const pendingBubble = document.querySelector(".pwa-user-bubble-frame")!;
    const ring = screen.getByRole("progressbar", { name: "Upload progress for sending.txt" });
    await expect.element(ring).toHaveAttribute("aria-valuenow", "25");
    expect(pendingBubble.contains(ring.element())).toBe(true);
    const center = (box: DOMRect) => [Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)];
    expect(center(ring.element().getBoundingClientRect())).toEqual(center(ring.element().closest(".pwa-attachment-tile")!.getBoundingClientRect()));
    const retry = screen.getByRole("button", { name: "Retry retry.txt" });
    const remove = screen.getByRole("button", { name: "Remove saved.txt" });
    const cancel = screen.getByRole("button", { name: "Cancel sending.txt" });
    await expect.element(cancel).toBeEnabled();
    await retry.click();
    if (width === 390) await touchTap(touchOrigin(remove.element()));
    else await remove.click();
    expect(upload.onRetry).toHaveBeenCalledExactlyOnceWith("retry");
    await expect.poll(() => vi.mocked(upload.onRemove).mock.calls).toEqual([["saved"]]);

    await update({ ...upload, tiles: upload.tiles.slice(1) });
    const leavingTile = pendingBubble.querySelector('.pwa-attachment-tile[data-presence="leaving"]');
    expect(leavingTile?.hasAttribute("inert")).toBe(true);
    await expect.poll(() => pendingBubble.contains(leavingTile)).toBe(false);
    await update({ ...upload, disabled: true });
    await expect.element(retry).toBeDisabled();
    await expect.element(remove).toBeDisabled();
    await update(upload, event);
    expect(document.querySelector(".pwa-user-bubble-frame")).toBe(pendingBubble);
    expect(pendingBubble.querySelector(".pwa-attachment-tiles")).toBeNull();
    await expect.element(screen.getByRole("group", { name: "saved.txt" })).toBeVisible();
    await expect.element(retry).not.toBeInTheDocument();
    await expect.element(remove).not.toBeInTheDocument();
  } finally {
    await screen.unmount();
    await resetTouch();
    await page.viewport(1280, 900);
  }
});
