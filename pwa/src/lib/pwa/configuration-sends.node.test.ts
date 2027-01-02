import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { canonicalBase64Bytes, type OwnerRoute, type RouteToOwner } from "@pi-air/protocol/outer";
import type { AttachmentDescriptor, ClientFrame, ServerFrame } from "@pi-air/protocol/session";
import { encodeBase64 } from "../pi-air/encoding";
import type { PeerChannel } from "../pi-air/peer-channel";
import { decodeClientFrameV2, encodeServerFrameV2 } from "../pi-air/protocol-v2";
import type { RelayClient } from "../pi-air/relay-client";
import { AttachmentComposer, type AttachmentReadyMessage } from "./attachment-composer";
import type { AttachmentCapability } from "./attachment-upload-types";
import { BackgroundSessions } from "./background-sessions";
import { ConfigurationSends } from "./configuration-sends";
import { resetDraftStorageForTest } from "./draft-storage";
import { submitMessage } from "./message-submission";
import { OPERATION_CONFIRMATION_TIMEOUT_MS as timeout } from "./operation-feedback";
import type { LocalCommand } from "./pending-command";
import { sessionDraftKey } from "./session-draft-key";
import { SessionStatusController } from "./session-status";
import { TimelineRuntime, type TimelineScope } from "./timeline-runtime";
import { submitInBackground } from "./use-resume-sends";

const scope: TimelineScope = { deviceId: "device", endpointId: "endpoint", runtimeInstanceId: "runtime", sessionId: "session",
  selfSenderRef: "owner", channelId: "channel", leafId: "leaf" };
const other: TimelineScope = { ...scope, endpointId: "other-endpoint", runtimeInstanceId: "other-runtime",
  sessionId: "other-session", channelId: "other-channel" };
const keyFor = (target: TimelineScope) => sessionDraftKey(target.deviceId, target.endpointId, target.sessionId);
const lease = "original-lease";
const localCommand = { source: "skill", name: "skill:review" } as const;
const supported = { status: "supported", uploadScope: lease } as const;
const descriptor: AttachmentDescriptor = { attachment_id: "remote", file_name: "remote.txt", byte_length: 8,
  mime_type: "text/plain", sha256: "a".repeat(64) };
