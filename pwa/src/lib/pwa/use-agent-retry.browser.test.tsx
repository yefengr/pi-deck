import { useEffect } from "react";
import { expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import { ComposerHint } from "@/components/pwa/composer-hint";
import { en } from "@/lib/i18n/messages/en";
import { zh } from "@/lib/i18n/messages/zh";
import { enableTouch, resetTouch } from "@/test/browser/swipe";
import type { ClientFrame } from "@/lib/pi-deck/protocol-v2/frames";
import { renderPwa } from "@/test/browser/render";
import { OPERATION_CONFIRMATION_TIMEOUT_MS } from "./operation-feedback";
import { useAgentRetry } from "./use-agent-retry";

type Retry = ReturnType<typeof useAgentRetry>;
const scope = { channelId: "channel", sessionId: "session", leafId: null };
const makeId = () => crypto.randomUUID();
const getCancelScope = () => scope;

function Harness({ expose, messages }: { expose: (retry: Retry) => void; messages: typeof en.agentRetry }) {
  const retry = useAgentRetry(makeId, getCancelScope, messages);
  const { hint } = retry;
  useEffect(() => { expose(retry); });
  return hint ? <div className="pwa-composer"><div className="pwa-composer-card"><ComposerHint hint={hint} instant /></div></div> : null;
}

async function setupRetry(send: (frame: ClientFrame) => boolean = () => true, messages = en.agentRetry) {
  let retry!: Retry;
  const screen = await renderPwa(<Harness messages={messages} expose={(value) => { retry = value; }} />);
  const channel = { channelId: scope.channelId, closed: false, send: vi.fn(send) };
  const snapshot = (revision: number, remainingMs: number) => retry.receive({ protocol_version: 2, type: "retry_state", target_channel_id: scope.channelId,
    session_id: scope.sessionId, subscription_id: channel.send.mock.calls[0][0].id, revision, status: "waiting", retry_id: "retry", attempt: 1, max_attempts: 3,
    remaining_ms: remainingMs, can_cancel: true }, channel);
  const cancel = screen.getByRole("button", { name: messages.cancel, exact: true });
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

test.each([
  { width: 390, size: "large", messages: zh.agentRetry, text: "第 1/3 次自动重试，约 9 秒后" },
  { width: 320, size: "xlarge", messages: en.agentRetry, text: "Automatic retry 1/3 in about 9s" },
])("preserves the countdown and action through 10 → 9 at $width px ($size)", async ({ width, size, messages, text }) => {
  await page.viewport(width, 844);
  await enableTouch();
  const { subscribe, cancel, screen, snapshot } = await setupRetry(undefined, messages);
  try {
    document.documentElement.dataset.pwaTextSize = size;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    subscribe();
    snapshot(0, 10_000);
    await expect.element(cancel).toBeVisible();
    const line = document.querySelector(".pwa-composer-countdown")!;
    const seconds = line.querySelector(".pwa-composer-seconds")!;
    const before = seconds.getBoundingClientRect();
    const button = cancel.element();
    const action = button.getBoundingClientRect();
    expect(seconds.textContent).toBe("10");
    expect(getComputedStyle(seconds).fontVariantNumeric).toBe("tabular-nums");
    expect(seconds.parentElement!.getBoundingClientRect().right).toBeLessThanOrEqual(action.left);
    expect(action.height).toBeGreaterThanOrEqual(44);
    if (width === 390) expect(line.firstElementChild!.scrollWidth).toBeLessThanOrEqual(line.firstElementChild!.clientWidth);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect.element(screen.getByText(text)).toBeVisible();
    expect(line.textContent).toBe(text);
    expect(seconds.textContent).toBe("9");
    expect(seconds.getBoundingClientRect().width).toBe(before.width);
    expect(seconds.getBoundingClientRect().right).toBe(before.right);
    expect(cancel.element()).toBe(button);
    expect(button.getBoundingClientRect().left).toBe(action.left);
  } finally {
    vi.useRealTimers();
    await screen.unmount();
    delete document.documentElement.dataset.pwaTextSize;
    await resetTouch();
    await page.viewport(1280, 900);
  }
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
