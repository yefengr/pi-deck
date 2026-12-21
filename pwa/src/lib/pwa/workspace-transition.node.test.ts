import type { WorkspaceSwitchFrame } from "@pi-deck/protocol/session";
import { expect, test, vi } from "vitest";
import { getMessages } from "../i18n";
import { AttachmentComposer, type AttachmentUploadPort } from "./attachment-composer";
import { sessionDraftKey } from "./session-draft-key";
import type { TimelineScope } from "./timeline-runtime";
import { WorkspaceTransition } from "./workspace-transition";

const source: TimelineScope = { deviceId: "computer", endpointId: "slot", runtimeInstanceId: "runtime", sessionId: "original",
  selfSenderRef: "owner", channelId: "channel", leafId: null };
const target = { ...source, sessionId: "workspace" };
const receipt = { protocol_version: 2, type: "workspace_switch", status: "completed", workspace_name: "Tree", created: true,
  operation_id: "move", session_id: source.sessionId, target_session_id: target.sessionId, leaf_id: null } satisfies WorkspaceSwitchFrame;
const sourceKey = sessionDraftKey(source.deviceId, source.endpointId, source.sessionId);
const targetKey = sessionDraftKey(target.deviceId, target.endpointId, target.sessionId);

function setup() {
  const onReady = vi.fn();
  const port: AttachmentUploadPort = { connect: vi.fn(), disconnect: vi.fn(), receive: () => false,
    upload: vi.fn(), cancel: async () => {}, cancelAttachment: async () => {}, release: vi.fn(), dispose: vi.fn() };
  const files = new AttachmentComposer({ onChange: vi.fn(), onReady, createClient: (capable) => ({ ...port,
    connect: () => capable({ status: "supported", uploadScope: "lease" }),
  }) });
  files.connect(source, () => true);
  files.addFiles([new File(["draft"], "example.txt")]);
  const ui = { busy: vi.fn(), notify: vi.fn() };
  const commit = vi.fn();
  return { files, ui, commit, operation: new WorkspaceTransition(ui), port, onReady };
}

test("a real workspace completion and matching handshake move stable text and File together", () => {
  const { files, operation, commit, port, onReady } = setup();
  const drafts = { [sourceKey]: "unsent", other: "unrelated" };
  const versions = new Map([[sourceKey, 3]]);
  const ids = files.previewItemIds();
  operation.receive(receipt, source, source, files, drafts, versions);
  files.connect(target, () => true);
  expect(operation.ready(target, source.sessionId, files, drafts, versions, commit)).toBe(true);
  expect(commit).toHaveBeenCalledExactlyOnceWith({ [targetKey]: "unsent", other: "unrelated" });
  expect(files.snapshot().items.map(({ id }) => id)).toEqual(ids);
  expect(port.upload).not.toHaveBeenCalled();
  expect(onReady).not.toHaveBeenCalled();
  files.dispose();
});

test("a same-session replacement keeps its draft without treating it as a workspace move", () => {
  const { files, operation, commit, ui } = setup();
  const drafts = { [sourceKey]: "unsent" };
  const upgraded = { ...source, runtimeInstanceId: "new generation", channelId: "next" };
  operation.receive({ ...receipt, target_session_id: source.sessionId }, source, source, files, drafts, new Map());
  files.connect(upgraded, () => true);
  expect(operation.ready(upgraded, source.sessionId, files, drafts, new Map(), commit)).toBe(false);
  expect(commit).not.toHaveBeenCalled();
  expect(ui.notify).not.toHaveBeenCalled();
  expect(files.snapshot().items).toHaveLength(1);
  files.dispose();
});

test("a remote-only attachment keeps the entire original draft and reports it after the workspace handshake", () => {
  const { files, operation, commit, ui } = setup();
  const drafts = { [sourceKey]: "keep me" };
  expect(files.restoreAttachments([{ attachment_id: "attachment-queued", file_name: "queued.txt", mime_type: "text/plain",
    byte_length: 8, sha256: "a".repeat(64) }])).toBe(true);
  operation.receive(receipt, source, source, files, drafts, new Map());
  expect(ui.notify).not.toHaveBeenCalled();
  files.connect(target, () => true);
  expect(operation.ready(target, source.sessionId, files, drafts, new Map(), commit)).toBe(true);
  expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining(getMessages().workspace.draftKept), { sessionScoped: true, kind: "info" });
  expect(commit).not.toHaveBeenCalled();
  expect(files.snapshot().items).toHaveLength(0);
  files.connect(source, () => true);
  expect(files.snapshot().items).toHaveLength(2);
  files.dispose();
});

test("a later destination edit blocks both parts of the workspace draft handoff", () => {
  const { files, operation, commit } = setup();
  const drafts = { [sourceKey]: "unsent" };
  operation.receive(receipt, source, source, files, drafts, new Map());
  files.connect(target, () => true);
  expect(operation.ready(target, source.sessionId, files, drafts, new Map([[targetKey, 1]]), commit)).toBe(true);
  expect(commit).not.toHaveBeenCalled();
  expect(files.snapshot().items).toHaveLength(0);
  files.connect(source, () => true);
  expect(files.snapshot().items).toHaveLength(1);
  files.dispose();
});
