import { useEffect } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { renderPwa } from "@/test/browser/render";
import { useI18n } from "@/lib/i18n";
import { useSessionActions } from "./use-session-actions";
import { OPERATION_CONFIRMATION_TIMEOUT_MS, operationHint, type PendingSessionAction } from "./operation-feedback";

type Actions = ReturnType<typeof useSessionActions>;
function Harness({ expose, onReady }: { expose: (actions: Actions) => void; onReady?: (pending: PendingSessionAction, sessionId: string) => void }) {
  const actions = useSessionActions(onReady);
  const { t } = useI18n();
  const hint = operationHint(actions.pendingAction, actions.stopRequest, t.operationFeedback);
  useEffect(() => { expose(actions); });
  return <>{hint ? <p>{hint.text}</p> : null}<output data-testid="action">{actions.pendingAction?.phase ?? "none"}</output><output data-testid="stop">{actions.stopRequest ? actions.stopRequest.unknown ? "unknown" : "waiting" : "none"}</output></>;
}
afterEach(() => vi.useRealTimers());

test.each(["result-first", "ready-first", "data-first"])("new-session success callback consumes correlated evidence exactly once: %s", async (order) => {
  let actions!: Actions;
  const onReady = vi.fn();
  const screen = await renderPwa(<Harness expose={value => { actions = value; }} onReady={onReady} />);
  const result = { protocol_version: 2 as const, type: "action_ok" as const, target_channel_id: "channel", in_reply_to: "new", action: "session_new" as const, session_id: "target" };
  try {
    actions.setPendingAction({ id: "new", sessionId: "source", action: "session_new", phase: "pending", startedAt: Date.now() });
    if (order === "result-first") actions.receiveAction(result);
    actions.observeSession("target", false);
    if (order === "ready-first") actions.receiveAction(result);
    actions.disconnectActions();
    expect(onReady).not.toHaveBeenCalled();
    actions.observeSession("target", true);
    if (order === "data-first") actions.receiveAction(result);
    expect(onReady).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "new" }), "target");
    actions.receiveAction(result);
    actions.observeSession("target", true);
    expect(onReady).toHaveBeenCalledTimes(1);
  } finally { await screen.unmount(); }
});


test("a third-session receipt clears the request without invoking the handoff", async () => {
  let actions!: Actions;
  const onReady = vi.fn();
  const screen = await renderPwa(<Harness expose={value => { actions = value; }} onReady={onReady} />);
  try {
    actions.setPendingAction({ id: "new", sessionId: "source", action: "session_new", phase: "pending", startedAt: Date.now() });
    actions.observeSession("visible", true);
    actions.disconnectActions();
    actions.receiveAction({ protocol_version: 2, type: "action_ok", target_channel_id: "channel", in_reply_to: "new", action: "session_new", session_id: "third" });
    expect(actions.pendingActionRef.current).toBeNull();
    expect(onReady).not.toHaveBeenCalled();
  } finally { await screen.unmount(); }
});

test("replacement keeps one creation hint and the original deadline; other actions and stops still go unknown", async () => {
  let actions!: Actions;
  const screen = await renderPwa(<Harness expose={value => { actions = value; }} />);
  const hint = screen.getByText("Creating a new session…", { exact: true });
  try {
    vi.useFakeTimers();
    const startedAt = Date.now();
    actions.setPendingAction({ id: "new", sessionId: "source", action: "session_new", phase: "pending", startedAt });
    actions.setStopRequest({ id: "stop", sessionId: "source", leafId: null, groupId: "group", startedAt, unknown: false });
    await expect.element(hint).toBeVisible();
    await vi.advanceTimersByTimeAsync(OPERATION_CONFIRMATION_TIMEOUT_MS - 500);
    actions.receiveAction({ protocol_version: 2, type: "action_ok", target_channel_id: "channel", in_reply_to: "new", action: "session_new", session_id: "target" });
    actions.disconnectActions({ preserveSessionNew: true });
    expect(actions.stopRequestRef.current?.unknown).toBe(true);
    expect(actions.pendingActionRef.current).toMatchObject({ phase: "accepted", startedAt });
    actions.setStopRequest(null);
    await expect.element(hint).toBeVisible();
    await vi.advanceTimersByTimeAsync(500);
    await expect.element(screen.getByTestId("action")).toHaveTextContent("unknown");
    actions.setPendingAction({ id: "compact", sessionId: "source", action: "session_compact", phase: "pending", startedAt: Date.now() });
    actions.disconnectActions({ preserveSessionNew: true });
    expect(actions.pendingActionRef.current?.phase).toBe("unknown");
  } finally { vi.useRealTimers(); await screen.unmount(); }
});

test("timeout preserves unknown action and stop targets; it never invents failure or clears their lock", async () => {
  let actions!: Actions;
  const screen = await renderPwa(<Harness expose={(value) => { actions = value; }} />);
  try {
    vi.useFakeTimers();
    actions.setPendingAction({ id: "new", sessionId: "session", action: "session_new", phase: "pending", startedAt: Date.now(), projection: [] });
    actions.setStopRequest({ id: "stop", sessionId: "session", leafId: "leaf", groupId: "group", startedAt: Date.now(), unknown: false });
    expect(actions.pendingActionRef.current?.id).toBe("new");
    expect(actions.stopRequestRef.current?.groupId).toBe("group");
    await expect.element(screen.getByTestId("action")).toHaveTextContent("pending");
    await expect.element(screen.getByTestId("stop")).toHaveTextContent("waiting");
    await expect.element(screen.getByText("Requesting stop…", { exact: true })).not.toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(OPERATION_CONFIRMATION_TIMEOUT_MS);
    await expect.element(screen.getByTestId("action")).toHaveTextContent("unknown");
    await expect.element(screen.getByTestId("stop")).toHaveTextContent("unknown");
    expect(actions.pendingActionRef.current?.id).toBe("new");
    expect(actions.stopRequestRef.current?.groupId).toBe("group");
    actions.setStopRequest({ ...actions.stopRequestRef.current!, accepted: true });
    await expect.element(screen.getByText("Stop result not confirmed. Wait for reconnection to check this run.", { exact: true })).toBeVisible();
    expect(screen.getByText("Stop requested. Waiting for this run to end…", { exact: true }).query()).toBeNull();
  } finally { vi.useRealTimers(); await screen.unmount(); }
});

test.each([
  ["session_new", "New session not confirmed. Reconnect to check before creating another."],
  ["session_compact", "Compaction not confirmed. Reconnect to check before compacting again."],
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

test("disconnect preserves new-session evidence, while explicit scope reset rejects late replies", async () => {
  let actions!: Actions;
  const screen = await renderPwa(<Harness expose={(value) => { actions = value; }} />);
  try {
    actions.setPendingAction({ id: "new", sessionId: "session", action: "session_new", phase: "pending", startedAt: Date.now(), projection: [] });
    actions.observeSession("target", true);
    actions.disconnectActions();
    expect(actions.pendingActionRef.current).toMatchObject({ phase: "unknown", readySessionId: "target", dataSessionId: "target" });
    actions.resetActions();
    actions.receiveAction({ protocol_version: 2, type: "action_ok", target_channel_id: "channel", in_reply_to: "new", action: "session_new", session_id: "target" });
    await expect.element(screen.getByTestId("action")).toHaveTextContent("none");
    expect(actions.pendingActionRef.current).toBeNull();
  } finally { await screen.unmount(); }
});