const originalFile = () => new File(["original"], "M2.txt", { type: "text/plain" });
const cleanup: Array<() => void> = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("window", { setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args), clearTimeout });
});
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  resetDraftStorageForTest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup() {
  const frames: ClientFrame[] = [];
  const listeners = new Set<(route: RouteToOwner) => void>();
  let transportAvailable = true;
  const relay = { state: "open", ownerId: scope.selfSenderRef,
    on: (_event: "route", listener: (route: RouteToOwner) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    sendRoute: (route: OwnerRoute) => { frames.push(decodeClientFrameV2(canonicalBase64Bytes(route.ct)!)); return transportAvailable; },
  } as unknown as RelayClient;
  const malformed = vi.fn();
  const background = new BackgroundSessions({ active: vi.fn(), canSend: () => true, onMalformed: malformed,
    noteReply: vi.fn(), history: vi.fn(), disconnected: vi.fn() });
  cleanup.push(() => background.clear());
  const emit = (target: TimelineScope, frame: ServerFrame) => {
    for (const listener of listeners) listener({ type: "route", purpose: "session", device_id: target.deviceId,
      target: { kind: "session", endpoint_id: target.endpointId, runtime_instance_id: target.runtimeInstanceId },
      route_id: "route", delivery_id: "delivery", traffic_class: "normal", target_owner_id: scope.selfSenderRef,
      ct: encodeBase64(encodeServerFrameV2(frame), "standard") });
  };
  let hello = 0;
  function handshake(target: TimelineScope, channel: PeerChannel) {
    const id = `hello-${++hello}`;
    expect(channel.send({ protocol_version: 3, id, type: "session_hello", channel_id: target.channelId, tool_details: 1 })).toBe(true);
    const readyFrame = { protocol_version: 3, type: "session_ready", target_channel_id: target.channelId, in_reply_to: id,
      session_id: target.sessionId, leaf_id: target.leafId, head_seq: 0, tool_details: 1, self_sender_ref: target.selfSenderRef } as const;
    emit(target, readyFrame);
    expect(background.handshakeFor(channel)).toBe(id);
    return readyFrame;
  }
  function open(target: TimelineScope) {
    const context = background.connect({ ...target, relay, generation: 1 }, target.channelId);
    cleanup.push(() => context.channel.close());
    const readyFrame = handshake(target, context.channel);
    const runtime = new TimelineRuntime();
    runtime.beginLive(target, 0);
    return { context, channel: context.channel, runtime, target, readyFrame };
  }
  const original = open(scope);
  let front = original;
  let historyOpen = false;
  let blocked = false;
  const draft = new Map<string, { text: string; version: number }>();
  const edit = (target: TimelineScope, text: string) => {
    const key = keyFor(target);
    draft.set(key, { text, version: (draft.get(key)?.version ?? 0) + 1 });
  };
  const textFor = (target = scope) => draft.get(keyFor(target))?.text ?? "";
  const ready = vi.fn((message: AttachmentReadyMessage) => {
    const entry = background.findReadyUpload(message.target);
    const payload = { ...message, localCommand: message.context.localCommand };
    return entry ? submitInBackground(background, entry, payload) : submitMessage({ ...payload,
      scope: front.runtime.currentScope, runtime: front.runtime, channel: front.channel, online: true, historyOpen, reloadPending: false,
      capture: () => null, follow: vi.fn(), apply: vi.fn() });
  });
  const capabilities: Array<(value: AttachmentCapability) => void> = [];
  const upload = vi.fn(async () => descriptor);
  const cancelAttachment = vi.fn(async () => undefined);
  const attachments = new AttachmentComposer({ onReady: ready, onChange: vi.fn(), createClient: changed => {
    capabilities.push(changed);
    return { connect: () => changed(supported), disconnect: vi.fn(), receive: () => false,
      cancel: vi.fn(async () => undefined), cancelAttachment, release: vi.fn(), upload, dispose: vi.fn() };
  } });
  cleanup.push(() => attachments.dispose());
  attachments.connect(scope, frame => original.channel.send(frame));
  const sends = new ConfigurationSends(attachments, background);
  cleanup.push(() => sends.forget());
  const submit = vi.fn<Parameters<ConfigurationSends["update"]>[0]["submit"]>(send => submitMessage({ text: send.text.trim(),
    clientRequestId: send.id, localCommand: send.localCommand, scope: front.runtime.currentScope, runtime: front.runtime, channel: front.channel,
    online: true, historyOpen, reloadPending: false, capture: () => null, follow: vi.fn(), apply: vi.fn() }));
  const empty = (key: string) => !draft.get(key)?.text;
  const paired = new Map([[scope.deviceId, "paired-once"]]);
  const update = (devices = paired, owner: string | null = scope.selfSenderRef) => sends.update({ owner, paired: devices, rows: [],
    foreground: channel => front.channel === channel ? front.runtime.currentScope : null,
    blocked: () => blocked, submit });
  update();
  function enqueue(text: string, target = scope, channel = front.channel, command?: LocalCommand) {
    edit(target, text);
    const key = keyFor(target);
    const version = draft.get(key)!.version;
    const finish = vi.fn();
    const restoreText = vi.fn(() => {
      if (draft.get(key)?.version !== version + 1 || !empty(key)) return false;
      edit(target, text);
      return true;
    });
    const take = vi.fn(() => { edit(target, ""); return { draftKey: key, draftVersion: version, restoreText, settleText: finish }; });
    expect(sends.start(target, channel, text, false, take, command)).toBe(true);
    const pending = sends.snapshot().pending.find(item => item.channel === channel)!;
    expect(take).toHaveBeenCalledTimes(1);
    return { pending, restoreText, finish };
  }
  function show(live: typeof original) {
    front = live;
    attachments.connect(live.target, frame => live.channel.send(frame));
    update();
  }
  return { original, sends, submit, ready, attachments, upload, cancelAttachment, background, malformed, open, show, enqueue, edit, textFor,
    update, handshake, capability: capabilities[0], setBlocked: () => { blocked = true; }, setHistoryOpen: () => { historyOpen = true; },
    loseTransport: () => { transportAvailable = false; },
    userFrames: () => frames.filter((frame): frame is Extract<ClientFrame, { type: "user_message" }> => frame.type === "user_message") };
}

test("M1 settles once with its original ID after M2 is edited, including handled transport failure", () => {
  const h = setup();
  const { channel, runtime } = h.original;
  const m1 = h.enqueue(" M1 ");
  const duplicate = vi.fn();
  expect(h.sends.start(scope, channel, "double click", false, duplicate)).toBe(false);
  expect(duplicate).not.toHaveBeenCalled();
  expect(h.textFor()).toBe("");
  h.edit(scope, "M2");
  expect(h.userFrames()).toEqual([]);
  h.loseTransport();
  h.sends.settle(channel, true);
  h.sends.settle(channel, true);
  h.sends.settle(channel, false);
  expect(h.userFrames()).toEqual([expect.objectContaining({ text: "M1", client_request_id: m1.pending.id,
    session_id: scope.sessionId, channel_id: scope.channelId })]);
  expect(runtime.findPendingOrUnknown(m1.pending.id)).toMatchObject({ delivery: "failed", text: "M1" });
  expect(h.malformed).not.toHaveBeenCalled();
  expect(h.textFor()).toBe("M2");
  expect(m1.restoreText).not.toHaveBeenCalled();
  expect(m1.finish).toHaveBeenCalledTimes(1);
  expect(h.sends.snapshot()).toEqual({ pending: [], failed: [] });
});

test("retrying M1 retains its local command and never takes the attachment-only M2 draft", () => {
  const h = setup();
  const { channel, runtime } = h.original;
  const text = "/skill:review M1";
  const m1 = h.enqueue(text, scope, channel, localCommand);
  expect(h.attachments.addFiles([originalFile()])).toBeNull();
  const [m2] = h.attachments.snapshot().items;
  h.sends.settle(channel, false);
  expect(m1.restoreText).not.toHaveBeenCalled();
  expect(m1.finish).toHaveBeenCalledTimes(1);
  expect(h.textFor()).toBe("");
  expect(h.attachments.snapshot().items).toEqual([m2]);
  const [failed] = h.sends.snapshot().failed;
  expect(failed).toMatchObject({ id: m1.pending.id, text, attachmentCount: 0 });
  expect(h.sends.bubble(failed, scope)).toMatchObject({ clientRequestId: m1.pending.id, text, localCommand, delivery: 'failed' });
  h.update();
  h.sends.settle(channel, true);
  expect(h.userFrames()).toEqual([]);
  expect(h.sends.retry(m1.pending.id, channel, false)).toBe(true);
  expect(h.sends.retry(m1.pending.id, channel, false)).toBe(false);
  h.sends.settle(channel, true);
  expect(h.userFrames()).toEqual([expect.objectContaining({ text, client_request_id: m1.pending.id })]);
  expect(h.userFrames()[0]).not.toHaveProperty('localCommand');
  expect(h.userFrames()[0].attachment_ids).toBeUndefined();
  expect(runtime.pendingItems).toEqual([expect.objectContaining({ clientRequestId: m1.pending.id, text, localCommand })]);
  expect(h.attachments.snapshot().items).toEqual([m2]);
  expect(h.sends.snapshot().failed).toEqual([]);
});

test("a new file revision blocks automatic M1 return even if the editable file list is empty again", () => {
  const h = setup();
  const m1 = h.enqueue("M1");
  h.attachments.addFiles([originalFile()]);
  h.attachments.remove(h.attachments.snapshot().items[0].id);
  expect(h.attachments.snapshot().items).toEqual([]);
  h.sends.settle(h.original.channel, false);
  expect(m1.restoreText).not.toHaveBeenCalled();
  expect(h.sends.snapshot().failed).toEqual([expect.objectContaining({ id: m1.pending.id })]);
});

test("cutting away after retaining the original channel submits only to that runtime, using the new leaf and queue state", () => {
  const h = setup();
  const m1 = h.enqueue(" M1 ");
  const { context, runtime, channel, readyFrame } = h.original;
  const advanced = { ...scope, leafId: "advanced-leaf" };
  runtime.beginLive(advanced, 1);
  h.background.retain({ context, runtime, status: new SessionStatusController(), fragments: null,
    execution: { ...readyFrame, leaf_id: advanced.leafId, group_id: "running" } });
  const second = h.open(other);
  h.show(second);
  h.edit(other, "M2 belongs here");
  h.attachments.addFiles([originalFile()]);
  const otherFiles = h.attachments.snapshot();
  expect(h.userFrames()).toEqual([]);
  h.sends.settle(second.channel, true);
  h.sends.settle(channel, true);
  h.sends.settle(channel, true);
  expect(h.submit).not.toHaveBeenCalled();
  expect(h.userFrames()).toEqual([expect.objectContaining({ text: "M1", client_request_id: m1.pending.id, session_id: scope.sessionId,
    channel_id: scope.channelId, leaf_id: advanced.leafId })]);
  expect(runtime.findPendingOrUnknown(m1.pending.id)).toMatchObject({ text: "M1", queueExpected: true });
  expect(second.runtime.findPendingOrUnknown(m1.pending.id)).toBeUndefined();
  expect(h.attachments.snapshot()).toEqual(otherFiles);
  expect(h.textFor(other)).toBe("M2 belongs here");
  expect(h.sends.snapshot()).toEqual({ pending: [], failed: [] });
});

test.each(["disconnect", "new handshake", "blocked target"] as const)("%s keeps the failed bubble without replay even for empty drafts", (failure) => {
  const h = setup();
  const { channel } = h.original;
  const m1 = h.enqueue("M1");
  if (failure === "disconnect") channel.close();
  else if (failure === "new handshake") h.handshake(scope, channel);
  else h.setBlocked();
  h.sends.settle(channel, true);
  expect(h.userFrames()).toEqual([]);
  expect(m1.restoreText).not.toHaveBeenCalled();
  expect(h.textFor()).toBe("");
  expect(h.original.runtime.findPendingOrUnknown(m1.pending.id)).toBeUndefined();
  const next = h.open({ ...scope, channelId: "replacement" });
  h.show(next);
  h.sends.settle(channel, true);
  h.sends.settle(next.channel, true);
  vi.advanceTimersByTime(2 * timeout);
  expect(h.userFrames()).toEqual([]);
  const [failed] = h.sends.snapshot().failed;
  expect(h.sends.bubble(failed)).toMatchObject({ id: `pending:${m1.pending.id}`, delivery: 'failed', deliveryFailure: { retryable: false } });
  expect(h.sends.retry(m1.pending.id, next.channel, false)).toBe(failure !== 'blocked target');
  h.sends.settle(next.channel, true);
  expect(h.userFrames()).toHaveLength(failure === 'blocked target' ? 0 : 1);
});

test.each(["handled", "not-handled", "checking timeout"] as const)("checking and synchronous descriptor handoff: %s", (outcome) => {
  const h = setup();
  const { channel } = h.original;
  expect(h.attachments.restoreAttachments([descriptor])).toBe(true);
  const m1 = h.enqueue(" M1 ");
  expect(h.attachments.snapshot().sending).toMatchObject({ id: m1.pending.id, waitingForConfiguration: true });
  h.capability({ status: "checking" });
  h.capability(supported);
  h.update();
  expect(h.ready).not.toHaveBeenCalled();
  h.capability({ status: "checking" });
  h.sends.settle(channel, true);
  h.sends.settle(channel, true);
  expect(h.sends.snapshot().pending).toEqual([expect.objectContaining({ id: m1.pending.id, phase: "checking" })]);
  expect(h.userFrames()).toEqual([]);
  expect(h.ready).not.toHaveBeenCalled();
  vi.advanceTimersByTime(timeout - 1);
  if (outcome === "checking timeout") {
    h.edit(scope, "M2");
    vi.advanceTimersByTime(1);
  }
  if (outcome === "not-handled") h.setHistoryOpen();
  h.capability(supported);
  h.update();
  h.update();
  h.sends.settle(channel, true);
  vi.advanceTimersByTime(timeout);
  expect(h.upload).not.toHaveBeenCalled();
  expect(h.sends.snapshot().pending).toEqual([]);
  if (outcome === "checking timeout") {
    expect(h.ready).not.toHaveBeenCalled();
    expect(h.sends.snapshot().failed).toEqual([expect.objectContaining({ id: m1.pending.id, attachmentCount: 1 })]);
    expect(h.textFor()).toBe("M2");
    expect(m1.restoreText).not.toHaveBeenCalled();
    expect(h.userFrames()).toEqual([]);
    return;
  }
  expect(h.ready).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ clientRequestId: m1.pending.id, text: "M1",
    attachments: [descriptor], uploadScope: lease }));
  if (outcome === "handled") {
    expect(h.sends.snapshot().failed).toEqual([]);
    expect(h.userFrames()).toEqual([expect.objectContaining({ text: "M1", client_request_id: m1.pending.id,
      attachment_ids: [descriptor.attachment_id] })]);
    expect(m1.finish).toHaveBeenCalledTimes(1);
    expect(m1.restoreText).not.toHaveBeenCalled();
    expect(h.textFor()).toBe("");
    expect(h.attachments.snapshot().items).toEqual([]);
  } else {
    expect(h.userFrames()).toEqual([]);
    expect(m1.restoreText).not.toHaveBeenCalled();
    expect(h.textFor()).toBe("");
    expect(h.attachments.snapshot().items).toEqual([]);
    expect(h.sends.bubble(h.sends.snapshot().failed[0], scope).localFiles).toEqual([expect.objectContaining({ fileName: descriptor.file_name })]);
  }
});

