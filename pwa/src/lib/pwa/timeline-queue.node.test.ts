import { expect, test } from "vitest";
import { USER_MESSAGE_CONFIRMATION_TIMEOUT_MS, QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS, TimelineRuntime, type TimelinePending, type TimelineScope } from "./timeline-runtime";
import { StreamDisplayBuffer } from "./stream-display-buffer";
import { pendingPayloadBytes } from "./timeline-pending";
import type { ServerFrame } from "../pi-deck/protocol-v2/frames";
import { ATTACHMENT_METADATA_TYPE, type AttachmentDescriptor, type TimelineEvent } from "../pi-deck/protocol-v2/schema";

const scope: TimelineScope = { deviceId: "d", endpointId: "e", runtimeInstanceId: "r", sessionId: "s", leafId: "g", selfSenderRef: "owner", channelId: "c" };
type QueueFrame = Extract<ServerFrame, { type: "queued_message_state" }>;
const item: QueueFrame["items"][number] = { id: "q", text: "later", images: [{ mime: "image/png", data: "abc" }], sender_ref: "owner", editable: true, insertable: true, created_at: 1 };
function snapshot(items: QueueFrame["items"], extra: Partial<QueueFrame> = {}): QueueFrame {
  return { protocol_version: 2, type: "queued_message_state", session_id: "s", leaf_id: "g", snapshot_id: "snapshot", chunk_index: 0, final: true, items, ...extra };
}
function queuedRuntime() {
  const runtime = new TimelineRuntime();
  runtime.setScope(scope);
  runtime.sendUser("later", item.images, { clientRequestId: "q", requestId: "send" });
  runtime.receive(snapshot([item]));
  return runtime;
}
function queuedPending(runtime: TimelineRuntime): TimelinePending {
  const pending = runtime.pendingItems.find((candidate) => candidate.clientRequestId === "q");
  if (!pending) throw new Error("Expected queued message.");
  return pending;
}
function confirmCancellation(runtime: TimelineRuntime, clientRequestId = "q") {
  runtime.clearDeliveryStatusQuery(clientRequestId);
  const query = runtime.requestDeliveryStatus(clientRequestId);
  if (!query) throw new Error("Expected a delivery status query.");
  const scope = runtime.currentScope;
  return runtime.receive({ protocol_version: 2, type: "user_message_status", target_channel_id: scope?.channelId ?? "c",
    in_reply_to: query.frame.id, client_request_id: clientRequestId, session_id: scope?.sessionId ?? "s", leaf_id: scope?.leafId ?? "g", status: "cancelled" });
}
function requestInsertion(runtime: TimelineRuntime) {
  const action = runtime.actOnQueued("q", "insert");
  if (!action) throw new Error("Expected insertion request.");
  return action;
}

test("queue snapshots preserve content, honor ownership/editability, and publish only complete chunks", () => {
  const runtime = new TimelineRuntime(); runtime.setScope(scope);
  expect(runtime.receive(snapshot([item], { final: false })).items).toEqual([]);
  runtime.receive(snapshot([{ ...item, id: "other", sender_ref: "other" }, { ...item, id: "flight", editable: false }], { chunk_index: 1 }));
  expect(runtime.pendingItems).toHaveLength(3);
  expect(runtime.pendingItems[0]).toMatchObject({ queued: true, cancelable: true, images: item.images });
  expect(runtime.actOnQueued("other", "insert")).toBeNull();
  expect(runtime.actOnQueued("flight", "cancel")).toBeNull();
  runtime.receive(snapshot([], { session_id: "other" }));
  expect(runtime.pendingItems).toHaveLength(3);
});

test("a queue snapshot ahead of the local tip during a run still marks the sent message as queued", () => {
  const runtime = new TimelineRuntime(); runtime.setScope(scope);
  runtime.sendUser("later", undefined, { clientRequestId: "q", requestId: "send" });
  runtime.receive({ protocol_version: 2, type: "user_message_status", target_channel_id: "c", in_reply_to: "send",
    client_request_id: "q", session_id: "s", leaf_id: "g", status: "accepted" });
  // Pi 输出期间 Extension 已写入下一条消息的 marker，快照 leaf 领先于本端尚未收到正式事件的 tip。
  runtime.receive(snapshot([{ ...item, images: undefined }], { leaf_id: "assistant-marker" }));
  expect(queuedPending(runtime)).toMatchObject({ queued: true, cancelable: true, delivery: "accepted" });
  expect(runtime.currentScope?.leafId).toBe("g");
  expect(runtime.actOnQueued("q", "insert")?.frame).toMatchObject({ type: "queued_message_steer", leaf_id: "g", target_id: "q" });
});

test("queue snapshot evidence requires contiguous chunks and accepts a complete empty snapshot", () => {
  const runtime = new TimelineRuntime(); runtime.setScope(scope);
  const ready = () => expect(runtime).toHaveProperty("queueSnapshotReady", true);
  const waiting = () => expect(runtime).toHaveProperty("queueSnapshotReady", false);
  waiting();
  runtime.receive(snapshot([], { snapshot_id: "orphan", chunk_index: 1 }));
  waiting();
  runtime.receive(snapshot([], { snapshot_id: "gap", final: false }));
  runtime.receive(snapshot([], { snapshot_id: "gap", chunk_index: 2 }));
  waiting();
  runtime.receive(snapshot([], { snapshot_id: "out-of-order", final: false }));
  runtime.receive(snapshot([], { snapshot_id: "out-of-order", chunk_index: 2, final: false }));
  runtime.receive(snapshot([], { snapshot_id: "out-of-order", chunk_index: 1 }));
  waiting();
  runtime.receive(snapshot([], { snapshot_id: "wrong-scope", session_id: "other" }));
  waiting();
  runtime.receive(snapshot([], { snapshot_id: "complete", final: false }));
  waiting();
  runtime.receive(snapshot([], { snapshot_id: "complete", chunk_index: 1 }));
  ready();
  expect(runtime.pendingItems).toEqual([]);
  runtime.markDisconnected();
  waiting();
  // 手动只读查询不依赖自动恢复门禁。
  runtime.setScope(scope);
  runtime.sendUser("manual", undefined, { clientRequestId: "manual", requestId: "manual-send" });
  runtime.markUnknownDelivery("manual");
  expect(runtime.requestDeliveryStatus("manual")).not.toBeNull();
  runtime.receive(snapshot([], { snapshot_id: "empty-final" }));
  ready();
  runtime.prepareLive(scope, 0);
  waiting();
  runtime.receive(snapshot([], { snapshot_id: "new-handshake" }));
  ready();
  runtime.setScope({ ...scope, selfSenderRef: "other-owner" });
  waiting();
  runtime.receive(snapshot([], { snapshot_id: "other-owner" }));
  ready();
  runtime.invalidateScope();
  waiting();
});

