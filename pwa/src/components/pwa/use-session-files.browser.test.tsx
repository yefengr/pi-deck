import { StrictMode, useLayoutEffect } from "react";
import { expect, test, vi } from "vitest";
import { render } from "vitest-browser-react";
import type { SessionResourceEvent, SessionResourceFrame, SessionResourceRequest } from "@pi-deck/protocol/control";
import { type ControlClient } from "@/lib/control/control-client";
import { makePwaDeviceId, openPwaDatabase, removePwaDeviceData } from "@/lib/pwa/db";
import { attachmentFile, fileKey } from "@/lib/pwa/file-source";
import { ToolDetailsController } from "@/lib/pwa/tool-details";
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
    channelId,
    sessionResource: (_slot: string, _session: string, frame: SessionResourceRequest) => {
      const exchange = { frame, ...Promise.withResolvers<SessionResourceFrame | undefined>() };
      sent.push(exchange);
      return exchange.promise;
    },
    onSessionResource: (listener: (event: SessionResourceEvent) => void) => { listeners.push(listener); return unsubscribe; },
  } satisfies Pick<ControlClient, "channelId" | "sessionResource" | "onSessionResource">;
  const target: SessionResourceTarget = { client: client as unknown as ControlClient, deviceId, endpointId, sessionId, leafId: "initial-leaf" };
  return { sent, target, listeners, unsubscribe };
}

async function harness(target: SessionResourceTarget | null) {
  let api!: ReturnType<typeof useSessionFiles>;
  const setReading = vi.fn();
  const toolDetailsController = new ToolDetailsController({ get: async () => undefined, put: async () => {} });
  function Harness({ target, paired }: { target: SessionResourceTarget | null; paired: boolean }) {
    const current = useSessionFiles({ target, ownerId, devices: paired ? [device] : [], setReading, toolDetailsController });
    useLayoutEffect(() => { api = current; });
    return null;
  }
  const tree = (target: SessionResourceTarget | null, paired: boolean) => <StrictMode><Harness target={target} paired={paired} /></StrictMode>;
  const screen = await render(tree(target, true));
  await vi.waitFor(() => expect(api.readyRef.current).toBe(target !== null));
  return { get api() { return api; }, update: (target: SessionResourceTarget | null, paired = true) => screen.rerender(tree(target, paired)), toolDetailsController, setReading };
}

function opened(exchange: Exchange) {
  const { frame } = exchange;
  return { type: "file_opened", protocol_version: 2, in_reply_to: frame.id, session_id: frame.session_id,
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
  await vi.waitFor(() => expect(control.sent[1]?.frame.type).toBe("file_read"));
  const { bytes, sha256 } = await payload("hello");
  const read = control.sent[1].frame;
  const chunk = { protocol_version: 2, type: "file_chunk", target_channel_id: read.channel_id, session_id: read.session_id, in_reply_to: read.id,
    transfer_id: "file-transfer", offset: 0, final: true, total_bytes: bytes.byteLength, sha256, data_base64: btoa("hello") } as const;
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
  control.sent[1].resolve(chunk);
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