test.each(['configuration', 'upload'])('cancelling a held attachment during %s frees the slot without restoring M1', async phase => {
  const h = setup();
  const { channel } = h.original;
  h.attachments.addFiles([originalFile()]);
  const first = h.enqueue('M1');
  h.edit(scope, 'M2');
  if (phase === 'upload') h.sends.settle(channel, true);
  h.attachments.cancelIntent();
  h.sends.settle(channel, true);
  await Promise.resolve();
  expect(h.sends.has(channel)).toBe(false);
  expect(h.sends.snapshot()).toEqual({ pending: [], failed: [] });
  expect(h.attachments.canRestoreIsolated(scope, first.pending.id)).toBe(false);
  expect(h.ready).not.toHaveBeenCalled();
  expect(h.textFor()).toBe('M2');
  expect(first.restoreText).not.toHaveBeenCalled();
  expect(h.userFrames()).toEqual([]);
});

test.each(["rebind", "revoke"] as const)("a configured upload after transport loss handles %s without replaying the readback", async outcome => {
  const h = setup();
  const { channel } = h.original;
  const uploaded = Promise.withResolvers<AttachmentDescriptor>();
  h.upload.mockReturnValueOnce(uploaded.promise);
  h.attachments.addFiles([originalFile()]);
  const m1 = h.enqueue("M1", scope, channel);
  h.sends.settle(channel, true);
  expect(h.upload).toHaveBeenCalledTimes(1);
  channel.close();
  h.attachments.disconnect();
  h.capability({ status: "unknown" });
  h.sends.settle(channel, false);
  expect(h.sends.snapshot()).toEqual({ pending: [m1.pending], failed: [] });
  if (outcome === "rebind") {
    const next = h.open(scope);
    h.show(next);
    expect(h.attachments.rebind(scope, frame => next.channel.send(frame), next.channel.sendUpload, "foreground")).toBe(true);
  } else {
    h.update(new Map([[scope.deviceId, "new-pairing"]]));
    expect(h.attachments.rebind(scope, () => true, undefined, "foreground")).toBe(false);
  }
  uploaded.resolve(descriptor);
  await uploaded.promise;
  expect(h.upload).toHaveBeenCalledTimes(1);
  expect(h.sends.snapshot()).toEqual({ pending: [], failed: [] });
  expect(m1.finish).toHaveBeenCalledTimes(1);
  expect(h.userFrames().map(frame => frame.client_request_id)).toEqual(outcome === "rebind" ? [m1.pending.id] : []);
});

