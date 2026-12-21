import { expect, test } from "vitest";
import { QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS, TimelineRuntime, type TimelineScope } from "./timeline-runtime";
import { StreamDisplayBuffer } from "./stream-display-buffer";
import { isQueuedMessage } from "./queued-message-display";
import { pendingPayloadBytes } from "./timeline-pending";
import type { ServerFrame } from "../pi-deck/protocol-v2/frames";
import { ATTACHMENT_METADATA_TYPE, MAX_QUEUED_BYTES, MAX_QUEUED_MESSAGES, type AttachmentDescriptor, type TimelineEvent } from "../pi-deck/protocol-v2/schema";
import type { QueueItem, QueueSnapshot } from "./timeline-queue-snapshot";

const scope: TimelineScope = { deviceId: "d", endpointId: "e", runtimeInstanceId: "r", sessionId: "s", leafId: "g", selfSenderRef: "owner", channelId: "c" };
const base = { protocol_version: 2 as const, session_id: "s", leaf_id: "g" };
const direct = { ...base, target_channel_id: "c" };
const own: QueueItem = { id: "worker-1", client_request_id: "q", text: "later", attachment_count: 0, sender_ref: "owner", editable: true, insertable: true, created_at: 1 };
const peer: QueueItem = { id: "q", text: "later", attachment_count: 0, sender_ref: "other", editable: true, insertable: true, created_at: 10 };
const ids = { clientRequestId: "q", requestId: "send" };
const receipt = { ...direct, type: "user_message_status" as const, client_request_id: "q", in_reply_to: "send" };
const formal: TimelineEvent = { event_id: "m", message_id: "m", event_seq: 1, session_id: "s", leaf_id: "advanced", group_id: "group", timestamp: 2, kind: "user", blocks: [{ type: "text", text: "later" }], origin: "pwa", sender_ref: "owner", delivery: "queued", status: "committed" };
const started = { ...direct, type: "user_message_started", in_reply_to: "send", message: { id: "m", group_id: "group", blocks: [{ type: "text", text: "later" }], origin: "pwa", sender_ref: "owner", delivery: "queued" } } as const;
function snapshot(id: number, items: QueueItem[], index = 0, final = true): QueueSnapshot {
  return { ...base, type: "queued_message_state", snapshot_id: String(id), chunk_index: index, final, items };
}
function active() {
  const runtime = new TimelineRuntime();
  runtime.setScope(scope);
  return runtime;
}
function waiting() {
  const runtime = active();
  runtime.sendUser(own.text, undefined, ids, { queueExpected: true });
  runtime.receive(snapshot(1, [own]));
  return runtime;
}
function result(request: string, status: "accepted" | "cancelled" | "not_applied" | "unknown_delivery", target = own.id): Extract<ServerFrame, { type: "queued_message_result" }> {
  return { ...direct, type: "queued_message_result", target_id: target, in_reply_to: request, status };
}
function descriptor(id: string): AttachmentDescriptor {
  return { attachment_id: id, file_name: "file.png", mime_type: "image/png", byte_length: 4, sha256: "a".repeat(64), preview: { mime_type: "image/jpeg", data: "aGk=", byte_length: 2, width: 8, height: 8 } };
}
function metadata(id: string): TimelineEvent {
  return { event_id: id, session_id: "s", leaf_id: "g", timestamp: 10, kind: "custom", payload: { custom_type: ATTACHMENT_METADATA_TYPE, data: { version: 1, client_request_id: "q", sender_ref: "owner", text: "derived", attachments: [descriptor(id)] } }, truncated: false };
}

function permutations<T>(items: T[]): T[][] {
  if (!items.length) return [[]];
  return items.flatMap((item, index) => permutations(items.filter((_, other) => other !== index)).map(rest => [item, ...rest]));
}

