import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { canonicalBase64Bytes, type OwnerRoute, type RouteToOwner } from "@pi-air/protocol/outer";
import type { ClientFrame, SequencedTimelineEvent, ServerFrame } from "@pi-air/protocol/session";
import { encodeBase64 } from "../pi-air/encoding";
import { decodeClientFrameV2, encodeServerFrameV2 } from "../pi-air/protocol-v2";
import type { RelayClient } from "../pi-air/relay-client";
import { workspaceSessionKey } from "./active-selection-keys";
import { attachmentTargetKey } from "./attachment-composer";
import { ATTACHMENT_RECONNECT_MS } from "./attachment-composer-target";
import { BackgroundSessions } from "./background-sessions";
import { OPERATION_CONFIRMATION_TIMEOUT_MS } from "./operation-feedback";
import { SessionStatusController } from "./session-status";
import { TimelineRuntime, type TimelineScope } from "./timeline-runtime";
import type { UnifiedSession } from "./unified-sessions";
import { discardTimelineEventsAfter, ensureTimelineBranchCheckpoint, latestTimelineEvent, mergeTimelineEvents, replaceTimelineEvents } from "./timeline-store";

vi.mock(import("./timeline-store"), async importOriginal => ({
  ...await importOriginal(),
  bindLiveHistory: () => async (write: () => Promise<void>) => { await write(); return true; },
  latestTimelineEvent: vi.fn(async () => null), ensureTimelineBranchCheckpoint: vi.fn(async () => null),
  loadTimeline: vi.fn(async () => []), discardTimelineEventsAfter: vi.fn(async () => {}),
  clearTimelineBranchCheckpoint: vi.fn(async () => {}), invalidateTimelineSessionContext: vi.fn(async () => {}),
  mergeTimelineEvents: vi.fn(async () => {}), replaceTimelineEvents: vi.fn(async () => {}),
}));

const endpoint = { deviceId: "device", endpointId: "endpoint", runtimeInstanceId: "runtime" };
const sessionId = "session";
const channelId = "stopped-session-channel";
const key = workspaceSessionKey(endpoint.deviceId, endpoint.endpointId, sessionId);
const row: UnifiedSession = { ...endpoint, sessionId, key, title: "Original", liveness: "online", liveReady: true, canResume: false,
  working: false, completedUnseen: false, hasLocalHistory: false,
  endpoint: { endpoint_id: endpoint.endpointId, runtime_instance_id: endpoint.runtimeInstanceId, metadata: { name: "Original" } } };
const paired = new Set([endpoint.deviceId]);
const version = { protocol_version: 3 } as const;
const session = { session_id: sessionId, leaf_id: "leaf" } as const;
const historyRow = (seq: number, id = `event-${seq}`): SequencedTimelineEvent => ({ ...session,
  event_id: id, event_seq: seq, timestamp: seq, group_id: `group-${seq}`,
  kind: "assistant", status: "complete", blocks: [{ type: "text", text: `Event ${seq}` }],
});