test("a capacity-rejected snapshot cannot establish queue snapshot evidence or mutate the queue", () => {
  const runtime = new TimelineRuntime({ maxPayloadBytes: 1 }); runtime.setScope(scope);
  runtime.receive(snapshot([], { snapshot_id: "too-large", final: false }));
  expect(runtime.receive(snapshot([{ ...item, id: "extra" }], { snapshot_id: "too-large", chunk_index: 1 })).pendingCapacityExceeded).toBe(true);
  expect(runtime).toHaveProperty("queueSnapshotReady", false);
  runtime.receive(snapshot([], { snapshot_id: "too-large", chunk_index: 2 }));
  expect(runtime).toHaveProperty("queueSnapshotReady", false);
  expect(runtime.pendingItems).toEqual([]);
  runtime.receive(snapshot([], { snapshot_id: "fits" }));
  expect(runtime).toHaveProperty("queueSnapshotReady", true);
});

test.each(["insert", "cancel"] as const)("%s targets the original queue id and synchronously prevents duplicate actions", (action) => {
  const runtime = queuedRuntime();
  const result = runtime.actOnQueued("q", action)!;
  expect(result.frame).toMatchObject({ type: action === "insert" ? "queued_message_steer" : "queued_message_clear", target_id: "q", channel_id: "c", leaf_id: "g" });
  expect(result.frame).not.toHaveProperty("text");
  expect(runtime.actOnQueued("q", action)).toBeNull();
  expect(runtime.actOnQueued("q", action === "insert" ? "cancel" : "insert")).toBeNull();
  runtime.receive({ protocol_version: 2, type: "protocol_error", in_reply_to: result.frame.id, target_channel_id: "c",
    code: action === "insert" ? "queued_insert_not_applied" : "internal_error", message: "Try again" });
  // 拒绝插入后仍需等待错误之后的权威快照，不能凭点击前的队列状态解锁。
  if (action === "insert") expect(runtime.actOnQueued("q", action)).toBeNull();
  runtime.receive(snapshot([item]));
  expect(runtime.pendingItems[0]).toMatchObject({ delivery: "accepted", queued: true });
  expect(runtime.actOnQueued("q", action)).not.toBeNull();
  const removed = runtime.receive(snapshot([]));
  if (action === "insert") expect(removed.items).toEqual([expect.objectContaining({ insertionStatus: "waiting", queued: false, cancelable: false })]);
  // 取消请求发出后，快照缺席只转未知，仍需明确 cancelled 才能回填。
  else expect(removed.items).toEqual([expect.objectContaining({ delivery: "unknown_delivery", queuedAction: "cancel" })]);
});

test.each(["insert", "cancel"] as const)("a repeated queue snapshot keeps a pending %s action locked", (action) => {
  const runtime = queuedRuntime();
  runtime.actOnQueued("q", action);
  const requestedAt = queuedPending(runtime).insertionRequestedAt;
  runtime.receive(snapshot([item]));
  runtime.receive(snapshot([item]));
  expect(queuedPending(runtime)).toMatchObject({ queued: true, cancelable: true, queuedAction: action });
  expect(runtime.actOnQueued("q", action)).toBeNull();
  if (action === "insert") {
    expect(queuedPending(runtime)).toMatchObject({ insertionStatus: "waiting", insertionRequestedAt: requestedAt });
    expect(runtime.receive(snapshot([])).items).toEqual([expect.objectContaining({ insertionStatus: "waiting", insertionRequestedAt: requestedAt, queued: false })]);
  } else {
    expect(runtime.receive(snapshot([])).items).toEqual([expect.objectContaining({ delivery: "unknown_delivery", queuedAction: "cancel" })]);
  }
});

test.each(["insert", "cancel"] as const)("an in-flight %s rejection releases its lock without restoring editability", (action) => {
  const runtime = queuedRuntime();
  const request = runtime.actOnQueued("q", action)!;
  runtime.receive(snapshot([{ ...item, editable: false }]));
  expect(queuedPending(runtime)).toMatchObject({ queued: true, cancelable: false, queuedAction: action });
  if (action === "insert") expect(queuedPending(runtime)).toMatchObject({ insertionStatus: "waiting" });
  runtime.receive({ protocol_version: 2, type: "protocol_error", in_reply_to: request.frame.id, target_channel_id: "c",
    code: action === "insert" ? "queued_insert_not_applied" : "invalid_message", message: "Already sending" });
  runtime.receive(snapshot([{ ...item, editable: false }]));
  expect(queuedPending(runtime)).toMatchObject({ queued: true, cancelable: false });
  expect(queuedPending(runtime).queuedAction).toBeUndefined();
  if (action === "insert") expect(queuedPending(runtime).insertionStatus).toBeUndefined();
  expect(runtime.actOnQueued("q", action)).toBeNull();
});

test("a failed transport send releases the action while a disconnect never enables a blind resend", () => {
  const runtime = queuedRuntime();
  const action = runtime.actOnQueued("q", "insert")!;
  runtime.releaseQueuedAction(action.frame.id);
  expect(runtime.actOnQueued("q", "insert")).not.toBeNull();
  runtime.markDisconnected();
  runtime.setScope({ ...scope, channelId: "reconnected" });
  expect(runtime.pendingItems[0]).toMatchObject({ queued: false, delivery: "unknown_delivery", insertionStatus: "unconfirmed" });
  expect(runtime.retryFailed("q")).toBeNull();
  expect(runtime.actOnQueued("q", "insert")).toBeNull();
  runtime.receive(snapshot([]));
  expect(runtime.pendingItems).toEqual([expect.objectContaining({ insertionStatus: "unconfirmed", queued: false })]);
});

test("started receipt moves a queued message into the conversation and reconciles its exact formal event", () => {
  const runtime = queuedRuntime();
  runtime.receive({ protocol_version: 2, type: "user_message_started", target_channel_id: "c", in_reply_to: "send", session_id: "s", leaf_id: "g", message: { id: "m", group_id: "group", blocks: [{ type: "text", text: "later" }], origin: "pwa", sender_ref: "owner", delivery: "normal" } });
  runtime.receive(snapshot([]));
  expect(runtime.pendingItems[0]).toMatchObject({ messageId: "m", queued: false, cancelable: false });
  expect(runtime.actOnQueued("q", "insert")).toBeNull();
  const result = runtime.commit({ event_id: "m", message_id: "m", event_seq: 1, session_id: "s", leaf_id: "g", group_id: "group", timestamp: 2, kind: "user", blocks: [{ type: "text", text: "later" }], origin: "pwa", sender_ref: "owner", delivery: "normal", status: "committed" });
  expect(result.items.map((value) => value.kind)).toEqual(["event"]);
  expect(result.observed).toHaveLength(1);
});

test("an accepted query before an editable snapshot restores queue actions on the original bubble", () => {
  const runtime = queuedRuntime();
  const original = queuedPending(runtime);
  runtime.receive(snapshot([]));
  const query = runtime.requestDeliveryStatus("q")!;
  runtime.receive({ protocol_version: 2, type: "user_message_status", target_channel_id: "c", in_reply_to: query.frame.id,
    client_request_id: "q", session_id: "s", leaf_id: "g", status: "accepted" });
  runtime.receive(snapshot([item]));
  expect(queuedPending(runtime)).toBe(original);
  expect(original).toMatchObject({ queued: true, cancelable: true, delivery: "accepted" });
  expect(runtime.actOnQueued("q", "cancel")).not.toBeNull();
});

