import { useEffect } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { renderPwa } from "@/test/browser/render";
import { useI18n } from "@/lib/i18n";
import { useSessionActions } from "./use-session-actions";
import { OPERATION_CONFIRMATION_TIMEOUT_MS, operationHint } from "./operation-feedback";

type Actions = ReturnType<typeof useSessionActions>;
function Harness({ expose }: { expose: (actions: Actions) => void }) {
  const actions = useSessionActions();
  const { t } = useI18n();
  const hint = operationHint(actions.pendingAction, actions.stopRequest, t.operationFeedback);
  useEffect(() => { expose(actions); });
  return <>{hint ? <p>{hint.text}</p> : null}<output data-testid="action">{actions.pendingAction?.phase ?? "none"}</output><output data-testid="stop">{actions.stopRequest ? actions.stopRequest.unknown ? "unknown" : "waiting" : "none"}</output></>;
}
afterEach(() => vi.useRealTimers());

test("compaction settles only its correlated final receipt and ignores duplicates", async () => {
  let actions!: Actions;
  const screen = await renderPwa(<Harness expose={value => { actions = value; }} />);
  const result = { protocol_version: 2 as const, type: "action_ok" as const, target_channel_id: "channel", in_reply_to: "compact", action: "session_compact" as const, phase: "completed" as const };
  try {
    actions.setPendingAction({ id: "compact", sessionId: "source", action: "session_compact", phase: "pending", startedAt: Date.now() });
    actions.receiveAction({ ...result, in_reply_to: "other" });
    expect(actions.pendingActionRef.current?.phase).toBe("pending");
    actions.receiveAction({ ...result, phase: "accepted" });
    expect(actions.pendingActionRef.current?.phase).toBe("accepted");
    actions.receiveAction(result);
    expect(actions.pendingActionRef.current).toBeNull();
    actions.receiveAction(result);
    await expect.element(screen.getByTestId("action")).toHaveTextContent("none");
  } finally { await screen.unmount(); }
});

test("accepted reload keeps its original confirmation deadline", async () => {
  let actions!: Actions;
  const screen = await renderPwa(<Harness expose={value => { actions = value; }} />);
  const hint = screen.getByText("Reloading session resources…", { exact: true });
  try {
    vi.useFakeTimers();
    const startedAt = Date.now();
    actions.setPendingAction({ id: "reload", sessionId: "source", action: "session_reload", phase: "pending", startedAt });
    await expect.element(hint).toBeVisible();
    await vi.advanceTimersByTimeAsync(OPERATION_CONFIRMATION_TIMEOUT_MS - 500);
    actions.receiveAction({ protocol_version: 2, type: "action_ok", target_channel_id: "channel", in_reply_to: "reload", action: "session_reload", session_id: "source", phase: "accepted" });
    expect(actions.pendingActionRef.current).toMatchObject({ phase: "accepted", startedAt });
    await vi.advanceTimersByTimeAsync(500);
    await expect.element(screen.getByTestId("action")).toHaveTextContent("unknown");
    await expect.element(hint).not.toBeInTheDocument();
  } finally { vi.useRealTimers(); await screen.unmount(); }
});

test("timeout preserves unknown action and stop targets; it never invents failure or clears their lock", async () => {
  let actions!: Actions;
  const screen = await renderPwa(<Harness expose={(value) => { actions = value; }} />);
  try {
    vi.useFakeTimers();
    actions.setPendingAction({ id: "compact", sessionId: "session", action: "session_compact", phase: "pending", startedAt: Date.now() });
    actions.setStopRequest({ id: "stop", sessionId: "session", leafId: "leaf", groupId: "group", startedAt: Date.now(), unknown: false });
    expect(actions.pendingActionRef.current?.id).toBe("compact");
    expect(actions.stopRequestRef.current?.groupId).toBe("group");
    await expect.element(screen.getByTestId("action")).toHaveTextContent("pending");
    await expect.element(screen.getByTestId("stop")).toHaveTextContent("waiting");
    await expect.element(screen.getByText("Requesting stop…", { exact: true })).not.toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(OPERATION_CONFIRMATION_TIMEOUT_MS);
    await expect.element(screen.getByTestId("action")).toHaveTextContent("unknown");
    await expect.element(screen.getByTestId("stop")).toHaveTextContent("unknown");
    expect(actions.pendingActionRef.current?.id).toBe("compact");
    expect(actions.stopRequestRef.current?.groupId).toBe("group");
    actions.setStopRequest({ ...actions.stopRequestRef.current!, accepted: true });
    await expect.element(screen.getByText("Stop result not confirmed. Wait for reconnection to check this run.", { exact: true })).toBeVisible();
    expect(screen.getByText("Stop requested. Waiting for this run to end…", { exact: true }).query()).toBeNull();
  } finally { vi.useRealTimers(); await screen.unmount(); }
});

test.each([
  ["session_compact", "Compaction not confirmed. Reconnect to check before compacting again."],
  ["session_reload", "Session reload result not confirmed."],
  ["model_set", "Configuration not confirmed. Reconnect to check the actual model and thinking level."],
  ["thinking_set", "Configuration not confirmed. Reconnect to check the actual model and thinking level."],
] as const)("unknown %s explains its own safe next step without retrying", async (action, message) => {
  let actions!: Actions;
  const screen = await renderPwa(<Harness expose={value => { actions = value; }} />);
  try {
    actions.setPendingAction({ id: "request", sessionId: "session", action, phase: "unknown", startedAt: Date.now() });
    await expect.element(screen.getByText(message, { exact: true })).toBeVisible();
  } finally { await screen.unmount(); }
});

test("disconnect marks pending operations unknown; explicit scope reset rejects late replies", async () => {
  let actions!: Actions;
  const screen = await renderPwa(<Harness expose={(value) => { actions = value; }} />);
  try {
    actions.setPendingAction({ id: "compact", sessionId: "session", action: "session_compact", phase: "pending", startedAt: Date.now() });
    actions.setStopRequest({ id: "stop", sessionId: "session", leafId: null, groupId: "group", startedAt: Date.now(), unknown: false });
    actions.disconnectActions();
    expect(actions.pendingActionRef.current).toMatchObject({ phase: "unknown", sessionId: "session" });
    expect(actions.stopRequestRef.current?.unknown).toBe(true);
    actions.resetActions();
    actions.receiveAction({ protocol_version: 2, type: "action_ok", target_channel_id: "channel", in_reply_to: "compact", action: "session_compact", phase: "completed" });
    await expect.element(screen.getByTestId("action")).toHaveTextContent("none");
    await expect.element(screen.getByTestId("stop")).toHaveTextContent("none");
    expect(actions.pendingActionRef.current).toBeNull();
  } finally { await screen.unmount(); }
});