test("real queue order replaces optimistic order, preserving private membership and visible identity", () => {
  const runtime = active();
  runtime.sendUser("optimistic", undefined, { clientRequestId: "expected", requestId: "send-other" }, { queueExpected: true });
  runtime.sendUser(own.text, undefined, ids, { queueExpected: true });
  const original = runtime.findPendingOrUnknown("q");
  const secondWindow = { ...own, id: "same-owner", client_request_id: "another-window" };
  runtime.receive(snapshot(1, [peer, secondWindow, own]));
  const [other, sibling, local, expected] = runtime.pendingItems;
  expect(local).toBe(original);
  expect(expected.clientRequestId).toBe("expected");
  expect(runtime.pendingItems.map(row => row.queueId)).toEqual([peer.id, secondWindow.id, own.id, undefined]);
  expect(runtime.currentItems().filter(isQueuedMessage).map(row => row.queueId)).toEqual([peer.id, secondWindow.id, own.id, undefined]);
  expect(new Set(runtime.pendingItems.map(row => row.id)).size).toBe(4);
  for (const row of [other, sibling]) {
    expect(row.clientRequestId).not.toBe("q");
    expect(runtime.findPendingOrUnknown(row.clientRequestId)).toBeUndefined();
    expect(runtime.requestDeliveryStatus(row.clientRequestId)).toBeNull();
    expect(runtime.retryFailed(row.clientRequestId)).toBeNull();
  }
  expect(runtime.requestDeliveryStatus("another-window")).toBeNull();
  expect(runtime.pendingScopes()).toHaveLength(2);
  runtime.receive(snapshot(2, [own, peer]));
  expect(runtime.pendingItems.map(row => row.clientRequestId)).toEqual(["q", other.clientRequestId, "expected"]);
  expect(runtime.actOnQueued("expected", "cancel")).toBeNull();
  const missing = runtime.receive(snapshot(3, []));
  expect(missing.unknown).toEqual([original]);
  expect(runtime.pendingItems).toHaveLength(2);
  expect(original).toMatchObject({ queued: false, cancelable: false, delivery: "unknown_delivery" });
  expect(runtime.requestDeliveryStatus("q")?.frame.client_request_id).toBe("q");
});

test("sender identity is required even when the shared ID, text and client ID collide", () => {
  const runtime = active();
  runtime.sendUser(own.text, undefined, ids);
  runtime.receive(snapshot(1, [{ ...peer, client_request_id: "q" }]));
  const [foreign, local] = runtime.pendingItems;
  expect(foreign).toMatchObject({ senderRef: "other", queued: true, cancelable: true });
  expect(local).toMatchObject({ senderRef: "owner", delivery: "pending" });
  expect(runtime.actOnQueued("q", "cancel")).toBeNull();
  expect(runtime.actOnQueued(foreign.clientRequestId, "cancel")?.frame).toMatchObject({ target_id: peer.id });
  expect(runtime.receive(snapshot(2, [])).items).toEqual([local]);
});

test("complete empty snapshots establish evidence independently of private pending limits", () => {
  const runtime = new TimelineRuntime({ maxEntries: 1, maxPayloadBytes: 32 });
  runtime.setScope(scope);
  runtime.sendUser("local", undefined, ids);
  const states: boolean[] = [];
  const unsubscribe = runtime.subscribeQueueSnapshot(() => states.push(runtime.queueSnapshotReady));
  runtime.receive(snapshot(1, []));
  runtime.receive(snapshot(2, [{ ...peer, text: "b".repeat(40) }], 0, false));
  expect(runtime.pendingItems).toHaveLength(1);
  runtime.receive(snapshot(2, [], 1));
  expect(runtime.pendingItems).toHaveLength(2);
  unsubscribe();
  runtime.markDisconnected();
  expect(states).toEqual([true, false, true]);
  expect(runtime.queueSnapshotReady).toBe(false);
  expect(runtime.pendingItems).toHaveLength(1);
});

test("a 400 KiB fragment and escape-expanded sibling assemble atomically in worker order at the byte limit", () => {
  const runtime = waiting();
  const text = "\"\\\n\t".repeat(100 * 1024);
  const tail = "界".repeat(Math.floor((MAX_QUEUED_BYTES - text.length) / 3));
  runtime.receive(snapshot(9, [{ ...peer, text: "superseded", more: true }], 0, false));
  runtime.receive(snapshot(10, [{ ...peer, text: text.slice(0, 120_000), more: true }], 0, false));
  runtime.receive(snapshot(9, [peer], 1));
  runtime.receive(snapshot(10, [{ ...peer, text: "duplicate first chunk", more: true }], 0, false));
  runtime.receive(snapshot(8, []));
  runtime.receive(snapshot(10, [{ ...peer, text: text.slice(120_000) }], 1, false));
  expect(runtime.pendingItems).toMatchObject([{ queueId: own.id, cancelable: false }]);
  expect(runtime.actOnQueued("q", "cancel")).toBeNull();
  runtime.receive(snapshot(10, [{ ...own, text: tail }], 2));
  expect(runtime.pendingItems.map(row => row.text)).toEqual([text, tail]);
  expect(runtime.queueSnapshotReady).toBe(true);
  runtime.receive(snapshot(9, []));
  runtime.receive(snapshot(10, []));
  expect(runtime.pendingItems).toHaveLength(2);
  const action = runtime.actOnQueued(runtime.pendingItems[0].clientRequestId, "cancel")!;
  expect(runtime.receive(result(action.frame.id, "cancelled", peer.id)).cancelledQueued?.[0].text).toBe(text);
});