test("a parked descriptor batch resolves once on its original channel without touching the next draft", () => {
  const h = setup();
  const { context, channel, runtime, readyFrame } = h.original;
  expect(h.attachments.restoreAttachments([descriptor])).toBe(true);
  const text = "/skill:review";
  const m1 = h.enqueue(text, scope, channel, localCommand);
  expect(h.attachments.snapshot().sending?.context.localCommand).toEqual(localCommand);
  expect(h.attachments.park(scope)).toBe(true);
  h.background.retain({ context, runtime, status: new SessionStatusController(), fragments: null, execution: readyFrame });
  h.attachments.disconnect();
  const second = h.open(other);
  h.show(second);
  h.edit(other, "M2");
  h.attachments.addFiles([originalFile()]);
  const nextFiles = h.attachments.snapshot().items;
  h.capability({ status: "checking" });
  h.sends.settle(channel, true);
  expect(h.userFrames()).toEqual([]);
  h.capability(supported);
  h.update();
  h.sends.settle(channel, true);
  expect(h.ready).toHaveBeenCalledTimes(1);
  expect(h.submit).not.toHaveBeenCalled();
  expect(h.upload).not.toHaveBeenCalled();
  expect(h.userFrames()).toEqual([expect.objectContaining({ text, client_request_id: m1.pending.id, session_id: scope.sessionId,
    channel_id: scope.channelId, attachment_ids: [descriptor.attachment_id] })]);
  expect(h.userFrames()[0]).not.toHaveProperty('localCommand');
  expect(runtime.pendingItems).toEqual([expect.objectContaining({ clientRequestId: m1.pending.id, text, localCommand })]);
  expect(second.runtime.pendingItems).toEqual([]);
  expect(h.textFor(other)).toBe("M2");
  expect(h.attachments.snapshot().items).toEqual(nextFiles);
  expect(h.sends.snapshot()).toEqual({ pending: [], failed: [] });
});

