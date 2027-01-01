import { StrictMode, useLayoutEffect } from "react";
import { expect, test, vi } from "vitest";
import { render } from "vitest-browser-react";
import type { SessionResourceEvent, SessionResourceFrame, SessionResourceRequest } from "@pi-air/protocol/control";
import { type ControlClient } from "@/lib/control/control-client";
import { makePwaDeviceId, openPwaDatabase, removePwaDeviceData } from "@/lib/pwa/db";
import { attachmentFile, fileKey } from "@/lib/pwa/file-source";
import { ToolDetailsController } from "@/lib/pwa/tool-details";
import { resolveMediaAccess, type MediaProof } from "@/lib/pwa/media-access";
import { useSessionFiles, type SessionResourceTarget } from "./use-session-files";

const deviceId = "w34-hook-dev";
const endpointId = "w34-hook-slot";
const sessionId = "w34-hook-session";
const ownerId = btoa("\xff".repeat(32));
const device = { id: makePwaDeviceId(deviceId), deviceId, pairedAt: "2026-12-21T02:00:00Z", relayUrl: "ws://127.0.0.1" };
const source = { publication_id: "readme", file_name: "original.txt", mime_type: "text/plain", byte_length: 5, tool_call_id: "publish" };

type Exchange = { frame: SessionResourceRequest } & ReturnType<typeof Promise.withResolvers<SessionResourceFrame | undefined>>;
function fakeControl(channelId: string) {
  const sent: Exchange[] = [];
  const listeners: Array<(event: SessionResourceEvent) => void> = [];
  const unsubscribe = vi.fn();
  const client = {
    channelId, fileChannelId: channelId,
    sendFile: async () => new TextEncoder().encode("hello"),
    sessionResource: (_slot: string, _session: string, frame: SessionResourceRequest) => {
      const exchange = { frame, ...Promise.withResolvers<SessionResourceFrame | undefined>() };
      sent.push(exchange);
      return exchange.promise;
    },
    onSessionResource: (listener: (event: SessionResourceEvent) => void) => { listeners.push(listener); return unsubscribe; },
  } satisfies Pick<ControlClient, "channelId" | "fileChannelId" | "sendFile" | "sessionResource" | "onSessionResource">;
  const target: SessionResourceTarget = { client: client as unknown as ControlClient, deviceId, endpointId, sessionId, leafId: "initial-leaf" };
  return { sent, target, listeners, unsubscribe };
}

type MediaOption = Parameters<typeof useSessionFiles>[0]["media"];
async function harness(target: SessionResourceTarget | null, initialMedia?: MediaOption, discovery?: Parameters<typeof useSessionFiles>[0]["discovery"]) {
  let api!: ReturnType<typeof useSessionFiles>;
  const setReading = vi.fn();
  const toolDetailsController = new ToolDetailsController({ get: async () => undefined, put: async () => {} });
  function Harness({ target, paired, media }: { target: SessionResourceTarget | null; paired: boolean; media: MediaOption }) {
    const current = useSessionFiles({ target, ownerId, discovery, devices: paired ? [device] : [], setReading, toolDetailsController, media });
    useLayoutEffect(() => { api = current; });
    return null;
  }
  const tree = (target: SessionResourceTarget | null, paired: boolean, media?: MediaOption) => <StrictMode><Harness target={target} paired={paired} media={media} /></StrictMode>;
  const screen = await render(tree(target, true, initialMedia));
  await vi.waitFor(() => expect(api.readyRef.current).toBe(target !== null));
  return { get api() { return api; }, update: (target: SessionResourceTarget | null, paired = true, media?: MediaOption) => screen.rerender(tree(target, paired, media)), toolDetailsController, setReading };
}

function opened(exchange: Exchange) {
  const { frame } = exchange;
  return { type: "file_opened", protocol_version: 3, resume_anchor: crypto.randomUUID(), file_version: "a".repeat(64), in_reply_to: frame.id, session_id: frame.session_id,
    target_channel_id: frame.channel_id, publication_id: source.publication_id, transfer_id: "file-transfer", file_name: source.file_name,
    mime_type: source.mime_type, byte_length: 5, preview: { kind: "text" } } as const;
}

async function payload(text: string) {
  const bytes = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return { bytes, sha256: Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("") };
}