test.each(["missing-start", "gap", "metadata", "target", "leaf", "unfinished", "duplicate", "mixed", "count", "bytes"] as const)("%s rejects an incomplete publication without corrupting the last complete snapshot", mode => {
  const runtime = waiting();
  const first = { ...peer, text: "abc", more: true } as const;
  if (mode === "missing-start") runtime.receive(snapshot(2, [], 1));
  else if (mode === "mixed") runtime.receive(snapshot(2, [own, first], 0, false));
  else if (mode === "duplicate") runtime.receive(snapshot(2, [peer, peer]));
  else if (mode === "count") {
    runtime.receive(snapshot(2, Array.from({ length: MAX_QUEUED_MESSAGES }, (_, i) => ({ ...peer, id: String(i) })), 0, false));
    expect(runtime.receive(snapshot(2, [peer], 1)).pendingCapacityExceeded).toBe(true);
  } else {
    runtime.receive(snapshot(2, [first], 0, mode === "unfinished"));
    if (mode === "gap") runtime.receive(snapshot(2, [peer], 2));
    if (mode === "metadata") runtime.receive(snapshot(2, [{ ...peer, created_at: 20 }], 1));
    if (mode === "target") runtime.receive(snapshot(2, [own], 1));
    if (mode === "leaf") runtime.receive({ ...snapshot(2, [peer], 1), leaf_id: "changed" });
    if (mode === "bytes") expect(runtime.receive(snapshot(2, [{ ...peer, text: "界".repeat(MAX_QUEUED_BYTES / 3) }], 1)).pendingCapacityExceeded).toBe(true);
  }
  runtime.receive(snapshot(2, []));
  runtime.receive({ ...snapshot(3, []), session_id: "wrong" });
  expect(runtime.queueResyncRequired).toBe(true);
  expect(runtime.queueSnapshotReady).toBe(false);
  expect(runtime.pendingItems).toMatchObject([{ queueId: own.id, text: own.text, cancelable: false }]);
  expect(runtime.actOnQueued("q", "cancel")).toBeNull();
  runtime.receive(snapshot(3, [own]));
  expect(runtime.queueSnapshotReady).toBe(true);
  expect(runtime.queueResyncRequired).toBe(false);
  expect(runtime.actOnQueued("q", "cancel")).not.toBeNull();
});

test("assembly timeout belongs to a single publication and cannot revive its partial text", () => {
  const runtime = waiting();
  runtime.receive(snapshot(2, [peer], 0, false));
  runtime.receive(snapshot(3, [peer], 0, false));
  runtime.expireQueueSnapshot(2);
  expect(runtime.assemblingQueueSnapshot).toBe(3);
  runtime.expireQueueSnapshot(3);
  runtime.receive(snapshot(3, [], 1));
  expect(runtime.assemblingQueueSnapshot).toBeUndefined();
  expect(runtime.queueResyncRequired).toBe(true);
  expect(runtime.actOnQueued("q", "cancel")).toBeNull();
});

