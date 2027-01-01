import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { SlotSummary } from '@pi-air/protocol/control';
import { canonicalBase64Bytes, type OwnerRoute, type RouteToOwner } from '@pi-air/protocol/outer';
import type { AttachmentDescriptor, ClientFrame, ServerFrame } from '@pi-air/protocol/session';
import type { ControlClient } from '../control/control-client';
import { encodeBase64 } from '../pi-air/encoding';
import { decodeClientFrameV2, encodeServerFrameV2 } from '../pi-air/protocol-v2';
import type { RelayClient, RelayClientEventMap } from '../pi-air/relay-client';
import { workspaceSessionKey } from './active-selection-keys';
import { AttachmentComposer, type AttachmentReadyMessage } from './attachment-composer';
import { ATTACHMENT_RECONNECT_MS } from './attachment-composer-target';
import type { AttachmentCapability } from './attachment-upload-types';
import { BackgroundSessions } from './background-sessions';
import { watchDraftIdentityRemoval } from './draft-storage';
import { sessionDraftKey } from './session-draft-key';
import type { UnifiedSession } from './unified-sessions';
import { ResumeSends, submitInBackground, type ResumeSend } from './use-resume-sends';
import type { SessionLauncher } from './use-session-launcher';

vi.mock(import('./timeline-store'), async importOriginal => ({
  ...await importOriginal(),
  bindLiveHistory: () => async (write: () => Promise<void>) => { await write(); return true; },
  latestTimelineEvent: vi.fn(async () => null), ensureTimelineBranchCheckpoint: vi.fn(async () => null),
  loadTimeline: vi.fn(async () => []), mergeTimelineEvents: vi.fn(async () => {}), replaceTimelineEvents: vi.fn(async () => {}),
}));

const owner = 'owner';
const channelId = 'original-channel';
const target = { deviceId: 'host', endpointId: 'slot', sessionId: 'session', runtimeInstanceId: 'runtime' };
const key = workspaceSessionKey(target.deviceId, target.endpointId, target.sessionId);
const otherKey = workspaceSessionKey(target.deviceId, 'other-slot', 'other-session');
const slot: SlotSummary = { slot_id: target.endpointId, session_id: target.sessionId, project_id: 'project', state: 'stopped' };
const liveSlot: SlotSummary = { ...slot, state: 'ready', runtime_instance_id: target.runtimeInstanceId };
const row: UnifiedSession = { ...target, key, slot, slotId: slot.slot_id, title: 'Original', liveness: 'stopped',
  canResume: true, liveReady: false, working: false, completedUnseen: false, hasLocalHistory: false };
const liveRow: UnifiedSession = { ...row, slot: liveSlot, canResume: false, liveReady: true, liveness: 'online',
  endpoint: { endpoint_id: slot.slot_id, runtime_instance_id: target.runtimeInstanceId, metadata: { name: 'Original' } } };
const anchor = { seq: 1, id: 'anchor' };
const version = { protocol_version: 3 } as const;
const session = { session_id: target.sessionId, leaf_id: 'leaf' } as const;
const supported = { status: 'supported', uploadScope: 'upload-lease' } as const;
const descriptor: AttachmentDescriptor = { attachment_id: 'attachment', file_name: 'example.txt', mime_type: 'text/plain',
  byte_length: 7, sha256: 'a'.repeat(64) };