test("an accepted query does not let an editable snapshot undo an insertion or a started message", () => {
  const runtime = queuedRuntime();
  requestInsertion(runtime);
  runtime.receive(snapshot([]));
  runtime.receive(snapshot([item]));
  expect(queuedPending(runtime)).toMatchObject({ queued: false, insertionStatus: "waiting" });
  runtime.receive({ protocol_version: 2, type: "user_message_status", target_channel_id: "c", in_reply_to: "send",
    client_request_id: "q", session_id: "s", leaf_id: "g", status: "accepted", message_id: "started" });
  runtime.receive(snapshot([item]));
  expect(queuedPending(runtime)).toMatchObject({ queued: false, messageId: "started" });
  expect(runtime.actOnQueued("q", "cancel")).toBeNull();
});

test("a delivery timeout remains visible after the server removes it from the queue", () => {
  const runtime = queuedRuntime();
  runtime.receive({ protocol_version: 2, type: "user_message_status", target_channel_id: "c", in_reply_to: "send", client_request_id: "q", session_id: "s", leaf_id: "g", status: "unknown_delivery" });
  const changed = runtime.receive(snapshot([]));
  expect(changed.items).toEqual([expect.objectContaining({ clientRequestId: "q", delivery: "unknown_delivery", queued: false })]);
});

test("an explicit unknown-delivery receipt turns an insertion into an unconfirmed notice", () => {
  const runtime = queuedRuntime();
  requestInsertion(runtime);
  const changed = runtime.receive({ protocol_version: 2, type: "user_message_status", target_channel_id: "c", in_reply_to: "send", client_request_id: "q", session_id: "s", leaf_id: "g", status: "unknown_delivery" });
  expect(changed.items).toEqual([expect.objectContaining({ clientRequestId: "q", delivery: "unknown_delivery", insertionStatus: "unconfirmed", queued: false, cancelable: false })]);
  expect(runtime.retryFailed("q")).toBeNull();
});

test.each(["endpointId", "runtimeInstanceId", "sessionId", "selfSenderRef"] as const)("disconnecting then changing %s keeps insertion content read-only", (scopeKey) => {
  const runtime = queuedRuntime();
  requestInsertion(runtime);
  const requestedAt = queuedPending(runtime).insertionRequestedAt;
  runtime.markDisconnected();
  runtime.setScope({ ...scope, [scopeKey]: `other-${scopeKey}` });
  const expired = runtime.expireQueuedInsertions((requestedAt ?? 0) + QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS).items;
  const dismissed = runtime.dismissQueuedInsertionNotice("q").items;
  runtime.setScope(scope);
  if (scopeKey === "endpointId") {
    expect(expired).toEqual([]);
    expect(dismissed).toEqual([]);
    // 切换到另一个 Pi 只撤下投影；切回原目标仍恢复原会话的插入状态。
    const restored = queuedPending(runtime);
    expect(restored).toMatchObject({ insertionStatus: "unconfirmed", insertionRequestedAt: requestedAt, queued: false });
    expect(restored.insertionNoticeDismissed).toBeUndefined();
    expect(runtime.retryFailed("q")).toBeNull();
    return;
  }
  expect(expired).toEqual([expect.objectContaining({ scopeInvalid: true })]);
  expect(dismissed).toEqual([expect.objectContaining({ scopeInvalid: true })]);
  expect(runtime.pendingItems).toHaveLength(1);
  expect(runtime.pendingItems[0]).toMatchObject({ scopeInvalid: true, text: item.text, images: item.images });
  expect(runtime.retryFailed("q")).toBeNull();
});

test("disconnecting then advancing the leaf retains insertion state", () => {
  const runtime = queuedRuntime();
  requestInsertion(runtime);
  const requestedAt = queuedPending(runtime).insertionRequestedAt;
  runtime.markDisconnected();
  runtime.setScope({ ...scope, leafId: "next-leaf" });
  expect(runtime.expireQueuedInsertions((requestedAt ?? 0) + QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS).items).toEqual([expect.objectContaining({ clientRequestId: "q", insertionStatus: "unconfirmed" })]);
});

test("display buffer renders insertion metadata changes without requiring new text", () => {
  const runtime = new TimelineRuntime(); runtime.setScope(scope);
  const buffer = new StreamDisplayBuffer();
  const sent = runtime.sendUser("later", undefined, { clientRequestId: "q", requestId: "send" })!;
  buffer.ingest(sent.change.items);
  expect(buffer.ingest(runtime.receive(snapshot([item])).items).shouldRender).toBe(true);
  const action = requestInsertion(runtime);
  const busy = buffer.ingest(action.change.items);
  expect(busy.shouldRender).toBe(true);
  expect(busy.items[0]).toMatchObject({ queued: true, queuedAction: "insert", insertionStatus: "waiting" });
  const awaiting = buffer.ingest(runtime.receive(snapshot([])).items);
  expect(awaiting.shouldRender).toBe(true);
  expect(awaiting.items[0]).toMatchObject({ queued: false, insertionStatus: "waiting" });
  expect(buffer.ingest(runtime.expireQueuedInsertions(Date.now() + QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS).items).shouldRender).toBe(true);
});

test("a snapshot changing only insertable updates display and the runtime gate without changing withdrawal", () => {
  const runtime = new TimelineRuntime(); runtime.setScope(scope);
  const buffer = new StreamDisplayBuffer();
  runtime.sendUser("later", undefined, { clientRequestId: "q", requestId: "send" }, { queueExpected: true });
  expect(runtime.actOnQueued("q", "insert")).toBeNull();
  const plain = { ...item, images: undefined };
  expect(buffer.ingest(runtime.receive(snapshot([plain])).items).items[0]).toMatchObject({ insertable: true, cancelable: true });
  const restricted = buffer.ingest(runtime.receive(snapshot([{ ...plain, insertable: false }])).items);
  expect(restricted.shouldRender).toBe(true);
  expect(restricted.items[0]).toMatchObject({ insertable: false, cancelable: true });
  expect(runtime.actOnQueued("q", "insert")).toBeNull();
  runtime.markDisconnected();
  runtime.setScope({ ...scope, channelId: "reconnected" });
  expect(runtime.actOnQueued("q", "insert")).toBeNull();
  runtime.receive(snapshot([{ ...plain, insertable: false }]));
  expect(queuedPending(runtime)).toMatchObject({ insertable: false, cancelable: true, delivery: "accepted" });
  expect(runtime.actOnQueued("q", "insert")).toBeNull();
  expect(runtime.actOnQueued("q", "cancel")?.frame.type).toBe("queued_message_clear");
});