test("only waiting rows can be managed; insertion also requires a matching visible group and an eligible entry", () => {
  const runtime = active();
  runtime.receive({ ...snapshot(1, [peer, { ...own, editable: false }, { ...peer, id: "file", attachment_count: 1, insertable: false }]), leaf_id: "marker" });
  const [candidate, locked, file] = runtime.pendingItems;
  expect(runtime.pendingItems.every(isQueuedMessage)).toBe(true);
  expect(runtime.currentScope?.leafId).toBe("g");
  expect(runtime.actOnQueued(locked.clientRequestId, "cancel")).toBeNull();
  expect(runtime.actOnQueued(file.clientRequestId, "insert", "run")).toBeNull();
  expect(runtime.actOnQueued(candidate.clientRequestId, "insert")).toBeNull();
  expect(runtime.actOnQueued(candidate.clientRequestId, "insert", "run")?.frame).toMatchObject({ type: "queued_message_steer", target_id: peer.id, group_id: "run", leaf_id: "g" });
  expect(runtime.actOnQueued(file.clientRequestId, "cancel")?.frame).toMatchObject({ type: "queued_message_clear", target_id: "file" });
  expect(runtime.nextDeliveryDeadline()).toBeNull();
});

test.each(["insert", "cancel"] as const)("%s locks across repeated snapshots; transport refusal and exact not_applied release only the right target", action => {
  const runtime = waiting();
  const attempt = () => runtime.actOnQueued("q", action, "run");
  const first = attempt()!;
  expect(first.frame).toMatchObject({ type: action === "insert" ? "queued_message_steer" : "queued_message_clear", target_id: own.id, channel_id: "c" });
  expect(first.frame).not.toHaveProperty("text");
  expect(attempt()).toBeNull();
  runtime.releaseQueuedAction(first.frame.id);
  const second = attempt()!;
  runtime.receive(snapshot(2, [own]));
  runtime.receive(snapshot(3, [own]));
  expect(runtime.pendingItems[0]).toMatchObject({ queuedAction: action, queuedActionRequestId: second.frame.id });
  expect(runtime.actOnQueued("q", "cancel")).toBeNull();
  const failure = result(second.frame.id, "not_applied");
  for (const mismatch of [{ target_channel_id: "other" }, { session_id: "other" }, { leaf_id: "different" }, { target_id: peer.id }, { in_reply_to: first.frame.id }]) {
    expect(runtime.receive({ ...failure, ...mismatch }).queueError).toBeUndefined();
    expect(attempt()).toBeNull();
  }
  expect(runtime.receive(failure).queueError).toBe("not_applied");
  expect(runtime.receive(failure).queueError).toBeUndefined();
  expect(attempt()).not.toBeNull();
});

test.each(["insert", "cancel"] as const)("unknown %s result never resends; only a fresh editable snapshot can permit a new attempt", action => {
  const runtime = waiting();
  const attempt = runtime.actOnQueued("q", action, "run")!;
  const change = runtime.receive(result(attempt.frame.id, "unknown_delivery"));
  expect(change.queueError).toBe("unknown_delivery");
  expect(change.cancelledQueued).toBeUndefined();
  expect(runtime.actOnQueued("q", action, "run")).toBeNull();
  expect(runtime.retryFailed("q")).toBeNull();
  runtime.receive(snapshot(2, [{ ...own, editable: false }]));
  expect(runtime.actOnQueued("q", action, "run")).toBeNull();
  runtime.receive(snapshot(3, [own]));
  expect(runtime.actOnQueued("q", action, "run")).not.toBeNull();
});

test.each(permutations(["snapshot", "original", "result"] as const).map(order => [order] as const))("local withdrawal settles exactly once in order %j", order => {
  const runtime = waiting();
  const request = runtime.actOnQueued("q", "cancel")!.frame.id;
  const replies = { snapshot: snapshot(2, []), original: { ...receipt, status: "cancelled" as const }, result: result(request, "cancelled") };
  for (const step of order) {
    const change = runtime.receive(replies[step]);
    if (step === "result") {
      expect(change.cancelledQueued).toEqual([{ clientRequestId: "q", requestId: request, text: own.text }]);
      expect(runtime.keepCancelledRestore().items).toMatchObject([{ delivery: "cancelled", text: own.text }]);
      expect(runtime.confirmCancelledRestore(["q"]).items).toEqual([]);
    } else expect(change.cancelledQueued).toBeUndefined();
    expect(runtime.receive(replies[step]).cancelledQueued).toBeUndefined();
  }
  expect(runtime.pendingItems).toEqual([]);
  expect(runtime.pendingScopes()).toEqual([]);
  expect(runtime.requestDeliveryStatus("q")).toBeNull();
});