const control = (fileChannelId = 'original-pairing') => ({ fileChannelId }) as ControlClient;
const flush = () => vi.advanceTimersByTimeAsync(0);
const cleanup: Array<() => void> = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('document', { hidden: true });
  vi.stubGlobal('window', { setTimeout, clearTimeout });
});
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function harness() {
  const routes = new Set<RelayClientEventMap['route']>();
  const states = new Set<RelayClientEventMap['state']>();
  const frames: ClientFrame[] = [];
  const transport = { state: 'open' as Parameters<RelayClientEventMap['state']>[0], ownerId: owner,
    on: (event: 'route' | 'state', callback: never) => {
      const listeners = event === 'route' ? routes : states;
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    sendRoute: (route: OwnerRoute) => { frames.push(decodeClientFrameV2(canonicalBase64Bytes(route.ct)!)); return true; },
  };
  const relay = transport as unknown as RelayClient;
  const emit = (frame: ServerFrame) => {
    const route: RouteToOwner = { type: 'route', purpose: 'session', device_id: target.deviceId,
      target: { kind: 'session', endpoint_id: target.endpointId, runtime_instance_id: target.runtimeInstanceId },
      route_id: 'route', delivery_id: 'delivery', target_owner_id: owner, traffic_class: 'normal',
      ct: encodeBase64(encodeServerFrameV2(frame), 'standard') };
    for (const receive of routes) receive(route);
  };
  const ofType = <T extends ClientFrame['type']>(type: T) => frames.filter((frame): frame is Extract<ClientFrame, { type: T }> => frame.type === type);
  let list: ReadonlyMap<string, ResumeSend> = new Map();
  const sends = new ResumeSends(next => { list = next; });
  const unwatch = watchDraftIdentityRemoval(sends.forget);
  const upload = vi.fn<(file: File) => Promise<typeof descriptor>>(async () => descriptor);
  let capability: ((value: AttachmentCapability) => void) | undefined;
  const delivered = vi.fn((message: AttachmentReadyMessage) => {
    const entry = background.findReadyUpload(message.target);
    return entry ? submitInBackground(background, entry, message) : 'not-handled';
  });
  const attachments: AttachmentComposer = new AttachmentComposer({ onReady: delivered, onChange: vi.fn(), createClient: changed => ({
    connect: () => { capability = changed; changed({ status: 'checking' }); },
    disconnect: () => changed({ status: 'unknown' }), receive: () => false, upload,
    cancel: vi.fn(async () => {}), cancelAttachment: vi.fn(async () => {}), release: vi.fn(), dispose: vi.fn(),
  }) });
  const background: BackgroundSessions = new BackgroundSessions({ active: vi.fn(), canSend: () => true, onMalformed: vi.fn(), noteReply: vi.fn(), history: vi.fn(),
    hasTransfer: scope => attachments.hasBoundWork(scope), disconnected: (scope, recover) => attachments.disconnectBackground(scope, recover),
    onBranchInvalidated: scope => { attachments.invalidateTarget(scope); sends.invalidateTarget(scope); },
  });
  const prepare = vi.spyOn(background, 'prepare');
  const startFor = vi.spyOn(attachments, 'startFor');
  cleanup.push(() => { unwatch(); sends.clear(); background.clear(); attachments.dispose(); });
  const originalClient = control();
  const direct = Promise.withResolvers<SlotSummary | null>();
  const resume = vi.fn<SessionLauncher['resume']>(() => direct.promise);
  const foreground = vi.fn(() => null);
  const settleText = vi.fn();
  const restoreText = vi.fn(() => true);
  const file = new File(['example'], 'example.txt', { type: 'text/plain' });
  attachments.selectLocal(target);
  expect(attachments.addFiles([file])).toBeNull();
  const files = attachments.snapshot().items.map(item => item.id);
  const send: ResumeSend = { id: 'intent', row, deviceId: target.deviceId, text: ' Original draft ', slot, files, anchor,
    client: originalClient, phase: 'restoring', createdAt: Date.now(),
    context: { draftKey: sessionDraftKey(target.deviceId, target.endpointId, target.sessionId), draftVersion: 1,
      clientRequestId: 'intent', settleText, restoreText } };
  const options: Parameters<ResumeSends['update']>[0] = { owner, devices: [target.deviceId], relay, generation: 1, channelId,
    launcher: { resume } as unknown as SessionLauncher, attachments, background, selected: key, rows: [row], getClient: () => originalClient,
    refresh: vi.fn(), blocked: () => false, foreground, submit: vi.fn(() => 'not-handled' as const),
  };
  const update = () => sends.update({ ...options });
  update();
  expect(sends.start(send)).toBe(true);
  const selectedFile = () => attachments.snapshot().items[0];
  function switchAway() {
    options.selected = otherKey;
    attachments.selectLocal({ ...target, endpointId: 'other-slot', sessionId: 'other-session' });
    expect(attachments.addFiles([new File(['other'], 'other.txt')])).toBeNull();
    update();
  }
  function drop() {
    transport.state = 'closed';
    background.disconnect();
    for (const receive of states) receive('closed');
    options.relay = null;
    options.getClient = () => null;
    options.rows = [];
  }
  function reconnect(client = control()) {
    transport.state = 'open';
    options.relay = relay;
    options.generation++;
    options.getClient = () => client;
    options.rows = [liveRow];
    update();
    background.reconcile(relay, new Set(options.devices), options.devices, options.rows, options.selected);
  }
  async function success() {
    options.rows = [liveRow];
    direct.resolve(liveSlot);
    await flush();
    update();
  }
  async function prepareReady() {
    const hello = ofType('session_hello').at(-1)!;
    emit({ ...version, ...session, type: 'session_ready', target_channel_id: hello.channel_id, in_reply_to: hello.id,
      head_seq: 1, self_sender_ref: owner, tool_details: 1 });
    await flush();
    const sync = ofType('session_sync').at(-1)!;
    emit({ ...version, ...session, type: 'session_history_chunk', target_channel_id: sync.channel_id, in_reply_to: sync.id,
      chunk_index: 0, fragments: [], final_chunk: true, eos: true,
      events: [{ ...session, event_seq: anchor.seq, event_id: anchor.id, timestamp: 1, group_id: 'group', kind: 'assistant',
        status: 'complete', blocks: [{ type: 'text', text: 'Original history' }] }] });
    await flush();
    update();
  }
  return { send, sends, options, update, pending: () => list.get(key), direct, resume, prepare, startFor, delivered, upload, foreground,
    settleText, restoreText, selectedFile, file, switchAway, drop, reconnect, success, prepareReady, emit, ofType,
    allowUpload: () => { capability?.(supported); update(); } };
}

test('recovers preparation and then an interrupted capability check without reopening the selected session or resending', async () => {
  const h = harness();
  expect(h.sends.start({ ...h.send, id: 'duplicate-click' })).toBe(false);
  h.switchAway();
  await h.success();
  expect(h.pending()?.phase).toBe('connecting');
  expect(h.prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(target), channelId, anchor, { recover: true });
  h.drop();
  h.update();
  await vi.advanceTimersByTimeAsync(5_000);
  h.reconnect();
  expect(h.prepare).toHaveBeenCalledTimes(1);
  await h.prepareReady();
  expect(h.pending()?.phase).toBe('ready');
  expect(h.startFor).not.toHaveBeenCalled();
  h.drop();
  h.update();
  await vi.advanceTimersByTimeAsync(5_000);
  h.reconnect();
  await h.prepareReady();
  expect(h.prepare).toHaveBeenNthCalledWith(2, expect.objectContaining(target), channelId, anchor, { recover: true });
  expect(h.ofType('session_hello').map(frame => frame.channel_id)).toEqual([channelId, channelId, channelId]);
  h.allowUpload();
  await flush();
  h.update();
  expect(h.resume).toHaveBeenCalledTimes(1);
  expect(h.startFor).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(target), 'Original draft',
    expect.objectContaining({ clientRequestId: h.send.id, draftVersion: 1 }), h.send.files);
  expect(h.upload.mock.calls.map(([file]) => file)).toEqual([h.file]);
  expect(h.ofType('user_message')).toEqual([expect.objectContaining({ session_id: target.sessionId, channel_id: channelId,
    client_request_id: h.send.id, text: 'Original draft', attachment_ids: [descriptor.attachment_id] })]);
  expect(h.pending()).toBeUndefined();
  expect(h.foreground).not.toHaveBeenCalled();
  expect(h.selectedFile()?.fileName).toBe('other.txt');
  expect(h.restoreText).not.toHaveBeenCalled();
  expect(h.settleText).toHaveBeenCalledTimes(1);
});