test("leaf progress keeps the file lease and tool connection generation; true branch changes and unpair fence late replies", async () => {
  const control = fakeControl("controller-A");
  const h = await harness(control.target);
  const initialToken = h.api.view.scopeToken;
  const oldConnection = h.api.toolConnection()!;
  const first = h.api.view.open(source, "download");
  await vi.waitFor(() => expect(control.sent).toHaveLength(1));
  expect(control.sent[0].frame).toMatchObject({ channel_id: "controller-A" });
  const advanced = { ...control.target, leafId: "next-leaf" };
  await h.update(advanced);
  expect(h.api.toolConnection()).toMatchObject({ leafId: advanced.leafId, generation: oldConnection.generation });
  expect(h.api.view.scopeToken).toBe(initialToken);
  control.sent[0].resolve(opened(control.sent[0]));
  await vi.waitFor(() => expect(control.sent[1]?.frame.type).toBe("file_digest"));
  const { bytes, sha256 } = await payload("hello");
  const read = control.sent[1].frame;
  const digest = { protocol_version: 3, type: "file_digest_result", target_channel_id: read.channel_id, session_id: read.session_id, in_reply_to: read.id,
    transfer_id: "file-transfer", file_version: "a".repeat(64), byte_length: bytes.length, sha256 } as const;
  const oldView = h.api.view;
  const oldToolConnection = h.api.toolConnection;
  h.api.invalidateResourceBranch(control.target);
  // 旧事件处理器必须在下一次渲染前失效。
  expect(h.api.readyRef.current).toBe(false);
  expect(oldToolConnection()).toBeNull();
  const requestsBeforeRetry = control.sent.length;
  await oldView.open(source, "download");
  expect(control.sent).toHaveLength(requestsBeforeRetry);
  await h.update(advanced);
  expect(h.api.readyRef.current).toBe(false);
  expect(control.listeners).toHaveLength(1);
  await h.update(null);
  control.sent[1].resolve(digest);
  await first;
  expect(h.api.readyRef.current).toBe(false);
  expect(h.api.view.getState(source.publication_id)).toBeUndefined();
  expect(h.api.view.scopeToken).not.toBe(initialToken);
  expect(control.unsubscribe).toHaveBeenCalled();

  // 权威分支重新核实后可以回到同一个叶 ID，但必须使用全新绑定。
  await h.update(advanced);
  const staleView = h.api.view;
  const reverified = h.api.toolConnection();
  expect(reverified).toMatchObject({ leafId: advanced.leafId, channelId: oldConnection.channelId });
  expect(reverified?.generation).not.toBe(oldConnection.generation);
  expect(oldToolConnection()).toBeNull();
  const pending = h.api.view.open(source, "download");
  await vi.waitFor(() => expect(control.sent.at(-1)?.frame.type).toBe("file_open"));
  oldView.cancel();
  expect(staleView.getState(source.publication_id)?.phase).toBe("opening");
  const late = control.sent.at(-1)!;
  await h.update(control.target, false);
  late.resolve(opened(late));
  await pending;
  expect(staleView.getState(source.publication_id)).toBeUndefined();
  expect(h.api.toolConnection()).toBeNull();
  expect(h.api.view.active).toBe(false);
});

test.each(['ready', 'error', 'video'])('switching away during view keeps full reads and suppresses late playback: %s', async outcome => {
  const a = fakeControl('control');
  const b = { ...a.target, endpointId: 'other-slot', sessionId: 'other-session' };
  const h = await harness(a.target, undefined, { deviceReads: new Map(), getControlClient: () => a.target.client });
  const original = h.api.controller;
  const pending = h.api.view.open(source, 'view');
  await vi.waitFor(() => expect(a.sent).toHaveLength(1));
  await h.update(b);
  expect(original.snapshot().active).toBe(true);
  const reply = opened(a.sent[0]);
  a.sent[0].resolve(outcome === 'video' ? { ...reply, mime_type: 'video/mp4', preview: { kind: 'video' } } : reply);
  if (outcome !== 'video') {
    await vi.waitFor(() => expect(a.sent[1]?.frame.type).toBe('file_digest'));
    const { id, channel_id } = a.sent[1].frame;
    const base = { protocol_version: 3, target_channel_id: channel_id, session_id: sessionId, in_reply_to: id, transfer_id: reply.transfer_id } as const;
    a.sent[1].resolve(outcome === 'ready'
      ? { ...base, type: 'file_digest_result', file_version: reply.file_version, byte_length: 5, sha256: (await payload('hello')).sha256 }
      : { ...base, type: 'file_error', code: 'file_changed' });
  }
  await pending;
  expect(h.api.view.getState(source.publication_id)).toBeUndefined();
  expect(original.playback(source.publication_id)).toBeUndefined();
  expect(a.sent.map(s => s.frame.type)).toEqual(outcome === 'video' ? ['file_open', 'file_close'] : ['file_open', 'file_digest', 'file_close']);
  await h.update(a.target);
  if (outcome !== 'video') expect(h.api.view.getState(source.publication_id)).toMatchObject({ phase: outcome });
});