let background: BackgroundSessions | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("document", { hidden: false });
  vi.stubGlobal("window", { setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args), clearTimeout });
});
afterEach(() => {
  background?.clear();
  background = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function harness() {
  const listeners = new Set<(route: RouteToOwner) => void>();
  const state = { state: "open", ownerId: "owner",
    on: (_event: "route", listener: (route: RouteToOwner) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    sendRoute: (route: OwnerRoute) => { frames.push(decodeClientFrameV2(canonicalBase64Bytes(route.ct)!)); return true; },
  };
  const relay = state as unknown as RelayClient;
  const frames: ClientFrame[] = [];
  function ofType<T extends ClientFrame["type"]>(type: T) {
    return frames.filter((frame): frame is Extract<ClientFrame, { type: T }> => frame.type === type);
  }
  const emit = (frame: ServerFrame, runtime = endpoint.runtimeInstanceId) => {
    const route: RouteToOwner = {
      type: "route", purpose: "session", device_id: endpoint.deviceId,
      target: { kind: "session", endpoint_id: endpoint.endpointId, runtime_instance_id: runtime },
      route_id: "route", delivery_id: "delivery", traffic_class: "normal", target_owner_id: state.ownerId,
      ct: encodeBase64(encodeServerFrameV2(frame), "standard"),
    };
    for (const listen of listeners) listen(route);
  };
  const ready = (head = 0, overrides?: Partial<Extract<ServerFrame, { type: "session_ready" }>>, runtime?: string) => {
    const hello = ofType("session_hello").at(-1)!;
    emit({ ...version, ...session, type: "session_ready", target_channel_id: hello.channel_id, in_reply_to: hello.id,
      head_seq: head, self_sender_ref: "owner", tool_details: 1, ...overrides }, runtime);
  };
  const respond = (request: Extract<ClientFrame, { type: "session_sync" }>, events: SequencedTimelineEvent[]) => {
    const first = events[0]!.event_seq;
    emit({ ...version, ...session, type: "session_history_chunk", leaf_id: request.leaf_id,
      target_channel_id: request.channel_id, in_reply_to: request.id, chunk_index: 0, events, fragments: [], final_chunk: true,
      ...(first === 1 ? { eos: true } : { eos: false, next_before: first }) });
  };
  const callbacks = { active: vi.fn(), canSend: vi.fn(() => true), onMalformed: vi.fn(), noteReply: vi.fn(), history: vi.fn(),
    receiveAttachment: vi.fn(() => true), disconnected: vi.fn(), hasTransfer: vi.fn<(scope: TimelineScope) => boolean>(() => false),
    onRebound: vi.fn(), onBranchInvalidated: vi.fn() };
  const sessions = background = new BackgroundSessions(callbacks);
  const target = { ...endpoint, relay, generation: 1, sessionId };
  return { target, relay, callbacks, sessions, emit, ready, respond, ofType, listeners };
}

test("holds the original channel in the background until the anchored history has been committed", async () => {
  const { target, relay, sessions, ready, respond, ofType } = harness();
  const persist = Promise.withResolvers<void>();
  vi.mocked(mergeTimelineEvents).mockReturnValueOnce(persist.promise);
  const anchor = { seq: 1, id: "event-1" };
  const result = sessions.prepare(target, channelId, anchor);
  expect(sessions.prepare({ ...target, generation: 2 }, "another-channel", anchor)).toBe(result);
  const firstTake = sessions.take(target, relay, sessionId);
  expect(firstTake).toMatchObject({ ready: false, preparation: result });
  ready(2, {}, "old-runtime");
  ready(2, { target_channel_id: "old-channel" });
  expect(ofType("session_sync")).toHaveLength(0);
  ready(2);
  await vi.waitFor(() => expect(ofType("session_sync")).toHaveLength(1));
  respond(ofType("session_sync")[0]!, [historyRow(1), historyRow(2)]);
  await vi.waitFor(() => expect(mergeTimelineEvents).toHaveBeenCalledTimes(1));
  expect(sessions.getReady(key)).toBeUndefined();
  const syncing = sessions.take(target, relay, sessionId);
  expect(syncing?.entry).toBe(firstTake?.entry);
  expect(syncing).toMatchObject({ ready: false, preparation: result });
  expect(ofType("session_status_subscribe")).toHaveLength(0);
  persist.resolve();
  const entry = await result;
  expect(await firstTake?.preparation).toBe(entry);
  expect(await syncing?.preparation).toBe(entry);
  expect(entry?.context.channel.channelId).toBe(channelId);
  expect(entry?.runtime.formalEvents()).toEqual([historyRow(1), historyRow(2)]);
  expect(sessions.getReady(key)).toBe(entry);
  expect(ofType("session_hello")).toHaveLength(1);
  expect(ofType("session_sync")).toHaveLength(1);
  expect(ofType("session_status_subscribe")).toHaveLength(1);
});

test("reuses a verified retained channel and reads an older anchor outside the ready history window", async () => {
  const { target, relay, sessions, ready, respond, ofType } = harness();
  const first = sessions.prepare(target, channelId, undefined);
  ready(31);
  await vi.waitFor(() => expect(ofType("session_sync")).toHaveLength(1));
  respond(ofType("session_sync")[0]!, Array.from({ length: 30 }, (_, index) => historyRow(index + 2)));
  const entry = await first;
  expect(entry).not.toBeNull();
  expect(await sessions.prepare(target, "unused", { seq: 2, id: "event-2" })).toBe(entry);
  const older = sessions.prepare(target, "unused", { seq: 1, id: "event-1" });
  expect(sessions.getReady(key)).toBeUndefined();
  expect(sessions.take(target, relay, sessionId)).toMatchObject({ entry, ready: false, preparation: older });
  expect(ofType("session_sync")[1]).toMatchObject({ before: 2, limit: 1, channel_id: channelId });
  respond(ofType("session_sync")[1]!, [historyRow(1)]);
  expect(await older).toBe(entry);
  expect(await sessions.prepare(target, "unused", { seq: 2, id: "other-branch" })).toBeNull();
  expect(ofType("session_hello")).toHaveLength(1);
  expect(sessions.getReady(key)).toBe(entry);
});

test("stops on a conflicting saved checkpoint, without another hello or history replacement", async () => {
  const { target, sessions, ready, respond, ofType } = harness();
  vi.mocked(ensureTimelineBranchCheckpoint).mockResolvedValueOnce({ eventSeq: 1, eventId: "cached-branch" });
  const result = sessions.prepare(target, channelId, undefined);
  ready(2);
  await vi.waitFor(() => expect(ofType("session_sync")).toHaveLength(1));
  respond(ofType("session_sync")[0]!, [historyRow(1)]);
  expect(await result).toBeNull();
  expect(sessions.getReady(key)).toBeUndefined();
  expect(ofType("session_hello")).toHaveLength(1);
  expect(mergeTimelineEvents).not.toHaveBeenCalled();
  expect(replaceTimelineEvents).not.toHaveBeenCalled();
});

test("refuses a regressed persisted timeline without even trimming the old history", async () => {
  const { target, sessions, ready, ofType } = harness();
  vi.mocked(latestTimelineEvent).mockResolvedValueOnce(historyRow(2));
  const result = sessions.prepare(target, channelId, undefined);
  ready(1);
  expect(await result).toBeNull();
  expect(ofType("session_sync")).toHaveLength(0);
  expect(discardTimelineEventsAfter).not.toHaveBeenCalled();
  expect(replaceTimelineEvents).not.toHaveBeenCalled();
});

test("rejects the original send anchor even after the ordinary checkpoint would pass", async () => {
  const { target, sessions, ready, respond, ofType } = harness();
  const result = sessions.prepare(target, channelId, { seq: 1, id: "original" });
  ready(2);
  await vi.waitFor(() => expect(ofType("session_sync")).toHaveLength(1));
  respond(ofType("session_sync")[0]!, [historyRow(1), historyRow(2)]);
  expect(await result).toBeNull();
  expect(mergeTimelineEvents).not.toHaveBeenCalled();
  expect(ofType("session_hello")).toHaveLength(1);
});

test.each(["wrong-session", "legacy-ready", "disconnect", "hello-timeout", "history-timeout"] as const)("settles failed preparation: %s", async failure => {
  if (failure.endsWith("timeout")) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const { target, sessions, ready, ofType, listeners } = harness();
  const result = sessions.prepare(target, channelId, undefined);
  if (failure === "wrong-session") ready(0, { session_id: "replaced-session" });
  if (failure === "legacy-ready") ready(0, { tool_details: undefined });
  if (failure === "disconnect") { ready(1); sessions.disconnect(); }
  if (failure === "hello-timeout") await vi.advanceTimersByTimeAsync(OPERATION_CONFIRMATION_TIMEOUT_MS);
  if (failure === "history-timeout") {
    ready(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(ofType("session_sync")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(OPERATION_CONFIRMATION_TIMEOUT_MS);
  }
  expect(await result).toBeNull();
  expect(sessions.getReady(key)).toBeUndefined();
  expect(listeners.size).toBe(0);
});

test("matches upload responses by channel and does not disconnect on a normal take", async () => {
  const { target, relay, sessions, ready, emit, callbacks, ofType } = harness();
  const second = sessions.connect({ ...target, runtimeInstanceId: "different-runtime" }, "foreground-channel");
  const prepared = sessions.prepare(target, channelId, undefined);
  ready();
  const entry = (await prepared)!;
  const scope = entry.runtime.currentScope!;
  expect(sessions.findReadyUpload(attachmentTargetKey(scope))).toBe(entry);
  expect(sessions.findReadyUpload(attachmentTargetKey({ ...scope, selfSenderRef: "another-owner" }))).toBeUndefined();
  const frame = { ...version, session_id: sessionId, type: "attachment_error", code: "not_found", retryable: false,
    upload_scope: "upload-scope", target_channel_id: channelId, in_reply_to: "attachment-request" } as const;
  emit(frame, "wrong-runtime");
  emit({ ...frame, target_channel_id: "other-channel" });
  emit({ ...frame, session_id: "other-session" });
  expect(callbacks.receiveAttachment).not.toHaveBeenCalled();
  emit(frame);
  expect(callbacks.receiveAttachment).toHaveBeenCalledExactlyOnceWith(scope, frame);
  expect(callbacks.active).not.toHaveBeenCalled();
  const change = entry.runtime.snapshot();
  const ack = { ...version, ...session, type: "user_message_observed", id: "ack", channel_id: channelId,
    client_request_id: "request", message_id: "message", status: "committed" } as const;
  sessions.applySubmission(entry, { ...change, observed: [{ ...ack, channel_id: "foreground-channel" }, ack] });
  expect(ofType("user_message_observed")).toEqual([ack]);
  expect(sessions.take(target, relay, sessionId)).toMatchObject({ entry, ready: true });
  emit(frame);
  expect(callbacks.active).toHaveBeenCalledExactlyOnceWith(frame, entry.context);
  expect(callbacks.receiveAttachment).toHaveBeenCalledTimes(1);
  expect(callbacks.disconnected).not.toHaveBeenCalled();
  expect(sessions.findReadyUpload(attachmentTargetKey(scope))).toBeUndefined();
  sessions.applySubmission(entry, { ...change, observed: [ack] });
  expect(ofType("user_message_observed")).toHaveLength(1);
  entry.status.disconnect();
  entry.context.channel.close();
  second.channel.close();
});

test("recognizes an advanced foreground handshake after parking and invalidates only the replaced branch", async () => {
  const { target, sessions, ready, emit, callbacks, ofType } = harness();
  const context = sessions.connect(target, channelId);
  context.channel.send({ ...version, type: "session_hello", id: "foreground-hello", channel_id: channelId, tool_details: 1 });
  ready();
  const runtime = new TimelineRuntime();
  const scope = { ...endpoint, sessionId, leafId: "leaf", channelId, selfSenderRef: "owner" };
  runtime.beginLive(scope, 0);
  sessions.retain({ context, status: new SessionStatusController(), runtime, fragments: null, execution: null });
  expect(await sessions.prepare(target, "unused", undefined)).toBe(sessions.getReady(key));
  expect(sessions.handshakeFor(context.channel)).toBe("foreground-hello");
  emit({ ...version, ...session, type: "reset", target_channel_id: channelId, reason: "branch_changed" });
  expect(sessions.handshakeFor(context.channel)).toBeUndefined();
  expect(callbacks.onBranchInvalidated).toHaveBeenCalledExactlyOnceWith({ deviceId: endpoint.deviceId, endpointId: endpoint.endpointId, sessionId });
  expect(callbacks.disconnected).toHaveBeenCalledExactlyOnceWith(scope, false);
  expect(sessions.findReadyUpload(attachmentTargetKey(scope))).toBeUndefined();
  expect(ofType("session_hello")).toHaveLength(2);
  ready();
  expect(sessions.handshakeFor(context.channel)).toBe(ofType("session_hello")[1].id);
  expect(sessions.handshakeFor(context.channel)).not.toBe("foreground-hello");
});

test.each([true, false])("hidden reconciliation reopens only a retained transfer (working=%s)", async working => {
  const { target, relay, sessions, ready, respond, callbacks, ofType } = harness();
  callbacks.hasTransfer.mockReturnValue(working);
  const old = sessions.connect(target, channelId);
  const scope = { ...endpoint, sessionId, channelId, leafId: "leaf", selfSenderRef: "owner" };
  sessions.retain({ context: old, status: new SessionStatusController(), runtime: new TimelineRuntime(), fragments: null, execution: null },
    { synchronized: false, scope });
  expect(old.channel.closed).toBe(true);
  expect(callbacks.disconnected).toHaveBeenCalledExactlyOnceWith(scope, true);
  vi.stubGlobal("document", { hidden: true });
  const nextRelay = { ...relay } as RelayClient;
  const reconcile = () => sessions.reconcile(nextRelay, paired, [endpoint.deviceId], [row], null);
  reconcile();
  if (!working) {
    expect(ofType("session_hello")).toHaveLength(0);
    vi.stubGlobal("document", { hidden: false });
    reconcile();
  }
  const [hello] = ofType("session_hello");
  expect(hello?.channel_id).toBe(channelId);
  const opening = working ? sessions.take(target, nextRelay, sessionId) : undefined;
  if (working) expect(opening?.preparation).toBeInstanceOf(Promise);
  ready(1);
  reconcile();
  expect(ofType("session_hello")).toHaveLength(1);
  expect(callbacks.onRebound).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(ofType("session_sync")).toHaveLength(1));
  respond(ofType("session_sync")[0]!, [historyRow(1)]);
  await vi.waitFor(() => expect(callbacks.onRebound).toHaveBeenCalledTimes(1));
  const rebounded = sessions.getReady(key);
  expect(rebounded?.context.relay).toBe(nextRelay);
  expect(rebounded?.context.channel).not.toBe(old.channel);
  expect(callbacks.onRebound).toHaveBeenCalledExactlyOnceWith(rebounded, scope, hello!.id);
  if (working) expect(await opening?.preparation).toBe(rebounded);
});

test("a Host-only outage interrupts just that Relay and device, then reuses the same logical channel while hidden", async () => {
  const { target, relay, sessions, ready, respond, emit, callbacks, ofType } = harness();
  const prepared = sessions.prepare(target, channelId, undefined);
  ready();
  const entry = (await prepared)!;
  const { context: old } = entry;
  const scope = entry.runtime.currentScope!;
  callbacks.hasTransfer.mockImplementation(candidate => candidate === scope);
  const parkOther = (other: typeof target, otherChannel: string) => {
    const context = sessions.connect(other, otherChannel);
    const runtime = new TimelineRuntime();
    runtime.beginLive({ ...scope, deviceId: other.deviceId, channelId: otherChannel, selfSenderRef: other.relay.ownerId }, 0);
    sessions.retain({ context, runtime, status: new SessionStatusController(), fragments: null, execution: null });
    return context.channel;
  };
  const otherDevice = parkOther({ ...target, deviceId: "device-B" }, "channel-B");
  const otherRelay = { ...relay, ownerId: "owner-B" } as RelayClient;
  const otherOwner = parkOther({ ...target, relay: otherRelay }, "channel-other-owner");
  callbacks.onRebound.mockClear();
  vi.stubGlobal("document", { hidden: true });
  sessions.disconnectDevice(relay, endpoint.deviceId);
  sessions.disconnectDevice(relay, endpoint.deviceId);
  expect(relay.state).toBe("open");
  expect(old.channel.closed).toBe(true);
  expect(otherDevice.closed).toBe(false);
  expect(otherOwner.closed).toBe(false);
  expect(sessions.handshakeFor(old.channel)).toBeUndefined();
  expect(callbacks.disconnected).toHaveBeenCalledExactlyOnceWith(scope, true);
  const watching = sessions.take(target, relay, sessionId);
  expect(watching).toMatchObject({ entry, ready: false, preparation: expect.any(Promise) });

  // 切回原 Owner 的视图后，排除不同 Owner 的条目；同 Owner 的 B 仍保持原通道。
  const pairedDevices = new Set([...paired, "device-B"]);
  const rowB = { ...row, deviceId: "device-B", key: workspaceSessionKey("device-B", endpoint.endpointId, sessionId) };
  const reconcile = () => sessions.reconcile(relay, pairedDevices, [...pairedDevices], [row, rowB], rowB.key);
  reconcile();
  reconcile();
  expect(otherDevice.closed).toBe(false);
  const [initial, resumed] = ofType("session_hello");
  expect(ofType("session_hello")).toHaveLength(2);
  expect(resumed).toMatchObject({ channel_id: channelId });
  expect(resumed?.id).not.toBe(initial?.id);
  ready(0, { in_reply_to: initial!.id });
  emit({ ...version, session_id: sessionId, type: "attachment_error", code: "not_found", retryable: false, upload_scope: "scope",
    target_channel_id: channelId, in_reply_to: "old-request" });
  expect(callbacks.receiveAttachment).not.toHaveBeenCalled();
  expect(sessions.getReady(key)).toBeUndefined();
  ready(1);
  await vi.waitFor(() => expect(ofType("session_sync")).toHaveLength(1));
  expect(callbacks.onRebound).not.toHaveBeenCalled();
  respond(ofType("session_sync")[0]!, [historyRow(1)]);
  expect(await watching?.preparation).toBe(entry);
  expect(entry.context.relay).toBe(relay);
  expect(entry.context.channel).not.toBe(old.channel);
  expect(callbacks.onRebound).toHaveBeenCalledExactlyOnceWith(entry, scope, resumed!.id);
});

test("reconcile also pauses an open channel when its confirmed row goes offline", async () => {
  const { target, relay, sessions, ready, callbacks, ofType } = harness();
  const prepared = sessions.prepare(target, channelId, undefined);
  ready();
  const entry = (await prepared)!;
  const old = entry.context.channel;
  sessions.reconcile(relay, paired, [endpoint.deviceId], [{ ...row, endpoint: undefined, liveness: "device_offline" }], key);
  expect(old.closed).toBe(true);
  expect(callbacks.disconnected).toHaveBeenCalledExactlyOnceWith(entry.runtime.currentScope, true);
  expect(ofType("session_hello")).toHaveLength(1);
  sessions.reconcile(relay, paired, [endpoint.deviceId], [row], null);
  expect(ofType("session_hello")).toHaveLength(2);
  expect(ofType("session_hello")[1]?.channel_id).toBe(channelId);
});

test.each([true, false])("a recoverable preparation honors the original deadline on wake (within=%s)", async within => {
  vi.useFakeTimers();
  const { target, relay, sessions, ready, callbacks, ofType } = harness();
  vi.stubGlobal("document", { hidden: true });
  const prepared = sessions.prepare(target, channelId, undefined, { recover: true });
  sessions.disconnectDevice(relay, endpoint.deviceId);
  const deadline = Date.now() + ATTACHMENT_RECONNECT_MS;
  vi.setSystemTime(deadline - 1);
  sessions.reconcile(relay, paired, [endpoint.deviceId], [row], key);
  expect(ofType("session_hello")).toHaveLength(2);
  expect(sessions.take(target, relay, sessionId)?.preparation).toBe(prepared);
  sessions.disconnectDevice(relay, endpoint.deviceId);
  sessions.reconcile(relay, paired, [endpoint.deviceId], [row], key);
  expect(ofType("session_hello").map(hello => hello.channel_id)).toEqual([channelId, channelId, channelId]);
  vi.setSystemTime(within ? deadline - 1 : deadline);
  ready();
  const result = await prepared;
  if (within) {
    expect(result).not.toBeNull();
    expect(sessions.getReady(key)).toBe(result);
    expect(callbacks.onRebound).toHaveBeenCalledTimes(1);
  } else {
    expect(result).toBeNull();
    expect(sessions.getReady(key)).toBeUndefined();
    expect(callbacks.onRebound).not.toHaveBeenCalled();
  }
});

test.each(["revoke", "replacement", "normal-stop"] as const)("%s closes the preparation without allowing a late handoff", async reason => {
  const { target, relay, sessions, ready, emit, callbacks } = harness();
  const prepared = sessions.prepare(target, channelId, undefined, { recover: true });
  const watcher = sessions.take(target, relay, sessionId);
  if (reason === "revoke") sessions.reconcile(relay, new Set(), [], [], null);
  else emit({ ...version, ...session, type: "bye", reason: reason === "replacement" ? "session_replaced" : "peer_stop" });
  expect(await prepared).toBeNull();
  expect(await watcher?.preparation).toBeNull();
  expect(watcher?.entry.context.channel.closed).toBe(true);
  ready();
  expect(callbacks.onRebound).not.toHaveBeenCalled();
  expect(callbacks.onBranchInvalidated).toHaveBeenCalledTimes(reason === "replacement" ? 1 : 0);
});

test.each(["runtime", "unverified-runtime", "branch"] as const)("does not rebind an interrupted upload to a different %s", async replacement => {
  const { target, relay, sessions, ready, callbacks, ofType } = harness();
  const result = sessions.prepare(target, channelId, undefined);
  ready();
  const entry = (await result)!;
  const scope = entry.runtime.currentScope!;
  callbacks.hasTransfer.mockReturnValue(true);
  callbacks.onRebound.mockClear();
  sessions.disconnectDevice(relay, endpoint.deviceId);
  const watching = sessions.take(target, relay, sessionId);
  const replacementRow = replacement === "branch" ? { ...row, sessionId: "next", key: workspaceSessionKey(endpoint.deviceId, endpoint.endpointId, "next") }
    : { ...row, endpoint: { ...row.endpoint!, runtime_instance_id: "next-runtime" }, ...(replacement === "unverified-runtime"
      ? { sessionId: undefined, key: workspaceSessionKey(endpoint.deviceId, endpoint.endpointId), liveness: "unverified" as const } : {}) };
  sessions.reconcile(relay, paired, [endpoint.deviceId], [replacementRow], key);
  expect(await watching?.preparation).toBeNull();
  expect(callbacks.disconnected.mock.calls).toEqual([[scope, true], [scope, false]]);
  expect(callbacks.onBranchInvalidated).toHaveBeenCalledTimes(replacement === "branch" ? 1 : 0);
  expect(callbacks.onRebound).not.toHaveBeenCalled();
  expect(ofType("session_hello")).toHaveLength(1);
});

test("a regressed head on the original runtime invalidates interrupted work instead of resuming it", async () => {
  const { target, relay, sessions, ready, respond, callbacks, ofType } = harness();
  const result = sessions.prepare(target, channelId, undefined);
  ready(1);
  await vi.waitFor(() => expect(ofType("session_sync")).toHaveLength(1));
  respond(ofType("session_sync")[0]!, [historyRow(1)]);
  const entry = (await result)!;
  callbacks.hasTransfer.mockReturnValue(true);
  callbacks.onRebound.mockClear();
  sessions.disconnectDevice(relay, endpoint.deviceId);
  const watching = sessions.take(target, relay, sessionId);
  sessions.reconcile(relay, paired, [endpoint.deviceId], [row], key);
  ready(0);
  expect(await watching?.preparation).toBeNull();
  expect(entry.context.channel.closed).toBe(true);
  expect(callbacks.onBranchInvalidated).toHaveBeenCalledTimes(1);
  expect(callbacks.onRebound).not.toHaveBeenCalled();
});

test("does not reuse a parked entry from another runtime generation", async () => {
  const { target, sessions, ready, callbacks } = harness();
  const first = sessions.prepare(target, channelId, undefined);
  ready();
  const previous = (await first)!;
  const newRuntime = "new-runtime";
  const next = sessions.prepare({ ...target, runtimeInstanceId: newRuntime }, "new-channel", undefined);
  expect(previous.context.channel.closed).toBe(true);
  expect(callbacks.disconnected).toHaveBeenCalledTimes(1);
  expect(sessions.getReady(key)).toBeUndefined();
  ready(0, {}, newRuntime);
  expect((await next)?.context.runtimeInstanceId).toBe(newRuntime);
});