test('rechecks the first interruption deadline before a resumed page can hand off, even without a timer callback', async () => {
  const h = harness();
  h.switchAway();
  await h.success();
  await h.prepareReady();
  await vi.advanceTimersByTimeAsync(10_000);
  h.drop(); // 同一轮渲染可能跳过不可用态；Relay 的关闭仍是第一次中断。
  const firstDeadline = Date.now() + ATTACHMENT_RECONNECT_MS;
  await vi.advanceTimersByTimeAsync(4_000);
  h.reconnect();
  await h.prepareReady();
  h.drop();
  h.update();
  await vi.advanceTimersByTimeAsync(8_000);
  h.reconnect();
  await h.prepareReady();
  vi.setSystemTime(firstDeadline - 1);
  h.update();
  expect(h.pending()?.phase).toBe('ready');
  vi.setSystemTime(firstDeadline);
  h.allowUpload();
  expect(h.pending()).toMatchObject({ phase: 'failed', text: h.send.text, files: h.send.files });
  expect(h.startFor).not.toHaveBeenCalled();
  expect(h.settleText).not.toHaveBeenCalled();
  expect(h.restoreText).not.toHaveBeenCalled();
  expect(h.resume).toHaveBeenCalledTimes(1);
});

test('a late second preparation cannot cross the first interruption deadline', async () => {
  const h = harness();
  h.switchAway();
  await h.success();
  await h.prepareReady();
  h.drop();
  const deadline = Date.now() + ATTACHMENT_RECONNECT_MS;
  await vi.advanceTimersByTimeAsync(29_000);
  h.reconnect();
  vi.setSystemTime(deadline);
  await h.prepareReady();
  expect(h.pending()?.phase).toBe('failed');
  expect(h.startFor).not.toHaveBeenCalled();
  expect(h.resume).toHaveBeenCalledTimes(1);
});

