import { expect, test } from "vitest";
import { actionReply, blockingSessionAction, stopStillPending, reloadBlocksChat, stopHasEnded, withdrawBlocksChat, type PendingSessionAction, type PendingStop } from "./operation-feedback";
import type { TimelineViewItem } from "./timeline-runtime";

const fresh = (): PendingSessionAction => ({ id: "request", sessionId: "source", action: "session_compact", phase: "pending", startedAt: 1 });
const result = { protocol_version: 2 as const, type: "action_ok" as const, target_channel_id: "channel", in_reply_to: "request", action: "session_compact" as const, phase: "completed" as const };

test("mismatched id or action cannot settle a pending operation", () => {
  const pending = fresh();
  expect(actionReply(pending, { ...result, in_reply_to: "old" })).toBe(pending);
  expect(actionReply(pending, { ...result, action: "thinking_set", thinking_level: "max" })).toBe(pending);
});

test("accepted compact stays pending until its own final result", () => {
  const pending: PendingSessionAction = { ...fresh(), action: "session_compact" };
  const accepted = { ...result, action: "session_compact" as const, phase: "accepted" as const };
  const waiting = actionReply(pending, accepted);
  expect(waiting).toMatchObject({ phase: "accepted" });
  expect(actionReply(waiting, { ...accepted, in_reply_to: "old", phase: "completed" })).toBe(waiting);
  expect(actionReply(waiting, { ...accepted, phase: "completed" })).toBeNull();
  expect(actionReply(waiting, { ...accepted, phase: "cancelled" })).toBeNull();
});

test("reload finishes only for the pending session and its unknown state releases gates without accepting late replies", () => {
  const pending: PendingSessionAction = { ...fresh(), action: "session_reload" };
  const accepted = { ...result, action: "session_reload" as const, session_id: pending.sessionId, phase: "accepted" as const };
  const completed = { ...accepted, phase: "completed" as const };
  const waiting = actionReply(pending, accepted)!;
  expect(waiting.phase).toBe("accepted");
  expect(reloadBlocksChat(waiting)).toBe(true);
  expect(blockingSessionAction(waiting)).toBe("session_reload");
  expect(actionReply(waiting, { ...completed, session_id: "other" })).toBe(waiting);
  expect(actionReply(waiting, completed)).toBeNull();
  const unknown = { ...waiting, phase: "unknown" as const };
  expect(reloadBlocksChat(unknown)).toBe(false);
  expect(blockingSessionAction(unknown)).toBeNull();
  expect(actionReply(unknown, accepted)).toBe(unknown);
  expect(actionReply(unknown, completed)).toBe(unknown);
});

test("withdraw keeps the old connection blocked after completion, but an unconfirmed result cannot lock a new connection", () => {
  const request = { messageId: "old-user", sessionId: "source", text: "old message", channelId: "channel", connectionGeneration: 4, draftKey: "draft" };
  const pending: PendingSessionAction = { ...fresh(), action: "session_message_withdraw", withdrawRequest: request };
  const accepted = { ...result, action: "session_message_withdraw", phase: "accepted", session_id: request.sessionId, message_id: request.messageId } as const;
  const waiting = actionReply(pending, accepted)!;
  const completed = actionReply(waiting, { ...accepted, phase: "completed", draft: { attachments_unavailable: false } })!;
  expect(completed.withdrawRequest?.completed).toBe(true);
  expect(withdrawBlocksChat(completed, 4)).toBe(true);
  expect(actionReply(completed, { ...accepted, phase: "cancelled" })).toBe(completed);
  const unknown = { ...waiting, phase: "unknown" } as const;
  expect(withdrawBlocksChat(unknown, 4)).toBe(true);
  expect(withdrawBlocksChat(unknown, 5)).toBe(false);
  expect(blockingSessionAction(unknown)).toBeNull();
  expect(actionReply(unknown, accepted)).toBe(unknown);
});

test("correlated errors settle unknown operations, without inventing rollback state", () => {
  const pending: PendingSessionAction = { ...fresh(), phase: "unknown" };
  expect(actionReply(pending, { ...result, type: "action_error", error: "safe" })).toBeNull();
});

test("scope cancellation makes duplicate and late replies inert", () => {
  expect(actionReply(null, result)).toBeNull();
});

function runItem(group: string, end = false): TimelineViewItem {
  const event = { event_id: `${group}-${end}`, event_seq: end ? 2 : 1, session_id: "session", leaf_id: "leaf", group_id: group, timestamp: 1 };
  return { kind: "event", event: end ? { ...event, kind: "run_end", status: "complete" } : { ...event, kind: "assistant", status: "complete", blocks: [{ type: "text", text: "output" }] } };
}
const stop: PendingStop = { id: "stop", groupId: "first", sessionId: "session", leafId: "leaf", startedAt: 1, unknown: false };

test("only the same active execution keeps the stop pending, regardless of timeline or background overlap", () => {
  const background = { type: "execution_state", protocol_version: 2, session_id: "session", leaf_id: "next", background_active: true } as const;
  const first = { ...background, group_id: "first" };
  expect(stopStillPending(stop, first)).toBe(true);
  expect(stopStillPending(stop, { ...first, background_active: false })).toBe(true);
  expect(stopStillPending(stop, background)).toBe(false);
  expect(stopStillPending(stop, { ...first, group_id: "second" })).toBe(false);
  expect(stopStillPending({ ...stop, unknown: true }, first)).toBe(false);
  expect(stopStillPending({ ...stop, groupId: undefined }, first)).toBe(false);
  expect(stopStillPending({ ...stop, groupId: undefined }, background)).toBe(true);
  expect(stopStillPending(stop, { ...first, type: "session_ready", target_channel_id: "new", head_seq: 0, self_sender_ref: "me", in_reply_to: "hello" })).toBe(false);
});

test("formal run_end closes only the stop target, even when another group has begun", () => {
  expect(stopHasEnded(stop, [runItem("other", true)])).toBe(false);
  expect(stopHasEnded(stop, [runItem("first", true), runItem("second")])).toBe(true);
  const different = runItem("first", true);
  if (different.kind === "event") different.event.session_id = "different";
  expect(stopHasEnded(stop, [different])).toBe(false);
});