test("an inserted queued message survives repeated empty snapshots with its text and image", () => {
  const runtime = queuedRuntime();
  const action = requestInsertion(runtime);
  const requestedAt = queuedPending(runtime).insertionRequestedAt;
  expect(requestedAt).toEqual(expect.any(Number));
  runtime.receive(snapshot([]));
  runtime.receive(snapshot([]));
  expect(queuedPending(runtime)).toMatchObject({
    text: "later",
    images: item.images,
    queued: false,
    cancelable: false,
    insertionStatus: "waiting",
    insertionRequestedAt: requestedAt,
  });
  expect(runtime.actOnQueued("q", "insert")).toBeNull();
  expect(runtime.retryFailed("q")).toBeNull();
  expect(action.frame.type).toBe("queued_message_steer");
});

test("insertion confirmation keeps its own deadline after an old queued item leaves the snapshot", () => {
  const runtime = new TimelineRuntime(); runtime.setScope(scope);
  runtime.receive(snapshot([item]));
  requestInsertion(runtime);
  runtime.receive(snapshot([]));
  const requestedAt = queuedPending(runtime).insertionRequestedAt!;
  runtime.expireDeliveryConfirmations(requestedAt);
  expect(queuedPending(runtime)).toMatchObject({ delivery: "accepted", insertionStatus: "waiting" });
  runtime.expireQueuedInsertions(requestedAt + QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS);
  expect(queuedPending(runtime)).toMatchObject({ delivery: "accepted", insertionStatus: "unconfirmed" });
});

test("an insertion becomes unconfirmed at its fixed deadline and after disconnect", () => {
  const runtime = queuedRuntime();
  const action = requestInsertion(runtime);
  const requestedAt = queuedPending(runtime).insertionRequestedAt!;
  expect(runtime.expireQueuedInsertions(requestedAt + QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS - 1).items[0]).toMatchObject({ insertionStatus: "waiting" });
  expect(runtime.expireQueuedInsertions(requestedAt + QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS).items[0]).toMatchObject({ insertionStatus: "unconfirmed", queued: false, cancelable: false });
  expect(runtime.retryFailed("q")).toBeNull();

  const disconnected = queuedRuntime();
  requestInsertion(disconnected);
  disconnected.markDisconnected();
  disconnected.setScope({ ...scope, channelId: "reconnected" });
  expect(queuedPending(disconnected)).toMatchObject({ insertionStatus: "unconfirmed", queued: false, cancelable: false, delivery: "unknown_delivery" });
  disconnected.receive(snapshot([]));
  expect(queuedPending(disconnected)).toMatchObject({ insertionStatus: "unconfirmed", queued: false });
  disconnected.receive(snapshot([item]));
  expect(queuedPending(disconnected)).toMatchObject({ queued: true, cancelable: true });
  expect(queuedPending(disconnected).insertionStatus).toBeUndefined();
  expect(action.frame.type).toBe("queued_message_steer");
});

test.each(["started", "status"] as const)("only an exact %s receipt ends an insertion notice", (receipt) => {
  const runtime = queuedRuntime();
  requestInsertion(runtime);
  runtime.receive(snapshot([]));
  runtime.commit({ event_id: "unrelated", message_id: "unrelated", event_seq: 1, session_id: "s", leaf_id: "g", group_id: "unrelated", timestamp: 2, kind: "user", blocks: [{ type: "text", text: "later" }], origin: "pwa", sender_ref: "owner", delivery: "normal", status: "committed" });
  expect(queuedPending(runtime)).toMatchObject({ insertionStatus: "waiting" });
  if (receipt === "started") {
    runtime.receive({ protocol_version: 2, type: "user_message_started", target_channel_id: "c", in_reply_to: "send", session_id: "s", leaf_id: "g", message: { id: "m", group_id: "group", blocks: [{ type: "text", text: "later" }], origin: "pwa", sender_ref: "owner", delivery: "normal" } });
  } else {
    runtime.receive({ protocol_version: 2, type: "user_message_status", target_channel_id: "c", in_reply_to: "send", client_request_id: "q", session_id: "s", leaf_id: "g", status: "accepted", message_id: "m" });
  }
  expect(queuedPending(runtime)).toMatchObject({ messageId: "m", queued: false, cancelable: false });
  expect(queuedPending(runtime).insertionStatus).toBeUndefined();
  runtime.commit({ event_id: "m", message_id: "m", event_seq: 2, session_id: "s", leaf_id: "g", group_id: "group", timestamp: 3, kind: "user", blocks: [{ type: "text", text: "later" }], origin: "pwa", sender_ref: "owner", delivery: "normal", status: "committed" });
  expect(runtime.pendingItems).toEqual([]);
});

test("queue operation failures only restore editability while the original queue item remains authoritative", () => {
  const runtime = queuedRuntime();
  const first = requestInsertion(runtime);
  runtime.releaseQueuedAction(first.frame.id);
  expect(queuedPending(runtime)).toMatchObject({ queued: true, cancelable: true });
  expect(queuedPending(runtime).insertionStatus).toBeUndefined();

  const late = requestInsertion(runtime);
  runtime.receive(snapshot([]));
  runtime.receive({ protocol_version: 2, type: "protocol_error", in_reply_to: late.frame.id, target_channel_id: "c", code: "internal_error", message: "late operation error" });
  expect(queuedPending(runtime)).toMatchObject({ insertionStatus: "unconfirmed", queued: false, cancelable: false });
  expect(runtime.actOnQueued("q", "insert")).toBeNull();
  expect(runtime.retryFailed("q")).toBeNull();
});

test.each(["empty", "editable", "in-flight"] as const)("an insertion error followed by a %s snapshot keeps content until the outcome is known", (outcome) => {
  const runtime = queuedRuntime();
  const action = requestInsertion(runtime);
  runtime.receive({ protocol_version: 2, type: "protocol_error", in_reply_to: action.frame.id, target_channel_id: "c", code: "queued_insert_not_applied", message: "No longer available to steer" });
  expect(queuedPending(runtime)).toMatchObject({ insertionStatus: "unconfirmed", text: item.text, images: item.images });
  expect(runtime.actOnQueued("q", "insert")).toBeNull();
  const changed = runtime.receive(snapshot(outcome === "empty" ? [] : [{ ...item, editable: outcome === "editable" }]));
  expect(changed.items).toHaveLength(1);
  expect(queuedPending(runtime)).toMatchObject({ text: item.text, images: item.images });
  if (outcome === "empty") {
    expect(queuedPending(runtime)).toMatchObject({ insertionStatus: "unconfirmed", queued: false });
    expect(runtime.retryFailed("q")).toBeNull();
    expect(runtime.receive(snapshot([])).items).toHaveLength(1);
  } else {
    expect(queuedPending(runtime)).toMatchObject({ queued: true, cancelable: outcome === "editable" });
    expect(queuedPending(runtime).insertionStatus).toBeUndefined();
    expect(runtime.actOnQueued("q", "insert") !== null).toBe(outcome === "editable");
  }
});