test('an unknown restore may settle through its original request but does not prepare or submit', async () => {
  const h = harness();
  const progress = h.resume.mock.calls[0]?.[2];
  progress?.('original-request', 'unknown');
  h.direct.resolve(null);
  await flush();
  expect(h.pending()).toMatchObject({ phase: 'unknown', requestId: 'original-request' });
  h.switchAway();
  h.reconnect();
  progress?.('original-request', 'settled');
  h.update();
  expect(h.pending()).toMatchObject({ phase: 'failed', text: h.send.text, files: h.send.files });
  expect(h.prepare).not.toHaveBeenCalled();
  expect(h.delivered).not.toHaveBeenCalled();
  expect(h.settleText).not.toHaveBeenCalled();
  expect(h.resume).toHaveBeenCalledTimes(1);
});

test('a branch change during preparation invalidates the intent but preserves the original files and draft', async () => {
  const h = harness();
  await h.success();
  h.emit({ ...version, ...session, type: 'reset', reason: 'branch_changed', target_channel_id: channelId });
  await flush();
  h.reconnect();
  expect(h.pending()).toMatchObject({ phase: 'failed', text: h.send.text, files: h.send.files });
  expect(h.selectedFile()).toMatchObject({ id: h.send.files[0], status: 'draft' });
  expect(h.prepare).toHaveBeenCalledTimes(1);
  expect(h.startFor).not.toHaveBeenCalled();
  expect(h.settleText).not.toHaveBeenCalled();
});

test('a new pairing cannot claim the interrupted intent even with the same owner and runtime', async () => {
  const h = harness();
  h.switchAway();
  await h.success();
  await h.prepareReady();
  h.drop();
  h.update();
  h.reconnect(control('new-pairing'));
  expect(h.pending()).toBeUndefined();
  expect(h.prepare).toHaveBeenCalledTimes(1);
  expect(h.startFor).not.toHaveBeenCalled();
  expect(h.settleText).not.toHaveBeenCalled();
});