test('failed attachments stay isolated across retries, new files, changed leases and revocation', () => {
  const h = setup();
  const { channel } = h.original;
  h.attachments.restoreAttachments([descriptor]);
  const { pending: { id } } = h.enqueue('M1');
  h.edit(scope, 'M2');
  h.sends.settle(channel, false);
  h.attachments.addFiles([originalFile()]);
  const second = h.attachments.snapshot().items;
  expect(h.sends.retry(id, channel, true)).toBe(false);
  expect(h.attachments.snapshot().items).toEqual(second);
  h.attachments.remove(second[0].id);
  expect(h.sends.retry(id, channel, true)).toBe(true);
  h.sends.settle(channel, false);
  const [failed] = h.sends.snapshot().failed;
  expect(h.sends.bubble(failed, scope).queueExpected).toBeUndefined();
  expect(h.sends.bubble(failed, scope).deliveryFailure?.retryable).toBe(true);
  h.capability({ status: 'supported', uploadScope: 'replacement' });
  expect(h.sends.bubble(failed, scope).deliveryFailure?.retryable).toBe(false);
  expect(h.sends.retry(id, channel, false)).toBe(false);
  h.update(new Map());
  expect(h.sends.snapshot().failed).toEqual([]);
  expect(h.attachments.isolatedFiles(scope, id)).toBeUndefined();
  expect(h.userFrames()).toEqual([]);
  expect(h.textFor()).toBe('M2');
});