test("only an exact rejection after insertion timeout can restore actions from the following snapshot", () => {
  const runtime = queuedRuntime();
  const action = requestInsertion(runtime);
  runtime.expireQueuedInsertions(queuedPending(runtime).insertionRequestedAt! + QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS);
  const rejection = { protocol_version: 2, type: "protocol_error", in_reply_to: action.frame.id, target_channel_id: "c",
    code: "queued_insert_not_applied", message: "Not inserted" } as const;
  runtime.receive({ ...rejection, code: "internal_error" });
  runtime.receive({ ...rejection, in_reply_to: "send" });
  runtime.receive({ ...rejection, target_channel_id: "other" });
  runtime.receive(snapshot([item]));
  expect(queuedPending(runtime)).toMatchObject({ insertionStatus: "unconfirmed", cancelable: true, queued: false });
  expect(runtime.actOnQueued("q", "cancel")).toBeNull();
  runtime.receive(rejection);
  expect(runtime.actOnQueued("q", "insert")).toBeNull();
  runtime.receive(snapshot([item]));
  expect(queuedPending(runtime).insertionStatus).toBeUndefined();
  expect(runtime.actOnQueued("q", "insert")).not.toBeNull();
});

test("a late insertion rejection cannot reopen a message that already started", () => {
  const runtime = queuedRuntime();
  const action = requestInsertion(runtime);
  runtime.receive({ protocol_version: 2, type: "user_message_status", target_channel_id: "c", in_reply_to: "send",
    client_request_id: "q", session_id: "s", leaf_id: "g", status: "accepted", message_id: "started" });
  runtime.receive({ protocol_version: 2, type: "protocol_error", in_reply_to: action.frame.id, target_channel_id: "c",
    code: "queued_insert_not_applied", message: "Not inserted" });
  runtime.receive(snapshot([item]));
  expect(queuedPending(runtime)).toMatchObject({ queued: false, messageId: "started" });
  expect(queuedPending(runtime).insertionStatus).toBeUndefined();
  expect(runtime.actOnQueued("q", "cancel")).toBeNull();
});

test("cancelling a queued message keeps it unknown until the host confirms", () => {
  const runtime = queuedRuntime();
  runtime.actOnQueued("q", "cancel");
  expect(runtime.receive(snapshot([])).items).toEqual([expect.objectContaining({ delivery: "unknown_delivery", text: item.text, images: item.images })]);
});

test("dismissing an unconfirmed insertion is local and keeps it out of retry delivery", () => {
  const runtime = queuedRuntime();
  requestInsertion(runtime);
  runtime.markDisconnected();
  runtime.setScope({ ...scope, channelId: "reconnected" });
  const changed = runtime.dismissQueuedInsertionNotice("q");
  expect(changed.items[0]).toMatchObject({ insertionStatus: "unconfirmed", insertionNoticeDismissed: true });
  expect(changed.observed).toEqual([]);
  expect(runtime.retryFailed("q")).toBeNull();
});

test("keeps a locally cancelled message unknown until the host confirms cancellation", () => {
  const runtime = queuedRuntime();
  runtime.actOnQueued("q", "cancel");
  const change = runtime.receive(snapshot([], { snapshot_id: "after-cancel" }));
  // 快照缺席不能单独证明取消成功：保留内容与取消关联，等待明确回执。
  expect(change.cancelledQueued).toBeUndefined();
  expect(runtime.pendingItems[0]).toMatchObject({ delivery: "unknown_delivery", queued: false, queuedAction: "cancel" });
  const query = runtime.requestDeliveryStatus("q")!;
  const confirmed = runtime.receive({ protocol_version: 2, type: "user_message_status", target_channel_id: "c",
    in_reply_to: query.frame.id, client_request_id: "q", session_id: "s", leaf_id: "g", status: "cancelled" });
  expect(confirmed.cancelledQueued).toEqual([{ clientRequestId: "q", text: "later", images: item.images }]);
  expect(runtime.pendingItems).toEqual([expect.objectContaining({ delivery: "cancelled", text: "later", images: item.images })]);
  expect(runtime.confirmCancelledRestore(["q"]).items.filter((item) => item.kind === "pending")).toEqual([]);
});

test("a direct cancellation receipt settles the withdrawal before the snapshot without passing through unknown", () => {
  const runtime = queuedRuntime();
  const action = runtime.actOnQueued("q", "cancel")!;
  // Extension 先回撤回请求的 cancelled，再发不含该项的快照。
  const confirmed = runtime.receive({ protocol_version: 2, type: "user_message_status", target_channel_id: "c",
    in_reply_to: action.frame.id, client_request_id: "q", session_id: "s", leaf_id: "g", status: "cancelled" });
  expect(confirmed.cancelledQueued).toEqual([{ clientRequestId: "q", text: "later", images: item.images }]);
  expect(confirmed.unknown).toEqual([]);
  runtime.confirmCancelledRestore(["q"]);
  const after = runtime.receive(snapshot([], { snapshot_id: "after-cancel" }));
  expect(after.items.filter((entry) => entry.kind === "pending")).toEqual([]);
  expect(after.unknown).toEqual([]);
});

test("a direct cancellation receipt whose restore failed stays cancelled after the snapshot", () => {
  const runtime = queuedRuntime();
  const action = runtime.actOnQueued("q", "cancel")!;
  runtime.receive({ protocol_version: 2, type: "user_message_status", target_channel_id: "c",
    in_reply_to: action.frame.id, client_request_id: "q", session_id: "s", leaf_id: "g", status: "cancelled" });
  runtime.keepCancelledRestore();
  runtime.receive(snapshot([], { snapshot_id: "after-cancel" }));
  expect(runtime.pendingItems).toEqual([expect.objectContaining({ delivery: "cancelled", queued: false, text: "later" })]);
});

function withdrawnByStop(runtime: TimelineRuntime, inReplyTo = "send") {
  // 停止本轮时 Extension 撤回排队与未开始的插入，回执沿用原投递请求的 id，先于快照到达。
  return runtime.receive({ protocol_version: 2, type: "user_message_status", target_channel_id: "c",
    in_reply_to: inReplyTo, client_request_id: "q", session_id: "s", leaf_id: "g", status: "cancelled" });
}

test("stopping the run withdraws a local queued message back into the draft", () => {
  const runtime = queuedRuntime();
  expect(withdrawnByStop(runtime).cancelledQueued).toEqual([{ clientRequestId: "q", text: "later", images: item.images }]);
  runtime.confirmCancelledRestore(["q"]);
  const after = runtime.receive(snapshot([], { snapshot_id: "after-stop" }));
  expect(after.items.filter((entry) => entry.kind === "pending")).toEqual([]);
  expect(after.unknown).toEqual([]);
});

test("stopping the run withdraws an insertion that has not started instead of leaving it waiting", () => {
  const runtime = queuedRuntime();
  requestInsertion(runtime);
  runtime.receive(snapshot([]));
  const requestedAt = queuedPending(runtime).insertionRequestedAt!;
  const withdrawn = withdrawnByStop(runtime);
  expect(withdrawn.cancelledQueued).toEqual([{ clientRequestId: "q", text: "later", images: item.images }]);
  expect(queuedPending(runtime)).toMatchObject({ delivery: "cancelled" });
  expect(queuedPending(runtime).insertionStatus).toBeUndefined();
  runtime.expireQueuedInsertions(requestedAt + QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS);
  expect(queuedPending(runtime).insertionStatus).toBeUndefined();
  runtime.confirmCancelledRestore(["q"]);
  expect(runtime.pendingItems).toEqual([]);
});

