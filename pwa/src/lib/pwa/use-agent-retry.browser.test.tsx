import { useEffect } from "react";
import { expect, test, vi } from "vitest";
import { en } from "@/lib/i18n/messages/en";
import type { ClientFrame } from "@/lib/pi-deck/protocol-v2/frames";
import { renderPwa } from "@/test/browser/render";
import { OPERATION_CONFIRMATION_TIMEOUT_MS } from "./operation-feedback";
import { useAgentRetry } from "./use-agent-retry";

type Retry = ReturnType<typeof useAgentRetry>;
const scope = { channelId: "channel", sessionId: "session", leafId: null };
const makeId = () => crypto.randomUUID();
const getCancelScope = () => scope;

function Harness({ expose }: { expose: (retry: Retry) => void }) {
  const retry = useAgentRetry(makeId, getCancelScope, en.agentRetry);
  const { hint } = retry;
  useEffect(() => { expose(retry); });
  return hint ? <p>{hint.text}{hint.action && <button type="button" disabled={hint.action.disabled} onClick={hint.action.onAction}>{hint.action.label}</button>}</p> : null;
}

async function setupRetry(send: (frame: ClientFrame) => boolean = () => true) {
  let retry!: Retry;
  const screen = await renderPwa(<Harness expose={(value) => { retry = value; }} />);
  const channel = { channelId: scope.channelId, closed: false, send: vi.fn(send) };
  const snapshot = (revision: number, remainingMs: number) => retry.receive({ protocol_version: 2, type: "retry_state", target_channel_id: scope.channelId,
    session_id: scope.sessionId, subscription_id: channel.send.mock.calls[0][0].id, revision, status: "waiting", retry_id: "retry", attempt: 1, max_attempts: 3,
    remaining_ms: remainingMs, can_cancel: true }, channel);
  const cancel = screen.getByRole("button", { name: "Cancel retry", exact: true });
  return { subscribe: () => retry.subscribe(channel, scope), cancel, channel, screen, snapshot };
}

test("counts down from the snapshot and removes a locally expired action without sending", async () => {
  const { subscribe, cancel, channel, screen, snapshot } = await setupRetry();
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    subscribe();
    snapshot(0, 2_500);
    await expect.element(screen.getByText("Automatic retry 1/3 in about 3s")).toBeVisible();
    const oldButton = cancel.element() as HTMLButtonElement;
    await vi.advanceTimersByTimeAsync(500);
    await expect.element(screen.getByText("Automatic retry 1/3 in about 2s")).toBeVisible();
    await vi.advanceTimersByTimeAsync(2_000);
    oldButton.click();
    await expect.element(cancel).not.toBeInTheDocument();
    await expect.element(screen.getByText(/^Automatic retry/)).not.toBeInTheDocument();
    expect(channel.send).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); await screen.unmount(); }
});

test.each(["send failure", "missing confirmation"])("reports %s without resending, then lets a fresh snapshot replace it", async (failure) => {
  const { subscribe, cancel, channel, screen, snapshot } = await setupRetry((frame) => failure !== "send failure" || frame.type !== "retry_cancel");
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    subscribe();
    snapshot(0, 60_000);
    await expect.element(cancel).toBeEnabled();
    (cancel.element() as HTMLButtonElement).click();
    if (failure === "missing confirmation") {
      await expect.element(cancel).toBeDisabled();
      await vi.advanceTimersByTimeAsync(OPERATION_CONFIRMATION_TIMEOUT_MS);
    }
    await expect.element(screen.getByText("Retry cancellation not confirmed.")).toBeVisible();
    await expect.element(cancel).not.toBeInTheDocument();
    snapshot(1, 10_000);
    await expect.element(screen.getByText("Automatic retry 1/3 in about 10s")).toBeVisible();
    await expect.element(cancel).toBeEnabled();
    expect(channel.send).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); await screen.unmount(); }
});