test.each(permutations(["snapshot", "original", "formal", "result"] as const).map(order => [order] as const))("inserted send observes one exact formal event in order %j", order => {
  const runtime = waiting();
  const request = runtime.actOnQueued("q", "insert", "run")!.frame.id;
  const replies = { snapshot: snapshot(2, []), original: { ...receipt, status: "committed" as const, message_id: "m", group_id: "group" }, result: result(request, "accepted") };
  const observed = order.flatMap(step => {
    const change = step === "formal" ? runtime.commit(formal) : runtime.receive(replies[step]);
    expect(change.cancelledQueued).toBeUndefined();
    expect(change.queueError).toBeUndefined();
    return change.observed;
  });
  expect(observed).toEqual([expect.objectContaining({ client_request_id: "q", message_id: "m", status: "committed" })]);
  expect(runtime.pendingItems).toEqual([]);
  expect(runtime.currentItems()).toMatchObject([{ kind: "event", event: formal }]);
  expect(runtime.receive(replies.original).observed).toEqual([]);
  expect(runtime.receive(replies.result).observed).toEqual([]);
});

test.each(["started", "committed", "cancelled", "handled"] as const)("late staged snapshot cannot resurrect a %s send after its exact receipt", status => {
  const runtime = active();
  runtime.sendUser(own.text, undefined, ids);
  runtime.receive(snapshot(1, [own], 0, false));
  if (status === "started") runtime.receive({ ...started, message: { ...started.message, blocks: [...started.message.blocks] } });
  else if (status === "committed") runtime.receive({ ...receipt, status, message_id: "m" });
  else runtime.receive({ ...receipt, status });
  if (status === "committed" || status === "started") expect(runtime.commit(formal).observed).toHaveLength(1);
  runtime.receive(snapshot(1, [], 1));
  expect(runtime.pendingItems).toEqual([]);
  expect(runtime.actOnQueued("q", "cancel")).toBeNull();
});

test("a private query issued while cancelling may settle after the operation result, without a second restore", () => {
  const runtime = waiting();
  const request = runtime.actOnQueued("q", "cancel")!.frame.id;
  runtime.receive(snapshot(2, []));
  const query = runtime.requestDeliveryStatus("q")!;
  expect(runtime.receive(result(request, "cancelled")).cancelledQueued).toHaveLength(1);
  runtime.confirmCancelledRestore(["q"]);
  const settled = runtime.receive({ ...receipt, in_reply_to: query.frame.id, status: "cancelled" });
  expect(settled.cancelledQueued).toBeUndefined();
  expect(runtime.findPendingOrUnknown("q")).toBeUndefined();
});

test("private receipt and query never masquerade as operation confirmations, even during withdrawal", () => {
  const runtime = waiting();
  const request = runtime.actOnQueued("q", "cancel")!.frame.id;
  const forged = runtime.receive({ ...receipt, in_reply_to: request, status: "cancelled" });
  expect(forged.cancelledQueued).toBeUndefined();
  expect(runtime.pendingItems[0].queuedAction).toBe("cancel");
  runtime.receive(snapshot(2, []));
  const query = runtime.requestDeliveryStatus("q")!;
  const settled = runtime.receive({ ...receipt, in_reply_to: query.frame.id, status: "cancelled" });
  expect(settled.cancelledQueued).toBeUndefined();
  expect(settled.items).toEqual([]);
  expect(runtime.receive(result(request, "accepted")).cancelledQueued).toBeUndefined();
  expect(runtime.receive(result(request, "cancelled")).cancelledQueued?.[0].requestId).toBe(request);
});

test.each([false, true])("stop or peer cancellation never fills the original sender's draft (insert=%s)", inserting => {
  const runtime = waiting();
  if (inserting) runtime.actOnQueued("q", "insert", "group");
  const withdrawn = runtime.receive({ ...receipt, status: "cancelled" });
  expect(withdrawn.cancelledQueued).toBeUndefined();
  expect(withdrawn.items).toEqual([]);
  expect(runtime.receive(snapshot(2, [])).items).toEqual([]);
  expect(runtime.expireQueuedInsertions(Number.MAX_SAFE_INTEGER).items).toEqual([]);
});