test("a stop withdrawal of an own item known only from a snapshot settles it without touching the draft", () => {
  const runtime = new TimelineRuntime(); runtime.setScope(scope);
  runtime.receive(snapshot([item]));
  const withdrawn = withdrawnByStop(runtime, "q");
  expect(withdrawn.cancelledQueued).toBeUndefined();
  expect(queuedPending(runtime)).toMatchObject({ delivery: "cancelled", queued: false, text: "later" });
});

test("keeps a cancelled message content when the host cannot confirm the cancellation", () => {
  const runtime = queuedRuntime();
  runtime.actOnQueued("q", "cancel");
  runtime.receive(snapshot([], { snapshot_id: "after-cancel" }));
  const query = runtime.requestDeliveryStatus("q")!;
  runtime.receive({ protocol_version: 2, type: "user_message_status", target_channel_id: "c",
    in_reply_to: query.frame.id, client_request_id: "q", session_id: "s", leaf_id: "g", status: "not_found" });
  expect(runtime.pendingItems[0]).toMatchObject({ delivery: "unknown_delivery", text: "later", images: item.images });
  expect(runtime.retryFailed("q")).toBeNull();
});

test("does not report a cancellation that the host rejected before the snapshot", () => {
  const runtime = queuedRuntime();
  const request = runtime.actOnQueued("q", "cancel")!;
  // 已开始发送时，错误回执先到并释放取消；随后的快照不再包含它，也不算撤回。
  runtime.receive({ protocol_version: 2, type: "protocol_error", in_reply_to: request.frame.id, target_channel_id: "c", code: "invalid_message", message: "Already sending" });
  expect(runtime.receive(snapshot([], { snapshot_id: "after-error" })).cancelledQueued).toBeUndefined();
});

test("a local queued message missing from the snapshot stays unknown, never cancelled or retried", () => {
  const runtime = queuedRuntime();
  const pending = queuedPending(runtime);
  const changed = runtime.receive(snapshot([], { snapshot_id: "consumed" }));
  expect(changed.cancelledQueued).toBeUndefined();
  expect(runtime.pendingItems).toEqual([pending]);
  expect(pending).toMatchObject({ queued: false, cancelable: false, delivery: "unknown_delivery", text: item.text, images: item.images });
  expect(runtime.retryFailed("q")).toBeNull();
  expect(runtime.requestDeliveryStatus("q")?.frame.type).toBe("user_message_status_request");
});

test("a cancelled query result settles an unknown message instead of leaving it unconfirmed", () => {
  const runtime = queuedRuntime();
  queuedPending(runtime);
  runtime.receive(snapshot([], { snapshot_id: "consumed" }));
  expect(runtime.pendingItems[0]).toMatchObject({ delivery: "unknown_delivery", queued: false });
  const query = runtime.requestDeliveryStatus("q")!;
  const change = runtime.receive({ protocol_version: 2, type: "user_message_status", target_channel_id: "c",
    in_reply_to: query.frame.id, client_request_id: "q", session_id: "s", leaf_id: "g", status: "cancelled" });
  expect(runtime.pendingItems).toEqual([expect.objectContaining({ delivery: "cancelled", clientRequestId: "q" })]);
  expect(change.items.some((item) => item.kind === "pending" && item.clientRequestId === "q")).toBe(true);
  expect(change.cancelledQueued).toBeUndefined();
  expect(runtime.confirmCancelledRestore(["q"]).items.filter((item) => item.kind === "pending")).toEqual([]);
});

test("an in-flight item restored from a snapshot starts its window from local evidence time", () => {
  const runtime = new TimelineRuntime(); runtime.setScope(scope);
  runtime.receive(snapshot([{ ...item, id: "flight", editable: false, created_at: 1 }]));
  const pending = runtime.pendingItems[0]!;
  expect(pending).toMatchObject({ createdAt: 1, queueInFlight: true });
  expect(pending.lastEvidenceAt).toBeGreaterThan(Date.now() - 5_000);
  // 服务端 createdAt 远早于本地时钟也不能让重连后的在途消息立即进入未知。
  runtime.expireDeliveryConfirmations(1 + USER_MESSAGE_CONFIRMATION_TIMEOUT_MS);
  expect(pending.delivery).toBe("accepted");
});

test("an in-flight item restored from a snapshot ignores a future host timestamp", () => {
  const runtime = new TimelineRuntime(); runtime.setScope(scope);
  const future = Date.now() + 60 * 60 * 1000;
  runtime.receive(snapshot([{ ...item, id: "future", editable: false, created_at: future }]));
  const pending = runtime.pendingItems[0]!;
  expect(pending.createdAt).toBe(future);
  const started = pending.confirmationStartedAt!;
  runtime.expireDeliveryConfirmations(started + USER_MESSAGE_CONFIRMATION_TIMEOUT_MS - 1);
  expect(pending.delivery).toBe("accepted");
  runtime.expireDeliveryConfirmations(started + USER_MESSAGE_CONFIRMATION_TIMEOUT_MS);
  expect(pending.delivery).toBe("unknown_delivery");
});

test("real queue waiting does not expire, but the in-flight stage has a bounded confirmation window", () => {
  const runtime = queuedRuntime();
  const pending = queuedPending(runtime);
  runtime.expireDeliveryConfirmations(pending.createdAt + USER_MESSAGE_CONFIRMATION_TIMEOUT_MS * 10);
  expect(pending).toMatchObject({ queued: true, delivery: "accepted" });
  runtime.receive(snapshot([{ ...item, editable: false }]));
  const deadline = Math.max(pending.confirmationStartedAt ?? 0, pending.lastEvidenceAt ?? 0) + USER_MESSAGE_CONFIRMATION_TIMEOUT_MS;
  runtime.expireDeliveryConfirmations(deadline - 1);
  expect(pending.delivery).toBe("accepted");
  runtime.expireDeliveryConfirmations(deadline);
  expect(pending.delivery).toBe("unknown_delivery");
  expect(runtime.pendingItems[0]).toBe(pending);
  expect(runtime.retryFailed("q")).toBeNull();
});

function attachmentDescriptor(attachmentId: string): AttachmentDescriptor {
  return { attachment_id: attachmentId, file_name: `${attachmentId}.png`, mime_type: "image/png", byte_length: 4, sha256: "a".repeat(64), preview: { mime_type: "image/jpeg", data: "aGk=", byte_length: 2, width: 8, height: 8 } };
}
function metadataEvent(eventId: string, clientRequestId: string, senderRef: string, text: string, attachments: AttachmentDescriptor[]): TimelineEvent & { kind: "custom" } {
  return { event_id: eventId, session_id: "s", leaf_id: "g", timestamp: 10, kind: "custom", payload: { custom_type: ATTACHMENT_METADATA_TYPE, data: { version: 1, client_request_id: clientRequestId, sender_ref: senderRef, text, attachments } }, truncated: false };
}