test.each([other, { ...scope, runtimeInstanceId: 'replacement' }, { ...scope, selfSenderRef: 'replacement' }])(
  'a failed message cannot retry into a different session, runtime or sender: %j', target => {
    const h = setup();
    const { pending: { id } } = h.enqueue('M1');
    h.sends.settle(h.original.channel, false);
    const next = h.open({ ...target, channelId: 'next' });
    h.show(next);
    expect(h.sends.retry(id, next.channel, false)).toBe(false);
    expect(h.sends.isFailed(id)).toBe(true);
    expect(h.userFrames()).toEqual([]);
  });

test("revoking the paired device cancels checking and prevents later callbacks or re-pairing from restoring or sending", () => {
  const h = setup();
  const { channel } = h.original;
  h.attachments.restoreAttachments([descriptor]);
  const m1 = h.enqueue("private M1");
  const duplicate = vi.fn();
  const otherChannel = h.open({ ...scope, channelId: "other-channel-for-same-session" });
  expect(h.sends.start(scope, otherChannel.channel, "duplicate", false, duplicate)).toBe(false);
  expect(duplicate).not.toHaveBeenCalled();
  h.capability({ status: "checking" });
  h.sends.settle(channel, true);
  h.update(new Map());
  expect(h.sends.snapshot()).toEqual({ pending: [], failed: [] });
  expect(h.cancelAttachment).toHaveBeenCalledExactlyOnceWith(descriptor.attachment_id, lease);
  h.capability(supported);
  h.update(new Map([[scope.deviceId, "new-pairing"]]));
  h.sends.settle(channel, true);
  h.sends.settle(channel, false);
  vi.advanceTimersByTime(2 * timeout);
  expect(h.ready).not.toHaveBeenCalled();
  expect(h.userFrames()).toEqual([]);
  expect(m1.restoreText).not.toHaveBeenCalled();
  expect(m1.finish).toHaveBeenCalledTimes(1);
  expect(h.sends.retry(m1.pending.id, channel, false)).toBe(false);
  expect(h.textFor()).toBe("");
});