test("cross-owner cancel retains only the frozen text and newly scoped descriptors, without a private send", () => {
  const runtime = active();
  const file = { ...peer, attachment_count: 1, insertable: false };
  runtime.receive(snapshot(1, [file]));
  const key = runtime.pendingItems[0].clientRequestId;
  const request = runtime.actOnQueued(key, "cancel")!.frame.id;
  runtime.receive(snapshot(2, [{ ...file, text: "later publication" }]));
  expect(runtime.receive(snapshot(3, [])).items).toEqual([]);
  expect(runtime.pendingScopes()).toEqual([]);
  expect(runtime.requestDeliveryStatus(key)).toBeNull();
  const attachments = { upload_scope: "new-scope", items: [descriptor("new")] };
  const frame = { ...direct, type: "queued_message_result", status: "cancelled", target_id: peer.id, in_reply_to: request, attachments } as const;
  const accepted = runtime.receive(frame);
  expect(accepted.cancelledQueued).toEqual([{ requestId: request, clientRequestId: key, text: peer.text, attachments: attachments.items, uploadScope: "new-scope" }]);
  expect(runtime.receive(frame).cancelledQueued).toBeUndefined();
  expect(runtime.findPendingOrUnknown(key)).toBeUndefined();
  runtime.keepCancelledRestore();
  runtime.markDisconnected();
  runtime.prepareLive({ ...scope, channelId: "next" }, 0);
  runtime.receive(snapshot(4, []));
  expect(runtime.pendingItems).toMatchObject([{ delivery: "cancelled", text: peer.text, attachments: attachments.items }]);
  expect(runtime.retryFailed(key)).toBeNull();
  expect(runtime.confirmCancelledRestore([key]).items).toEqual([]);
});

test.each(["disconnect", "detachLive", "reset", "same-channel", "new-channel", "new-runtime", "owner"] as const)("%s invalidates old operations and prevents a stale snapshot or result from being consumed", boundary => {
  const runtime = waiting();
  const request = runtime.actOnQueued("q", "cancel")!.frame.id;
  const response = result(request, "cancelled");
  runtime.receive(snapshot(2, [own], 0, false));
  if (boundary === "disconnect") runtime.markDisconnected();
  if (boundary === "detachLive") runtime.detachLive();
  if (boundary === "reset") runtime.invalidateScope();
  const next = { ...scope, ...(boundary === "new-runtime" && { runtimeInstanceId: "next" }),
    ...(boundary === "owner" && { selfSenderRef: "new-owner" }), ...(boundary === "new-channel" && { channelId: "new-channel" }) };
  if (boundary === "disconnect" || boundary === "detachLive" || boundary === "reset") {
    expect(runtime.receive(response).cancelledQueued).toBeUndefined();
    runtime.receive(snapshot(3, [own]));
    expect(runtime.queueSnapshotReady).toBe(false);
  }
  runtime.setScope(next);
  expect(runtime.receive({ ...response, target_channel_id: next.channelId }).cancelledQueued).toBeUndefined();
  expect(runtime.actOnQueued("q", "cancel")).toBeNull();
  if (boundary === "new-runtime") runtime.receive(snapshot(1, [peer]));
  else {
    runtime.receive(snapshot(2, [], 1));
    runtime.receive(snapshot(1, [own]));
    expect(runtime.queueSnapshotReady).toBe(false);
    runtime.receive(snapshot(4, [peer]));
  }
  expect(runtime.queueSnapshotReady).toBe(true);
  expect(runtime.pendingItems.filter(isQueuedMessage)).toMatchObject([{ queueId: peer.id }]);
});

test("an old send cannot be retargeted by a new channel or tip, but its current status query still works", () => {
  const runtime = waiting();
  runtime.markDisconnected();
  expect(runtime.receive({ ...receipt, status: "cancelled" }).items).toHaveLength(1);
  runtime.prepareLive({ ...scope, channelId: "new" }, 0);
  runtime.commit(formal);
  const forged = { ...receipt, target_channel_id: "new", status: "committed" as const, message_id: "m" };
  expect(runtime.receive(forged).observed).toEqual([]);
  const query = runtime.requestDeliveryStatus("q")!;
  expect(runtime.receive({ ...forged, in_reply_to: query.frame.id }).observed).toHaveLength(1);
});