test("late attachment metadata backfills a queued message's text and display previews", () => {
  const runtime = queuedRuntime();
  expect(queuedPending(runtime).attachments).toBeUndefined();
  const changed = runtime.commit(metadataEvent("meta", "q", "owner", "later with files", [attachmentDescriptor("attachment-1")]));
  expect(queuedPending(runtime)).toMatchObject({ text: "later with files", attachments: [attachmentDescriptor("attachment-1")], queued: true, cancelable: true, images: item.images });
  expect(changed.items).toContainEqual(expect.objectContaining({ kind: "pending", clientRequestId: "q", attachments: [attachmentDescriptor("attachment-1")] }));
});

test("attachment metadata bindings do not leak across senders when the queue snapshot arrives later", () => {
  const runtime = new TimelineRuntime(); runtime.setScope(scope);
  runtime.commit(metadataEvent("meta-self", "q", "owner", "self text", [attachmentDescriptor("attachment-1")]));
  runtime.commit(metadataEvent("meta-other", "other", "other", "other text", [attachmentDescriptor("attachment-2")]));
  runtime.sendUser("later", item.images, { clientRequestId: "q", requestId: "send" });
  runtime.receive(snapshot([item, { ...item, id: "other", sender_ref: "other" }]));

  const self = runtime.pendingItems.find((pending) => pending.clientRequestId === "q")!;
  const foreign = runtime.pendingItems.find((pending) => pending.clientRequestId === "other")!;
  expect(self).toMatchObject({ text: "self text", attachments: [attachmentDescriptor("attachment-1")], senderRef: "owner", cancelable: true, images: item.images });
  expect(foreign).toMatchObject({ text: "other text", attachments: [attachmentDescriptor("attachment-2")], senderRef: "other", cancelable: false });
});

test.each(["conflict", "removed", "sender"] as const)("sidecar projection is withdrawn on %s before queued cancellation", (invalidation) => {
  const runtime = new TimelineRuntime(); runtime.setScope(scope);
  runtime.receive(snapshot([item]));
  runtime.commit(metadataEvent("meta-a", "q", "owner", "remote A", [attachmentDescriptor("a")]));
  expect(queuedPending(runtime)).toMatchObject({ text: "remote A", attachments: [attachmentDescriptor("a")] });
  if (invalidation === "conflict") runtime.commit(metadataEvent("meta-b", "q", "owner", "remote B", [attachmentDescriptor("b")]));
  else if (invalidation === "removed") runtime.replaceHistory([]);
  else {
    runtime.receive(snapshot([{ ...item, sender_ref: "other" }]));
    expect(queuedPending(runtime).attachments).toBeUndefined();
    runtime.receive(snapshot([item]));
    runtime.replaceHistory([metadataEvent("foreign", "q", "other", "foreign", [attachmentDescriptor("foreign")])]);
  }
  expect(queuedPending(runtime)).toMatchObject({ text: item.text, images: item.images });
  expect(queuedPending(runtime).attachments).toBeUndefined();
  expect(runtime.actOnQueued("q", "cancel")).not.toBeNull();
  runtime.receive(snapshot([]));
  expect(confirmCancellation(runtime).cancelledQueued).toEqual([{ clientRequestId: "q", text: item.text, images: item.images }]);
});

test.each(["explicit", "disconnect", "protocol-error"] as const)("local original attachment IDs and text survive %s unknown delivery and conflicting sidecars", (unknown) => {
  const runtime = new TimelineRuntime(); runtime.setScope(scope);
  const original = attachmentDescriptor("local");
  const sent = runtime.sendUserWithAttachments("original text", [original], { clientRequestId: "q", requestId: "send" })!;
  runtime.commit(metadataEvent("meta-a", "q", "owner", "remote A", [attachmentDescriptor("a")]));
  if (unknown === "explicit") runtime.markUnknownDelivery("q");
  else if (unknown === "disconnect") { runtime.markDisconnected(); runtime.setScope({ ...scope, channelId: "new" }); }
  else runtime.receive({ protocol_version: 2, type: "protocol_error", in_reply_to: sent.frame.id, target_channel_id: "c", code: "internal_error", message: "Failed" });
  expect(queuedPending(runtime)).toMatchObject({ text: "original text", attachments: [original], delivery: "unknown_delivery" });
  runtime.commit(metadataEvent("meta-b", "q", "owner", "remote B", [attachmentDescriptor("b")]));
  expect(runtime.retryFailed("q")).toBeNull();
  expect(runtime.requestDeliveryStatus("q")?.frame).toMatchObject({ type: "user_message_status_request", client_request_id: "q" });
  runtime.receive(snapshot([{ ...item, text: "server fallback", images: undefined }]));
  expect(queuedPending(runtime)).toMatchObject({ text: "original text", attachments: [original] });
  expect(runtime.actOnQueued("q", "cancel")).not.toBeNull();
  runtime.receive(snapshot([]));
  expect(confirmCancellation(runtime).cancelledQueued).toEqual([{ clientRequestId: "q", text: "original text", attachments: [original] }]);
});

test("retry uses original legacy content, never attachment IDs borrowed from a sidecar", () => {
  const runtime = new TimelineRuntime(); runtime.setScope(scope);
  runtime.sendUser("original", item.images, { clientRequestId: "q", requestId: "send" });
  runtime.commit(metadataEvent("meta-a", "q", "owner", "derived", [attachmentDescriptor("a")]));
  runtime.markDeliveryFailed("q", "transport_unavailable", true);
  const retry = runtime.retryFailed("q")!.frame;
  expect(retry).toMatchObject({ text: "original", images: item.images });
  expect(retry).not.toHaveProperty("attachment_ids");
});

test("sidecar budget includes retained fallback and legacy images, and oversized projections are not kept", () => {
  const base = { text: item.text, images: item.images };
  const derived = { text: "derived", images: item.images, attachments: [attachmentDescriptor("a")] };
  const runtime = new TimelineRuntime({ maxPayloadBytes: pendingPayloadBytes(base) + pendingPayloadBytes(derived) - 1 });
  runtime.setScope(scope);
  runtime.receive(snapshot([item]));
  expect(runtime.commit(metadataEvent("meta-a", "q", "owner", "derived", [attachmentDescriptor("a")])).pendingCapacityExceeded).toBe(true);
  expect(queuedPending(runtime)).toMatchObject(base);
  expect(queuedPending(runtime).attachments).toBeUndefined();
});