test("switching views keeps the download at its source and never clicks in a different session", async () => {
  const a = fakeControl("control");
  const b = { ...a.target, endpointId: "other-slot", sessionId: "other-session" };
  const h = await harness(a.target, undefined, { deviceReads: new Map(), getControlClient: () => a.target.client });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  try {
    const initial = h.api.controller;
    const pending = h.api.view.download!(source);
    await vi.waitFor(() => expect(a.sent).toHaveLength(1));
    await h.update(b);
    expect(h.api.controller).not.toBe(initial);
    expect(initial.snapshot().active).toBe(true);
    a.sent[0].resolve(opened(a.sent[0]));
    await vi.waitFor(() => expect(a.sent[1]?.frame.type).toBe("file_digest"));
    const read = a.sent[1].frame;
    const { sha256 } = await payload("hello");
    a.sent[1].resolve({ protocol_version: 3, type: "file_digest_result", target_channel_id: read.channel_id, session_id: sessionId,
      in_reply_to: read.id, transfer_id: "file-transfer", file_version: "a".repeat(64), byte_length: 5, sha256 });
    await pending;
    expect(click).not.toHaveBeenCalled();
    expect(h.api.view.getState(source.publication_id)).toBeUndefined();
    expect(h.api.tasks.busy).toBe(true);
    await h.update(a.target);
    expect(h.api.controller).toBe(initial);
    expect(h.api.view.getState(source.publication_id)).toMatchObject({ phase: "ready", stage: "save_ready", sha256 });
    expect(click).not.toHaveBeenCalled();
    await h.api.view.download!(source);
    expect(click).toHaveBeenCalledTimes(1);
    expect(h.api.tasks.busy).toBe(false);
    expect(a.sent.filter(exchange => exchange.frame.type === "file_open")).toHaveLength(1);
  } finally { click.mockRestore(); }
});

test("an already absent target can reverify the same leaf after a branch change", async () => {
  const control = fakeControl("controller-A");
  const h = await harness(control.target);
  const old = h.api.toolConnection();
  expect(old).not.toBeNull();
  await h.update(null);
  h.api.invalidateResourceBranch(control.target);
  expect(h.api.readyRef.current).toBe(false);
  expect(control.listeners).toHaveLength(1);
  await h.update(control.target);
  const next = h.api.toolConnection();
  expect(next).toMatchObject({ leafId: control.target.leafId, channelId: old?.channelId });
  expect(next?.generation).not.toBe(old?.generation);
});