test("a local withdrawal whose private receipt is lost cannot leak into retries, counts or later channels", () => {
  const runtime = waiting();
  const request = runtime.actOnQueued("q", "cancel")!.frame.id;
  runtime.receive(result(request, "cancelled"));
  runtime.confirmCancelledRestore(["q"]);
  runtime.receive({ ...receipt, status: "rejected", code: "queue_full", retryable: true });
  expect(runtime.requestDeliveryStatus("q")).toBeNull();
  expect(runtime.retryFailed("q")).toBeNull();
  expect(runtime.pendingScopes()).toEqual([]);
  runtime.markDisconnected();
  runtime.prepareLive(scope, 0);
  expect(runtime.findPendingOrUnknown("q")).toBeUndefined();
  expect(runtime.pendingItems).toEqual([]);
});

test("foreign formal evidence cannot acknowledge a private send even when a message ID matches", () => {
  const runtime = waiting();
  runtime.receive({ ...receipt, status: "committed", message_id: "m" });
  expect(runtime.commit({ ...formal, sender_ref: "other" }).observed).toEqual([]);
  expect(runtime.pendingItems).toMatchObject([{ messageId: "m", queued: false }]);
});

test("an insertion can be dismissed when delivery becomes unknown without a transport reply", () => {
  const runtime = waiting();
  runtime.actOnQueued("q", "insert", "group");
  expect(runtime.markUnknownDelivery("q").items).toMatchObject([{ insertionStatus: "unconfirmed" }]);
  const [waitingRow] = runtime.dismissQueuedInsertionNotice("q").items;
  expect(waitingRow).toMatchObject({ queued: true, cancelable: false });
  expect(waitingRow).not.toHaveProperty("insertionNoticeDismissed");
  expect(runtime.actOnQueued("q", "cancel")).toBeNull();
});

test("ignoring an insertion notice does not hide a shared row or enable conflicting actions", () => {
  const runtime = active();
  runtime.receive(snapshot(1, [peer]));
  const key = runtime.pendingItems[0].clientRequestId;
  runtime.actOnQueued(key, "insert", "group");
  runtime.expireQueuedInsertions(Number.MAX_SAFE_INTEGER);
  runtime.dismissQueuedInsertionNotice(key);
  const [row] = runtime.receive(snapshot(2, [peer])).items;
  expect(row).toMatchObject({ queued: true, cancelable: false, queueId: peer.id });
  expect(row).not.toHaveProperty("insertionNoticeDismissed");
  expect(row).not.toHaveProperty("insertionStatus");
  expect(runtime.actOnQueued(key, "cancel")).toBeNull();
});

test("a queue-only insertion has no private delivery query and a late result ends the unconfirmed notice", () => {
  const runtime = active();
  runtime.receive(snapshot(1, [peer]));
  const key = runtime.pendingItems[0].clientRequestId;
  const action = runtime.actOnQueued(key, "insert", "run")!;
  const requested = runtime.pendingItems[0].insertionRequestedAt!;
  runtime.receive(snapshot(2, []));
  runtime.expireQueuedInsertions(requested + QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS - 1);
  expect(runtime.pendingItems).toMatchObject([{ insertionStatus: "waiting" }]);
  runtime.expireQueuedInsertions(requested + QUEUED_INSERTION_CONFIRMATION_TIMEOUT_MS);
  expect(runtime.pendingItems).toMatchObject([{ insertionStatus: "unconfirmed" }]);
  expect(runtime.requestDeliveryStatus(key)).toBeNull();
  expect(runtime.receive(result(action.frame.id, "accepted", peer.id)).items).toEqual([]);
});

test("a local insertion stays read-only across disconnect and only a fresh snapshot unlocks it", () => {
  const runtime = waiting();
  runtime.actOnQueued("q", "insert", "run");
  runtime.markDisconnected();
  runtime.setScope({ ...scope, channelId: "new" });
  expect(runtime.pendingItems).toMatchObject([{ insertionStatus: "unconfirmed", delivery: "unknown_delivery", queued: false }]);
  expect(runtime.retryFailed("q")).toBeNull();
  expect(runtime.dismissQueuedInsertionNotice("q").items).toMatchObject([{ insertionNoticeDismissed: true }]);
  runtime.receive(snapshot(2, [own]));
  expect(runtime.pendingItems[0].insertionStatus).toBeUndefined();
  expect(runtime.actOnQueued("q", "cancel")?.frame.channel_id).toBe("new");
});