test("an in-flight queue item keeps its content and descriptor while leaving the waiting area", () => {
  const runtime = new TimelineRuntime(); runtime.setScope(scope);
  const descriptor = attachmentDescriptor("file");
  runtime.sendUserWithAttachments("later in flight", [descriptor], { clientRequestId: "q", requestId: "send" });
  const flight = runtime.receive(snapshot([
    { id: "q", text: "later in flight", sender_ref: "owner", editable: false, insertable: false, created_at: 1 },
    { id: "peer-flight", text: "peer later", sender_ref: "other", editable: false, insertable: false, created_at: 2 },
    { id: "peer-wait", text: "peer waiting", sender_ref: "other", editable: true, insertable: true, created_at: 3 },
  ]));
  // editable===false 是在途标志，与 sender 归属无关；cancelable 只表示能否操作队列条目。
  expect(flight.items).toEqual([
    expect.objectContaining({ clientRequestId: "q", queued: true, queueInFlight: true, cancelable: false, attachments: [descriptor] }),
    expect.objectContaining({ clientRequestId: "peer-flight", queued: true, queueInFlight: true, cancelable: false }),
    expect.objectContaining({ clientRequestId: "peer-wait", queued: true, cancelable: false }),
  ]);
  expect(flight.items[2]).not.toHaveProperty("queueInFlight");
  // 权威快照恢复可编辑时清空在途标志并回到等待区，queued 仍是真实队列成员身份。
  const requeued = runtime.receive(snapshot([{ id: "q", text: "later in flight", sender_ref: "owner", editable: true, insertable: false, created_at: 1 }], { snapshot_id: "snapshot-2" }));
  expect(requeued.items).toEqual([expect.objectContaining({ clientRequestId: "q", queued: true, cancelable: true, delivery: "accepted" })]);
  expect(requeued.items[0]).not.toHaveProperty("queueInFlight");
});

test("an in-flight item hands off to its formal event without leaving the conversation", () => {
  const runtime = new TimelineRuntime(); runtime.setScope(scope);
  const sent = runtime.sendUser("later", undefined, { clientRequestId: "q", requestId: "send" })!;
  expect(sent.change.items).toHaveLength(1);
  expect(sent.change.items[0]).toMatchObject({ kind: "pending", clientRequestId: "q" });
  expect(sent.change.items[0]).not.toHaveProperty("queueInFlight");
  const queued = { id: "q", text: "later", sender_ref: "owner", editable: true, insertable: true, created_at: 1 };
  runtime.receive(snapshot([queued]));
  const flight = runtime.receive(snapshot([{ ...queued, editable: false }], { snapshot_id: "in-flight" }));
  expect(flight.items[0]).toMatchObject({ id: "pending:q", queueInFlight: true, cancelable: false, delivery: "accepted" });
  expect(flight.items[0]).not.toHaveProperty("messageId");
  const receipt = runtime.receive({ protocol_version: 2, type: "user_message_status", target_channel_id: "c", in_reply_to: "send", session_id: "s", leaf_id: "g", client_request_id: "q", status: "committed", message_id: "m", group_id: "group" });
  expect(receipt.items).toEqual([expect.objectContaining({ id: "pending:q", messageId: "m", delivery: "committed", queued: false })]);
  const drained = runtime.receive(snapshot([], { snapshot_id: "after-commit" }));
  expect(drained.items).toEqual([expect.objectContaining({ id: "pending:q", messageId: "m", delivery: "committed" })]);
  const committed = runtime.commit({ event_id: "m", message_id: "m", event_seq: 1, session_id: "s", leaf_id: "g", group_id: "group", timestamp: 2, kind: "user", blocks: [{ type: "text", text: "later" }], origin: "pwa", sender_ref: "owner", delivery: "normal", status: "committed" });
  expect(committed.items.map((value) => value.kind)).toEqual(["event"]);
});

test("a confirmed cancellation returns the queued message with its attachment previews", () => {
  const runtime = queuedRuntime();
  runtime.commit(metadataEvent("meta", "q", "owner", "later with files", [attachmentDescriptor("attachment-1")]));
  expect(runtime.actOnQueued("q", "cancel")).not.toBeNull();
  runtime.receive(snapshot([], { snapshot_id: "after-cancel" }));
  const change = confirmCancellation(runtime);
  expect(change.cancelledQueued).toEqual([{ clientRequestId: "q", text: "later with files", images: item.images, attachments: [attachmentDescriptor("attachment-1")] }]);
  // 内容保留到调用方确认草稿回填；失败时继续只读展示。
  expect(runtime.pendingItems[0]).toMatchObject({ delivery: "cancelled", attachments: [attachmentDescriptor("attachment-1")] });
  expect(runtime.confirmCancelledRestore(["q"]).items.filter((item) => item.kind === "pending")).toEqual([]);
});

test("a confirmed cancellation whose draft restore failed survives reconnect without falling back to unknown", () => {
  const runtime = new TimelineRuntime();
  runtime.setScope(scope);
  const descriptor = attachmentDescriptor("kept");
  runtime.sendUserWithAttachments("later", [descriptor], { clientRequestId: "q", requestId: "send" });
  runtime.receive(snapshot([{ ...item, images: undefined }]));
  runtime.actOnQueued("q", "cancel");
  runtime.receive(snapshot([], { snapshot_id: "after-cancel" }));
  expect(confirmCancellation(runtime).cancelledQueued).toEqual([expect.objectContaining({ clientRequestId: "q", attachments: [descriptor] })]);
  // 输入区已满等原因无法回填：保留取消结论与附件描述供复制。
  runtime.keepCancelledRestore();
  runtime.markDisconnected();
  runtime.prepareLive({ ...scope, channelId: "reconnected" }, 0);
  runtime.receive(snapshot([], { snapshot_id: "reconnected" }));
  const pending = queuedPending(runtime);
  expect(pending).toMatchObject({ delivery: "cancelled", text: "later", attachments: [descriptor] });
  expect(runtime.expireDeliveryConfirmations(Number.MAX_SAFE_INTEGER).items).toContainEqual(expect.objectContaining({ clientRequestId: "q", delivery: "cancelled" }));
  // 终态不自动或手动重新核对，迟到的未知回执也不能降级。
  expect(runtime.requestDeliveryStatus("q")).toBeNull();
  runtime.receive({ protocol_version: 2, type: "user_message_status", target_channel_id: "reconnected", in_reply_to: "send", client_request_id: "q", session_id: "s", leaf_id: "g", status: "unknown_delivery" });
  expect(pending.delivery).toBe("cancelled");
  expect(runtime.retryFailed("q")).toBeNull();
});

test("an own queue item restored only from a snapshot is kept and checked when the next snapshot omits it", () => {
  const runtime = new TimelineRuntime();
  runtime.setScope(scope);
  runtime.receive(snapshot([{ ...item, id: "mine" }, { ...item, id: "peer", sender_ref: "other-owner" }]));
  expect(runtime.pendingItems.map((pending) => pending.clientRequestId).sort()).toEqual(["mine", "peer"]);
  runtime.receive(snapshot([], { snapshot_id: "consumed" }));
  // 本端消息缺席可能已启动或被取消：保留内容转未知并允许只读核对；其他 Owner 的消息交给正式记录。
  expect(runtime.pendingItems).toEqual([expect.objectContaining({ clientRequestId: "mine", delivery: "unknown_delivery", queued: false, text: item.text, images: item.images })]);
  expect(runtime.requestDeliveryStatus("mine")?.frame).toMatchObject({ type: "user_message_status_request", client_request_id: "mine" });
  expect(runtime.retryFailed("mine")).toBeNull();
});