test("delivery media uses only a current proof or retained memory, without changing ordinary files or tools", async () => {
  const a = fakeControl("media-A");
  const b = fakeControl("media-B");
  const scope = { deviceId, endpointId, sessionId };
  const key = JSON.stringify(scope);
  const image = { ...source, publication_id: crypto.randomUUID(), file_name: "image.png", mime_type: "image/png" };
  const second = { ...image, publication_id: crypto.randomUUID() };
  let live = true;
  const proof: MediaProof = { source: {}, client: a.target.client, leafId: "initial-leaf", placement: "project", current: () => live };
  const blocked = resolveMediaAccess(null, key, null, false);
  const verified = resolveMediaAccess(null, key, proof, false);
  const retained = resolveMediaAccess(verified.grant, key, null, false);
  const media = ({ access, grant, reset }: ReturnType<typeof resolveMediaAccess>): MediaOption => ({ access, grant, reset: reset ? {} : undefined, scope });
  const h = await harness(a.target, media(blocked));
  await h.api.view.open(image, "download");
  expect(a.sent).toHaveLength(0);
  // 同一个 Control 门面仍能执行普通文件操作。
  const ordinary = h.api.view.open(source, "download");
  await vi.waitFor(() => expect(a.sent[0]?.frame).toMatchObject({ type: "file_open", publication_id: source.publication_id }));
  h.api.view.cancel();
  await ordinary;
  await h.update(a.target, true, media(verified));
  expect(h.api.mediaAccess).toBe("online");
  const online = h.api.view;
  const fetching = online.open(image, "download");
  await vi.waitFor(() => expect(a.sent[1]?.frame).toMatchObject({ type: "file_open", publication_id: image.publication_id }));
  a.sent[1].resolve({ ...opened(a.sent[1]), publication_id: image.publication_id, file_name: image.file_name, mime_type: image.mime_type,
    preview: { kind: "image", width: 1, height: 1 } });
  await vi.waitFor(() => expect(a.sent[2]?.frame.type).toBe("file_digest"));
  const frame = a.sent[2].frame;
  const { bytes, sha256 } = await payload("hello");
  a.sent[2].resolve({ protocol_version: 3, type: "file_digest_result", target_channel_id: frame.channel_id, session_id: frame.session_id, in_reply_to: frame.id,
    transfer_id: "file-transfer", file_version: "a".repeat(64), byte_length: bytes.length, sha256 });
  await fetching;
  const ready = h.api.view.getState(image.publication_id);
  expect(ready).toMatchObject({ phase: "ready", sha256 });
  const token = h.api.view.scopeToken;
  const pending = h.api.view.open(second, "view");
  await vi.waitFor(() => expect(a.sent.at(-1)?.frame).toMatchObject({ type: "file_open", publication_id: second.publication_id }));
  const late = a.sent.at(-1)!;
  live = false;
  expect(online.getState(image.publication_id)).toBeUndefined();
  await h.update(null, true, media(retained));
  late.resolve({ ...opened(late), publication_id: second.publication_id });
  await pending;
  expect(h.api.mediaAccess).toBe("retained");
  expect(h.api.view.scopeToken).toBe(token);
  expect(h.api.view.getState(image.publication_id)).toEqual(ready);
  expect(h.api.view.getState(second.publication_id)).toBeUndefined();

  await h.update(b.target, true, media(retained));
  const beforeReverify = h.api.view;
  await beforeReverify.open(second, "view");
  expect(b.sent).toHaveLength(0);
  const current = resolveMediaAccess(retained.grant, key, { ...proof, source: {}, client: b.target.client, current: () => true, managedContinuity: true }, false);
  await h.update(b.target, true, media(current));
  expect(h.api.mediaAccess).toBe("online");
  expect(h.api.view.getState(image.publication_id)).toEqual(ready);
  expect(beforeReverify.getState(image.publication_id)).toBeUndefined();
  const old = h.api.view;
  const tool = h.api.toolConnection();
  await h.update(b.target, true, media(resolveMediaAccess(current.grant, key, null, true)));
  expect(h.api.mediaAccess).toBe("blocked");
  expect(h.api.view.scopeToken).not.toBe(token);
  expect(h.api.view.getState(image.publication_id)).toBeUndefined();
  expect(old.getState(image.publication_id)).toBeUndefined();
  expect(h.api.toolConnection()).toEqual(tool);
});

test("uploaded originals from a real Worker scope retain the original owner and pairing address", async () => {
  const db = await openPwaDatabase();
  await db.devices.put(device);
  try {
    const control = fakeControl("controller-A");
    const h = await harness(control.target);
    const { bytes, sha256 } = await payload("saved");
    const selfSenderRef = (await payload(ownerId)).sha256.slice(0, 32);
    const file = new File([bytes], "saved.txt", { type: "text/plain" });
    const descriptor = { attachment_id: "attachment", file_name: file.name, mime_type: file.type, byte_length: bytes.byteLength, sha256 };
    const worker = { deviceId, endpointId, sessionId, selfSenderRef, runtimeInstanceId: "real-worker", channelId: "worker-channel", leafId: "worker-leaf" };
    h.api.controller.uploaded(worker, file, descriptor);
    const attachment = attachmentFile(descriptor);
    await h.api.view.open(attachment, "download");
    expect(h.api.view.getState(fileKey(attachment))).toMatchObject({ phase: "ready", text: "saved", sha256 });
    expect(control.sent).toHaveLength(0);
    const cachedToken = h.api.view.scopeToken;
    const other = fakeControl("controller-B");
    await h.update(other.target);
    expect(h.api.view.scopeToken).toBe(cachedToken);
    expect(h.api.view.getState(fileKey(attachment))).toMatchObject({ phase: "ready" });
    const newSession = { ...other.target, sessionId: "unrelated-session" };
    await h.update(newSession);
    expect(h.api.view.getState(fileKey(attachment))).toBeUndefined();
    expect(h.api.view.scopeToken).not.toBe(cachedToken);
  } finally { await removePwaDeviceData(deviceId, device.id); }
});