test("stream display reacts to insertability, in-progress and unconfirmed changes with no new text", () => {
  const runtime = waiting();
  const buffer = new StreamDisplayBuffer();
  buffer.ingest(runtime.currentItems());
  expect(buffer.ingest(runtime.receive(snapshot(2, [{ ...own, insertable: false }])).items).shouldRender).toBe(true);
  expect(runtime.actOnQueued("q", "insert", "group")).toBeNull();
  buffer.ingest(runtime.receive(snapshot(3, [own])).items);
  const busy = buffer.ingest(runtime.actOnQueued("q", "insert", "group")!.change.items);
  expect(busy.shouldRender).toBe(true);
  expect(busy.items).toMatchObject([{ queuedAction: "insert", insertionStatus: "waiting" }]);
  expect(buffer.ingest(runtime.receive(snapshot(4, [])).items).shouldRender).toBe(true);
  expect(buffer.ingest(runtime.expireQueuedInsertions(Number.MAX_SAFE_INTEGER).items).shouldRender).toBe(true);
});

test.each(["explicit", "disconnect", "protocol-error"] as const)("original attachment IDs survive %s and conflicting sidecars but never become withdrawal credentials", mode => {
  const runtime = active();
  const original = descriptor("local");
  runtime.sendUserWithAttachments("original", [original], ids);
  runtime.commit(metadata("other"));
  if (mode === "explicit") runtime.markUnknownDelivery("q");
  else if (mode === "disconnect") { runtime.markDisconnected(); runtime.setScope(scope); }
  else runtime.receive({ protocol_version: 2, type: "protocol_error", target_channel_id: "c", in_reply_to: "send", code: "internal_error", message: "error" });
  expect(runtime.pendingItems).toMatchObject([{ delivery: "unknown_delivery", text: "original", attachments: [original] }]);
  runtime.receive(snapshot(1, [{ ...own, text: "original", attachment_count: 1, insertable: false }]));
  runtime.commit(metadata("other-2"));
  expect(runtime.pendingItems).toMatchObject([{ queued: true, text: "original", attachments: [original] }]);
  const request = runtime.actOnQueued("q", "cancel")!.frame.id;
  const cancellation = runtime.receive({ ...direct, type: "queued_message_result", status: "cancelled", target_id: own.id, in_reply_to: request,
    attachments: { upload_scope: "new", items: [descriptor("leased")] } });
  expect(cancellation.cancelledQueued).toEqual([{ text: "original", attachments: [descriptor("leased")], uploadScope: "new", clientRequestId: "q", requestId: request }]);
});

test.each(["early", "late"] as const)("%s sidecars never replace snapshot text or leak previews to shared rows", timing => {
  const runtime = active();
  runtime.sendUser(own.text, undefined, ids);
  if (timing === "early") runtime.commit(metadata("remote"));
  runtime.receive(snapshot(2, [peer, own]));
  runtime.commit(metadata("remote"));
  for (const row of runtime.pendingItems) {
    expect(row.text).toBe(own.text);
    expect(row.attachments).toBeUndefined();
  }
  runtime.replaceHistory([]);
  expect(runtime.pendingItems.map(row => row.text)).toEqual([own.text, own.text]);
});

test("retry uses original local content, never attachment IDs borrowed from a sidecar", () => {
  const runtime = active();
  const images = [{ mime: "image/png", data: "abc" }];
  runtime.sendUser("original", images, ids);
  runtime.commit(metadata("derived"));
  expect(runtime.pendingItems[0].attachments).toEqual([descriptor("derived")]);
  runtime.markDeliveryFailed("q", "transport_unavailable", true);
  const retry = runtime.retryFailed("q")!.frame;
  expect(retry).toMatchObject({ text: "original", images });
  expect(retry).not.toHaveProperty("attachment_ids");
});

test("private sidecar budget includes retained fallback and images; oversized projections are not kept", () => {
  const base = { text: own.text, images: [{ mime: "image/png", data: "abc" }] };
  const derived = { text: "derived", images: base.images, attachments: [descriptor("a")] };
  const runtime = new TimelineRuntime({ maxPayloadBytes: pendingPayloadBytes(base) + pendingPayloadBytes(derived) - 1 });
  runtime.setScope(scope);
  runtime.sendUser(own.text, base.images, ids);
  expect(runtime.commit(metadata("a")).pendingCapacityExceeded).toBe(true);
  expect(runtime.pendingItems[0]).toMatchObject(base);
  expect(runtime.pendingItems[0].attachments).toBeUndefined();
});
