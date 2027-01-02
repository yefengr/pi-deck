import { afterEach, describe, expect, test, vi } from "vitest";
import type { AttachmentDescriptor } from "@pi-air/protocol/session";
import { AttachmentComposer, attachmentTargetKey, type AttachmentUploadPort, type AttachmentReadyMessage } from "./attachment-composer";
import type { TimelineScope } from "./timeline-runtime";
import type { SubmitOutcome } from "./message-submission";
import type { AttachmentCapability, AttachmentUploadProgress } from "./attachment-upload-types";
import { ATTACHMENT_RECONNECT_MS } from "./attachment-composer-target";
import { clearStoredDeviceDrafts, clearStoredDrafts, resetDraftStorageForTest } from "./draft-storage";
import { prepareLaunchAttachments } from "./launch-handoff";

const scope: TimelineScope = { deviceId: "device", endpointId: "endpoint", runtimeInstanceId: "runtime", sessionId: "session",
  selfSenderRef: "owner", channelId: "channel", leafId: "leaf" };
const context = { draftKey: "draft", draftVersion: 1 };
const file = (name: string) => new File(["original"], name, { type: "application/octet-stream" });
function descriptor(name: string): AttachmentDescriptor {
  return { attachment_id: `attachment-${name}`, file_name: name, mime_type: "application/octet-stream", byte_length: 8, sha256: "a".repeat(64) };
}
class UploadPort implements AttachmentUploadPort {
  readonly jobs = new Map<string, { file: File; resolve(value: AttachmentDescriptor): void; reject(error: unknown): void;
    progress(value: AttachmentUploadProgress): void; signal?: AbortSignal }>();
  readonly cancel = vi.fn(async () => undefined);
  readonly cancelAttachment = vi.fn<AttachmentUploadPort["cancelAttachment"]>(async () => undefined);
  readonly release = vi.fn();
  readonly disconnect = vi.fn();
  readonly dispose = vi.fn();
  readonly receive = vi.fn(() => false);
  lease = "lease";
  checking = false;
  constructor(readonly changed: (value: AttachmentCapability) => void) {}
  readonly connect = vi.fn<AttachmentUploadPort["connect"]>(() => {
    this.changed(this.checking ? { status: "checking" } : { status: "supported", uploadScope: this.lease });
  });
  upload(source: File, id: string, progress: (value: AttachmentUploadProgress) => void, signal?: AbortSignal) {
    return new Promise<AttachmentDescriptor>((resolve, reject) => { this.jobs.set(id, { file: source, resolve, reject, progress, signal }); });
  }
  job(name: string) { return [...this.jobs.values()].findLast((job) => job.file.name === name)!; }
  async finish(name: string) { this.job(name).resolve(descriptor(name)); await Promise.resolve(); }
  async fail(name: string, code = "io_error") { this.job(name).reject({ code }); await Promise.resolve(); }
}
const composers = new Set<AttachmentComposer>();
afterEach(() => {
  for (const composer of composers) composer.dispose();
  composers.clear();
  resetDraftStorageForTest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(ready: (message: AttachmentReadyMessage) => SubmitOutcome = () => "handled") {
  const clients: UploadPort[] = [];
  const onReady = vi.fn(ready);
  const onChange = vi.fn();
  const composer = new AttachmentComposer({ onReady, onChange, createClient: (changed) => {
    const client = new UploadPort(changed); clients.push(client); return client;
  } });
  composers.add(composer);
  composer.connect(scope, () => true);
  return { composer, onReady, onChange, clients, client: clients[0] };
}

describe("attachments held for online configuration", () => {
  function config(clientRequestId = "configured-message") {
    return { ...context, clientRequestId, onUnsubmitted: vi.fn(), settleText: vi.fn(), restoreText: vi.fn(() => true) };
  }

  test("holds originals without starting and only releases the exact parked batch once", async () => {
    const { composer, client, onReady } = setup();
    const input = config();
    const original = file("waiting");
    composer.addFiles([original]);
    const [id] = composer.previewItemIds();
    const alternate = { ...scope, channelId: "other" };
    expect(composer.holdForConfiguration(alternate, "previous", input)).toBe(false);
    expect(composer.holdForConfiguration(scope, "previous", input)).toBe(true);
    const revision = composer.revisionForScope(scope);
    expect(composer.holdForConfiguration(scope, "duplicate", config("second"))).toBe(false);
    expect(composer.start("duplicate", context)).toBe(false);
    expect(composer.addFiles([file("replacement")])).toBe("unsupported");
    composer.remove(id);
    composer.retry(id);
    expect(composer.revisionForScope(scope)).toBe(revision);
    expect(composer.snapshot()).toMatchObject({ active: true, items: [{ id, status: "draft" }],
      sending: { id: input.clientRequestId, waitingForConfiguration: true } });
    expect(composer.releaseConfiguration(alternate, input.clientRequestId)).toBe("failed");
    expect(composer.releaseConfiguration(scope, "wrong-id")).toBe("failed");
    expect(composer.park(scope)).toBe(true);
    composer.disconnect();
    composer.connect({ ...scope, sessionId: "next" }, () => true);
    composer.addFiles([file("next session")]);
    const next = composer.snapshot();
    for (const status of ["checking", "unknown"] as const) {
      client.changed({ status });
      expect(composer.releaseConfiguration(scope, input.clientRequestId)).toBe("checking");
    }
    client.changed({ status: "supported", uploadScope: "lease" });
    expect(client.jobs.size).toBe(0);
    expect(onReady).not.toHaveBeenCalled();
    const advanced = { ...scope, leafId: "advanced" };
    expect(composer.releaseConfiguration(advanced, input.clientRequestId)).toBe("started");
    expect(composer.releaseConfiguration(scope, input.clientRequestId)).toBe("failed");
    expect(composer.snapshot()).toEqual(next);
    const upload = client.job("waiting");
    expect(upload.file).toBe(original);
    composer.connect(advanced, () => true);
    expect(client.job("waiting")).toBe(upload);
    expect(composer.snapshot().sending?.waitingForConfiguration).toBeUndefined();
    await client.fail("waiting");
    expect(input.onUnsubmitted).not.toHaveBeenCalled();
    composer.retry(id);
    await client.finish("waiting");
    expect(onReady).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ clientRequestId: input.clientRequestId,
      text: "previous", attachments: [descriptor("waiting")] }));
    expect(input.settleText).toHaveBeenCalledTimes(1);
    expect(input.restoreText).not.toHaveBeenCalled();
    expect(composer.isolate(scope, input.clientRequestId)).toBe(false);
  });

  test.each(["handled", "not-handled", "throw"] as const)("descriptor-only release can synchronously settle (%s)", outcome => {
    const { composer, client, onReady } = setup(() => {
      if (outcome === "throw") throw new Error("prepare failed");
      return outcome;
    });
    const input = config();
    composer.restoreAttachments([descriptor("withdrawn")]);
    expect(composer.holdForConfiguration(scope, "parked", input)).toBe(true);
    expect(composer.park(scope)).toBe(true);
    composer.connect({ ...scope, sessionId: "unrelated" }, () => true);
    input.onUnsubmitted.mockImplementation(() => {
      expect(composer.snapshotFor(scope)?.active).toBe(false);
      expect(composer.canRestoreIsolated(scope, input.clientRequestId)).toBe(true);
    });
    expect(onReady).not.toHaveBeenCalled();
    expect(composer.releaseConfiguration(scope, input.clientRequestId)).toBe("started");
    expect(composer.releaseConfiguration(scope, input.clientRequestId)).toBe("failed");
    expect(client.jobs.size).toBe(0);
    expect(onReady).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ attachments: [descriptor("withdrawn")], uploadScope: "lease" }));
    expect(composer.snapshotFor(scope)).toMatchObject({ active: false, items: [] });
    if (outcome === "handled") {
      expect(input.settleText).toHaveBeenCalledTimes(1);
      expect(input.onUnsubmitted).not.toHaveBeenCalled();
      expect(composer.restoreIsolated(scope, input.clientRequestId)).toBe(false);
    } else {
      expect(input.onUnsubmitted).toHaveBeenCalledTimes(1);
      expect(input.settleText).not.toHaveBeenCalled();
      expect(composer.restoreIsolated(scope, input.clientRequestId)).toBe(true);
      expect(composer.snapshotFor(scope)?.items[0].attachment).toEqual(descriptor("withdrawn"));
    }
    expect(input.restoreText).not.toHaveBeenCalled();
  });

  test.each(["handled", "not-handled"] as const)("a disconnect inside synchronous handoff follows the submission outcome (%s)", async outcome => {
    const { composer, client } = setup(() => {
      expect(client.release).toHaveBeenCalledTimes(1);
      composer.disconnect();
      return outcome;
    });
    const input = config();
    composer.addFiles([file("uploaded")]);
    composer.holdForConfiguration(scope, "previous", input);
    expect(composer.releaseConfiguration(scope, input.clientRequestId)).toBe("started");
    await client.finish("uploaded");
    expect(composer.snapshot()).toMatchObject({ active: false, items: [] });
    if (outcome === "handled") {
      expect(input.settleText).toHaveBeenCalledTimes(1);
      expect(input.onUnsubmitted).not.toHaveBeenCalled();
      expect(composer.canRestoreIsolated(scope, input.clientRequestId)).toBe(false);
    } else {
      expect(input.onUnsubmitted).toHaveBeenCalledTimes(1);
      expect(input.settleText).not.toHaveBeenCalled();
      expect(composer.canRestoreIsolated(scope, input.clientRequestId)).toBe(true);
    }
  });

  test("the same Owner can recover a descriptor on a new channel only with a currently verified matching lease", () => {
    const { composer, client, onReady } = setup();
    const input = config();
    composer.restoreAttachments([descriptor("remote")]);
    composer.holdForConfiguration(scope, "previous", input);
    composer.isolate(scope, input.clientRequestId);
    composer.disconnect();
    const replacement = { ...scope, channelId: "replacement" };
    expect(composer.canRestoreIsolated(replacement, input.clientRequestId)).toBe(false);
    client.checking = true;
    composer.connect(replacement, () => true);
    expect(composer.restoreIsolated(replacement, input.clientRequestId)).toBe(false);
    client.changed({ status: "supported", uploadScope: "different" });
    expect(composer.restoreIsolated(replacement, input.clientRequestId)).toBe(false);
    client.changed({ status: "supported", uploadScope: "lease" });
    expect(composer.restoreIsolated(replacement, input.clientRequestId)).toBe(true);
    expect(composer.snapshot()).toMatchObject({ active: false, items: [{ attachment: descriptor("remote"), status: "draft" }] });
    expect(onReady).not.toHaveBeenCalled();
    expect(client.jobs.size).toBe(0);
  });

  test("explicit isolation aborts released uploads and restores originals only into an empty scoped draft", async () => {
    const { composer, client, onReady, clients } = setup();
    const input = config();
    const originals = [file("completed"), file("incomplete")];
    composer.addFiles(originals);
    const ids = composer.previewItemIds();
    expect(composer.holdForConfiguration(scope, "previous", input)).toBe(true);
    expect(composer.releaseConfiguration(scope, input.clientRequestId)).toBe("started");
    await client.finish("completed");
    const stale = client.job("incomplete");
    const revision = composer.revisionForScope(scope);
    expect(composer.isolate({ ...scope, channelId: "wrong" }, input.clientRequestId)).toBe(false);
    expect(composer.isolate(scope, input.clientRequestId)).toBe(true);
    expect(composer.isolate(scope, input.clientRequestId)).toBe(false);
    expect(stale.signal?.aborted).toBe(true);
    expect(composer.revisionForScope(scope)).toBe(revision);
    expect(composer.snapshot().items).toEqual([]);
    expect(composer.previewItemIds()).toEqual(ids);
    expect(composer.hasOtherFiles(scope, [])).toBe(false);
    expect(client.cancelAttachment).not.toHaveBeenCalled();
    expect(input.onUnsubmitted).not.toHaveBeenCalled();
    composer.addFiles([file("M2")]);
    expect(composer.canRestoreIsolated(scope, input.clientRequestId)).toBe(false);
    expect(composer.restoreIsolated(scope, input.clientRequestId)).toBe(false);
    composer.remove(composer.snapshot().items[0].id);
    composer.disconnect();
    composer.selectLocal(scope);
    expect(composer.canRestoreIsolated({ ...scope, selfSenderRef: "other" }, input.clientRequestId)).toBe(false);
    expect(composer.restoreIsolated(scope, input.clientRequestId)).toBe(true);
    expect(composer.restoreIsolated(scope, input.clientRequestId)).toBe(false);
    expect(composer.snapshot()).toMatchObject({ active: false, items: ids.map(id => ({ id, status: "draft" })) });
    await client.finish("incomplete");
    expect(onReady).not.toHaveBeenCalled();
    composer.connect({ ...scope, runtimeInstanceId: "new", channelId: "new" }, () => true);
    expect(composer.start("explicit new send", context)).toBe(true);
    expect([...clients[1].jobs.values()].map(job => job.file)).toEqual(originals);
    expect(clients[1].job("completed").file).toBe(originals[0]);
    expect(clients[1].job("incomplete").file).toBe(originals[1]);
  });

  test("only an already verified configuration send resumes its original upload after a short disconnect", async () => {
    const { composer, client, onReady } = setup();
    const input = config();
    composer.addFiles([file("approved")]);
    expect(composer.holdForConfiguration(scope, "approved text", input)).toBe(true);
    expect(composer.releaseConfiguration(scope, input.clientRequestId)).toBe("started");
    const upload = client.job("approved");
    composer.disconnect();
    expect(composer.isInterrupted(scope)).toBe(true);
    expect(upload.signal?.aborted).toBe(false);
    expect(composer.releaseConfiguration(scope, input.clientRequestId)).toBe("failed");
    expect(composer.rebind(scope, () => true, undefined, "foreground")).toBe(true);
    expect(client.job("approved")).toBe(upload);
    await client.finish("approved");
    expect(onReady).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ clientRequestId: input.clientRequestId }));
    expect(input.onUnsubmitted).not.toHaveBeenCalled();
  });

  test.each(["waiting-disconnect", "background-close", "replace-channel", "new-lease", "unsupported", "invalid_scope"] as const)(
    "%s isolates instead of resuming the configuration send", async mode => {
      const { composer, client, onReady } = setup();
      const input = config();
      composer.addFiles([file("old")]);
      const [id] = composer.previewItemIds();
      expect(composer.holdForConfiguration(scope, "previous", input)).toBe(true);
      const waiting = mode === "unsupported" || mode === "new-lease" || mode === "waiting-disconnect";
      if (!waiting) expect(composer.releaseConfiguration(scope, input.clientRequestId)).toBe("started");
      input.onUnsubmitted.mockImplementation(() => {
        expect(composer.canRestoreIsolated(scope, input.clientRequestId)).toBe(true);
        expect(composer.previewItemIds()).toContain(id);
      });
      if (mode === "waiting-disconnect") {
        composer.disconnect();
        expect(composer.rebind(scope, () => true, undefined, "foreground")).toBe(false);
      }
      if (mode === "background-close") { composer.park(scope); composer.disconnectBackground(scope); }
      if (mode === "replace-channel") composer.connect({ ...scope, channelId: "new" }, () => true);
      if (mode === "new-lease") client.changed({ status: "supported", uploadScope: "new" });
      if (mode === "unsupported") client.changed({ status: "unsupported" });
      if (mode === "invalid_scope") await client.fail("old", "invalid_scope");
      expect(composer.releaseConfiguration(scope, input.clientRequestId)).toBe("failed");
      if (!waiting) {
        expect(client.job("old").signal?.aborted).toBe(true);
        await client.finish("old");
      } else expect(client.jobs.size).toBe(0);
      expect(input.onUnsubmitted).toHaveBeenCalledTimes(1);
      composer.connect({ ...scope, channelId: "reconnect" }, () => true);
      expect(onReady).not.toHaveBeenCalled();
      expect(input.settleText).not.toHaveBeenCalled();
      expect(input.restoreText).not.toHaveBeenCalled();
      expect(composer.snapshot()).toMatchObject({ active: false, items: [] });
    });

  test.each(["owner", "revoke"] as const)("%s change clears retained originals and pending callbacks only for that identity", async mode => {
    const { composer, client, onReady } = setup();
    const input = config();
    const next = config("second");
    composer.addFiles([file("isolated")]);
    expect(composer.holdForConfiguration(scope, "first", input)).toBe(true);
    expect(composer.isolate(scope, input.clientRequestId)).toBe(true);
    composer.addFiles([file("pending")]);
    expect(composer.holdForConfiguration(scope, "second", next)).toBe(true);
    expect(composer.releaseConfiguration(scope, next.clientRequestId)).toBe("started");
    composer.park(scope);
    composer.selectLocal({ ...scope, deviceId: "another computer" });
    composer.addFiles([file("keep")]);
    const [keep] = composer.snapshot().items;
    if (mode === "owner") composer.connect({ ...scope, selfSenderRef: "new-owner" }, () => true);
    else {
      vi.stubGlobal("window", { localStorage: { getItem: () => null, setItem: vi.fn() } });
      await clearStoredDeviceDrafts(scope.deviceId);
    }
    expect(composer.previewItemIds()).toEqual([keep.id]);
    expect(composer.canRestoreIsolated(scope, input.clientRequestId)).toBe(false);
    expect(composer.restoreIsolated(scope, next.clientRequestId)).toBe(false);
    expect(client.job("pending").signal?.aborted).toBe(true);
    await client.finish("pending");
    expect(onReady).not.toHaveBeenCalled();
    expect(input.onUnsubmitted).not.toHaveBeenCalled();
    expect(next.onUnsubmitted).not.toHaveBeenCalled();
  });
});

describe("session attachment message intent", () => {
  test("cold import permits partial removal and retry but rollback only owns the original items", async () => {
    const { composer, client, onReady } = setup();
    const files = [file("one"), file("two")];
    const receipt = composer.importEmptyDraft(files, attachmentTargetKey(scope), "lease")!;
    expect(receipt.itemIds).toHaveLength(2);
    expect(composer.ownsImport(receipt)).toBe(true);
    expect(composer.start("whole", context)).toBe(true);
    composer.remove(receipt.itemIds[0]);
    expect(composer.ownsImport(receipt)).toBe(true);
    await client.finish("one");
    await client.fail("two");
    composer.retry(receipt.itemIds[1]);
    expect(onReady).not.toHaveBeenCalled();
    expect(composer.snapshot().items).toHaveLength(1);
    expect(composer.snapshot().items[0].status).toBe("preparing");
    const stale = client.job("two");
    expect(composer.rollbackImport(receipt)).toBe(true);
    expect(stale.signal?.aborted).toBe(true);
    expect(composer.snapshot().items).toEqual([]);
    stale.resolve(descriptor("two")); await Promise.resolve();
    expect(onReady).not.toHaveBeenCalled();
    composer.addFiles([file("someone-else")]);
    expect(composer.rollbackImport(receipt)).toBe(false);
    expect(composer.snapshot().items[0].fileName).toBe("someone-else");
  });

  test("cold import refuses occupied targets, invalid batches and stale leases", () => {
    const { composer } = setup();
    expect(composer.importEmptyDraft([file("one")], attachmentTargetKey(scope), "wrong")).toBeNull();
    expect(composer.importEmptyDraft([file("one"), file("bad\nname")], attachmentTargetKey(scope), "lease")).toBeNull();
    expect(composer.snapshot().items).toEqual([]);
    composer.addFiles([file("existing")]);
    expect(composer.importEmptyDraft([file("one")], attachmentTargetKey(scope), "lease")).toBeNull();
    expect(composer.snapshot().items[0].fileName).toBe("existing");
  });

  test("cold rollback stays bound to its target after a switch and lease replacement", () => {
    const { composer, client } = setup();
    const receipt = composer.importEmptyDraft([file("one")], attachmentTargetKey(scope), "lease")!;
    composer.start("whole", context);
    client.changed({ status: "supported", uploadScope: "other" });
    expect(composer.ownsImport(receipt)).toBe(false);
    composer.connect({ ...scope, sessionId: "other" }, () => true);
    composer.addFiles([file("unrelated")]);
    expect(composer.rollbackImport(receipt)).toBe(true);
    expect(composer.snapshot().items[0].fileName).toBe("unrelated");
    composer.connect(scope, () => true);
    expect(composer.snapshot().items).toEqual([]);
  });

  test("explicit idle handoff moves File identity, order and preview IDs with fresh upload jobs", () => {
    const { composer, clients, client, onReady } = setup();
    const files = [file("one"), file("two")];
    composer.addFiles(files);
    const ids = composer.previewItemIds();
    const captured = composer.captureIdleDraft();
    if (!captured || captured === "missing-files") throw new Error("Expected local File draft");
    composer.connect({ ...scope, sessionId: "new" }, () => true);
    expect(composer.handoffIdleDraft(captured)).toBe(true);
    expect(composer.previewItemIds()).toEqual(ids);
    expect(composer.snapshot().items.map((item) => item.fileName)).toEqual(["one", "two"]);
    expect(clients[1].jobs.size).toBe(0);
    expect(onReady).not.toHaveBeenCalled();
    expect(composer.handoffIdleDraft(captured)).toBe(false);
    composer.start("manual", context);
    expect([...clients[1].jobs.values()].map((job) => job.file)).toEqual(files);
    expect(clients[1].job("one").file).toBe(files[0]);
    expect(client.jobs.size).toBe(0);
    composer.connect(scope, () => true);
    expect(composer.snapshot().items).toEqual([]);
  });

  test("an upload in a previously empty target advances its scoped baseline even after it becomes empty again", async () => {
    const { composer, clients } = setup();
    const targetScope = { ...scope, sessionId: "target" };
    composer.addFiles([file("source")]);
    const captured = composer.captureIdleDraft();
    if (!captured || captured === "missing-files") throw new Error("Expected source draft");
    const revision = composer.revisionForScope(targetScope);
    expect(revision).toBe(0);
    composer.connect(targetScope, () => true);
    composer.addFiles([file("target")]);
    expect(composer.start("upload", context)).toBe(true);
    await clients[1].finish("target");
    expect(composer.snapshot().items).toHaveLength(0);
    composer.connect(scope, () => true);
    const targetRevision = composer.revisionForScope(targetScope);
    expect(targetRevision).toBeGreaterThan(revision);
    composer.connect(targetScope, () => true);
    expect(composer.handoffIdleDraft(captured, { scope: targetScope, revision })).toBe(false);
    composer.connect(scope, () => true);
    expect(composer.snapshot().items[0].fileName).toBe("source");
  });

  test("descriptor-only and mixed drafts fail preflight without dropping either original", () => {
    const { composer } = setup();
    composer.addFiles([file("local")]);
    composer.restoreAttachments([descriptor("remote")]);
    const before = composer.snapshot();
    expect(composer.captureIdleDraft()).toBe("missing-files");
    expect(composer.snapshot()).toEqual(before);
  });

  test("an active batch is classified before cancellation and cannot supply idle handoff evidence", () => {
    const { composer } = setup();
    composer.addFiles([file("one")]);
    const stale = composer.captureIdleDraft();
    composer.start("sending", context);
    expect(composer.captureIdleDraft()).toBeNull();
    composer.cancelIntent();
    composer.connect({ ...scope, sessionId: "new" }, () => true);
    if (!stale || stale === "missing-files") throw new Error("Expected capture");
    expect(composer.handoffIdleDraft(stale)).toBe(false);
    composer.connect(scope, () => true);
    expect(composer.snapshot().items[0].fileName).toBe("one");
  });

  test.each(["edited-source", "occupied-target", "runtime", "endpoint", "device", "owner"])("idle handoff rejects %s and leaves the source intact", (conflict) => {
    const { composer } = setup();
    composer.addFiles([file("one")]);
    const captured = composer.captureIdleDraft();
    if (!captured || captured === "missing-files") throw new Error("Expected capture");
    if (conflict === "edited-source") composer.addFiles([file("later")]);
    composer.connect({ ...scope, sessionId: "new", ...(conflict === "runtime" ? { runtimeInstanceId: "other" } : {}),
      ...(conflict === "endpoint" ? { endpointId: "other" } : {}), ...(conflict === "device" ? { deviceId: "other" } : {}),
      ...(conflict === "owner" ? { selfSenderRef: "other" } : {}) }, () => true);
    if (conflict === "occupied-target") composer.addFiles([file("target")]);
    expect(composer.handoffIdleDraft(captured)).toBe(false);
    composer.connect(scope, () => true);
    expect(composer.snapshot().items[0].fileName).toBe("one");
  });

  test("selection stays local; ready sends once with only the final retained files", async () => {
    const { composer, client, onReady } = setup();
    composer.addFiles([file("one"), file("two")]);
    expect(client.jobs.size).toBe(0);
    expect(composer.start("Task", context)).toBe(true);
    expect(composer.start("Second", context)).toBe(false);
    const first = composer.snapshot().items[0];
    const firstJob = client.job("one");
    composer.remove(first.id);
    expect(firstJob.signal?.aborted).toBe(true);
    expect(client.job("two").signal?.aborted).toBe(false);
    firstJob.resolve(descriptor("one"));
    await client.finish("two");
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady.mock.calls[0][0]).toMatchObject({ text: "Task", attachments: [descriptor("two")], uploadScope: "lease" });
    expect(composer.snapshot().items).toEqual([]);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  test.each(["text", ""])('removing all files sends only nonempty text (%j)', (text) => {
    const { composer, onReady } = setup();
    composer.addFiles([file("one")]);
    composer.start(text, context);
    composer.remove(composer.snapshot().items[0].id);
    expect(onReady).toHaveBeenCalledTimes(text ? 1 : 0);
    if (text) expect(onReady.mock.calls[0][0]).toMatchObject({ text, attachments: [] });
    expect(composer.snapshot().active).toBe(false);
  });

  test("failed retained file blocks commit; retry never resends successful siblings", async () => {
    const { composer, client, onReady } = setup();
    composer.addFiles([file("one"), file("two")]);
    composer.start("", context);
    await client.finish("one");
    await client.fail("two");
    expect(composer.snapshot().issue).toBe("failed");
    expect(onReady).not.toHaveBeenCalled();
    const completed = client.job("one");
    const second = composer.snapshot().items[1];
    composer.retry(second.id);
    expect(client.job("one")).toBe(completed);
    await client.finish("two");
    expect(onReady.mock.calls[0][0].attachments).toHaveLength(2);
  });

  test("switching while composing the next message isolates the stopped batch until explicit retry", async () => {
    const { composer, client, onReady } = setup();
    composer.addFiles([file("one"), file("two")]);
    composer.start("previous", { ...context, restoreText: () => false });
    await client.finish("one");
    composer.cancelIntent();
    composer.connect({ ...scope, sessionId: "other" }, () => true);
    expect(composer.snapshot().items).toEqual([]);
    composer.connect(scope, () => true);
    const { sending, items } = composer.snapshot();
    expect(sending?.text).toBe("previous");
    expect(items.map(item => item.status)).toEqual(["failed", "failed"]);
    expect(onReady).not.toHaveBeenCalled();
    composer.retry(items[0].id);
    composer.retry(items[1].id);
    await client.finish("two");
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady.mock.calls[0][0].text).toBe("previous");
  });

  test("whole-intent cancellation keeps the original draft without auto-sending text", async () => {
    const { composer, client, onReady } = setup();
    composer.addFiles([file("one")]);
    composer.start("keep", context);
    const old = client.job("one");
    composer.cancelIntent();
    old.resolve(descriptor("one"));
    await Promise.resolve();
    expect(onReady).not.toHaveBeenCalled();
    expect(composer.snapshot().items[0]).toMatchObject({ fileName: "one", status: "draft" });
    expect(composer.snapshot().active).toBe(false);
    composer.start("retry", context);
    expect(client.job("one")).not.toBe(old);
    await client.finish("one");
    expect(onReady.mock.calls[0][0].text).toBe("retry");
  });

  test.each(["sessionId", "endpointId"] as const)("switching %s without attachments stays silent on return", (property) => {
    const { composer, client, onReady } = setup();
    composer.connect({ ...scope, [property]: "other" }, () => true);
    expect(composer.snapshot().issue).toBeUndefined();
    composer.connect(scope, () => true);
    expect(composer.snapshot().issue).toBeUndefined();
    expect(composer.snapshot().items).toEqual([]);
    expect(client.jobs.size).toBe(0);
    expect(onReady).not.toHaveBeenCalled();
  });

  test.each([false, true])("an idle lease change stays silent and allows a fresh upload (hasFile=%s)", async (hasFile) => {
    const { composer, client, onReady } = setup();
    if (hasFile) composer.addFiles([file("one")]);
    client.changed({ status: "supported", uploadScope: "new-lease" });
    expect(composer.snapshot().issue).toBeUndefined();
    expect(composer.snapshot().active).toBe(false);
    if (!hasFile) composer.addFiles([file("one")]);
    expect(composer.start("fresh", context)).toBe(true);
    await client.finish("one");
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  test("a new session accepts its own attachments without transferring the old draft", async () => {
    const { composer, client, clients, onReady } = setup();
    composer.addFiles([file("old")]);
    composer.connect({ ...scope, sessionId: "other" }, () => true);
    expect(composer.snapshot().items).toEqual([]);
    expect(composer.snapshot().issue).toBeUndefined();
    composer.addFiles([file("new")]);
    expect(composer.start("new session", context)).toBe(true);
    await clients[1].finish("new");
    expect(onReady.mock.calls[0][0]).toMatchObject({
      target: attachmentTargetKey({ ...scope, sessionId: "other" }), attachments: [descriptor("new")],
    });
    composer.connect(scope, () => true);
    expect(composer.snapshot().issue).toBeUndefined();
    expect(composer.snapshot().items[0]).toMatchObject({ fileName: "old", status: "draft" });
    expect(client.jobs.size).toBe(0);
  });

  test("target change cannot transfer files, returning restores the original local draft", async () => {
    const { composer, client, clients, onReady } = setup();
    composer.addFiles([file("one")]);
    composer.start("old", context);
    composer.connect({ ...scope, endpointId: "other" }, () => true);
    expect(composer.snapshot().items).toEqual([]);
    await client.finish("one");
    expect(onReady).not.toHaveBeenCalled();
    expect(clients[1].jobs.size).toBe(0);
    composer.connect({ ...scope, channelId: "new-channel" }, () => true);
    expect(composer.snapshot().items[0].status).toBe("draft");
    expect(composer.snapshot().active).toBe(false);
    expect(composer.snapshot().issue).toBeUndefined();
    expect(client.job("one").signal?.aborted).toBe(true);
  });

  test("ordinary connect cannot resume a paused upload; verified rebind only accepts the original target and channel", async () => {
    const { composer, client, onReady } = setup();
    composer.addFiles([file("one")]);
    composer.start("resume", context);
    const upload = client.job("one");
    composer.disconnect();
    expect(composer.boundScope()).toEqual(scope);
    expect(composer.snapshot().issue).toBe("disconnected");
    expect(upload.signal?.aborted).toBe(false);
    const later = { ...scope, leafId: "later" };
    composer.connect(later, () => true);
    expect(client.connect).toHaveBeenCalledTimes(1);
    for (const field of ["selfSenderRef", "deviceId", "endpointId", "runtimeInstanceId", "sessionId", "channelId"] as const) {
      expect(composer.rebind({ ...later, [field]: "replacement" }, () => true, undefined, "foreground")).toBe(false);
    }
    expect(onReady).not.toHaveBeenCalled();
    expect(composer.rebind(later, () => true, undefined, "foreground")).toBe(true);
    expect(composer.rebind(later, () => true, undefined, "foreground")).toBe(false);
    expect(client.connect).toHaveBeenCalledTimes(2);
    expect(client.job("one")).toBe(upload);
    await client.finish("one");
    expect(onReady).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "resume", attachments: [descriptor("one")] }));
  });

  test("ordinary connect with a replacement logical channel cannot carry the paused upload into it", async () => {
    const { composer, client, clients, onReady } = setup();
    composer.addFiles([file("one")]);
    composer.start("resume", context);
    composer.disconnect();
    composer.connect({ ...scope, channelId: "replacement" }, () => true);
    expect(client.job("one").signal?.aborted).toBe(true);
    await client.finish("one");
    expect(clients[1].jobs.size).toBe(0);
    expect(onReady).not.toHaveBeenCalled();
    expect(composer.snapshot()).toMatchObject({ items: [{ fileName: "one", status: "draft" }], active: false });
  });

  test("30 seconds without progress are counted from the first disconnect, including across rebinds", async () => {
    vi.useFakeTimers();
    const { composer, client, onReady } = setup();
    composer.addFiles([file("one")]);
    composer.start("pause", context);
    const upload = client.job("one");
    composer.disconnect();
    vi.advanceTimersByTime(20_000);
    expect(composer.rebind(scope, () => true, undefined, "foreground")).toBe(true);
    upload.progress({ status: "uploading", receivedBytes: 0 });
    composer.disconnect();
    vi.advanceTimersByTime(ATTACHMENT_RECONNECT_MS - 20_001);
    expect(composer.isInterrupted(scope)).toBe(true);
    expect(upload.signal?.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(composer.rebind(scope, () => true, undefined, "foreground")).toBe(false);
    expect(upload.signal?.aborted).toBe(true);
    expect(composer.boundScope()).toBeUndefined();
    expect(composer.snapshot()).toMatchObject({ items: [{ fileName: "one", status: "failed", errorCode: "timeout" }],
      sending: { text: "pause" } });
    await client.finish("one");
    expect(onReady).not.toHaveBeenCalled();
  });

  test("finishing a file after rebind is progress even if its confirmed byte count did not advance", async () => {
    vi.useFakeTimers();
    const { composer, client, onReady } = setup();
    composer.addFiles([file("first"), file("next")]);
    composer.start("resume", context);
    client.job("first").progress({ status: "uploading", receivedBytes: 8 });
    composer.disconnect();
    vi.advanceTimersByTime(ATTACHMENT_RECONNECT_MS - 1);
    expect(composer.rebind(scope, () => true, undefined, "foreground")).toBe(true);
    await client.finish("first");
    composer.disconnect();
    vi.advanceTimersByTime(1);
    expect(composer.rebind(scope, () => true, undefined, "foreground")).toBe(true);
    await client.finish("next");
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  test("a synchronized parked upload can be retaken before its first new confirmed byte", async () => {
    const { composer, client, onReady } = setup();
    composer.addFiles([file("one")]);
    composer.start("resume", context);
    composer.disconnect();
    expect(composer.park(scope)).toBe(true);
    const later = { ...scope, leafId: "later" };
    expect(composer.rebind(later, () => true, undefined, "background")).toBe(true);
    composer.connect(later, () => true);
    composer.receive({ protocol_version: 3, type: "attachment_error", session_id: scope.sessionId, target_channel_id: scope.channelId,
      in_reply_to: "upload", upload_scope: "lease", code: "not_found", retryable: false });
    expect(client.receive).toHaveBeenCalledTimes(1);
    await client.finish("one");
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  test.each([false, true])("checking capability waits after removing files (all=%s), then resumes the same lease", async (all) => {
    const { composer, client, onReady } = setup();
    composer.addFiles([file("one"), file("two")]);
    composer.start("resume", context);
    await client.finish("one");
    composer.disconnect();
    client.checking = true;
    expect(composer.rebind(scope, () => true, undefined, "foreground")).toBe(true);
    composer.remove(composer.snapshot().items[1].id);
    if (all) composer.remove(composer.snapshot().items[0].id);
    expect(onReady).not.toHaveBeenCalled();
    expect(composer.snapshot().active).toBe(true);
    client.changed({ status: "unknown" });
    expect(onReady).not.toHaveBeenCalled();
    client.changed({ status: "supported", uploadScope: "lease" });
    expect(onReady).toHaveBeenCalledTimes(1);
    // 能力恢复回调同步交接：租约随交接消息给出，调用方无需等待渲染后的快照。
    expect(onReady.mock.calls[0][0]).toMatchObject({ text: "resume", attachments: all ? [] : [descriptor("one")], uploadScope: "lease" });
  });

  test.each([false, true])("a different lease after checking cancels intent without sending (all=%s)", async (all) => {
    const { composer, client, onReady } = setup();
    composer.addFiles([file("one"), file("two")]);
    composer.start("keep text", context);
    await client.finish("one");
    composer.disconnect();
    client.checking = true;
    expect(composer.rebind(scope, () => true, undefined, "foreground")).toBe(true);
    composer.remove(composer.snapshot().items[1].id);
    if (all) composer.remove(composer.snapshot().items[0].id);
    client.changed({ status: "supported", uploadScope: "different" });
    expect(onReady).not.toHaveBeenCalled();
    expect(composer.snapshot()).toMatchObject({ active: false, issue: "send_failed" });
    expect(composer.snapshot().items).toHaveLength(all ? 0 : 1);
    if (!all) expect(composer.snapshot().items[0]).toMatchObject({ status: "draft", fileName: "one" });
  });

  test("preview IDs cover inactive targets and follow cancellation, removal, completion and disposal", async () => {
    const { composer, client } = setup();
    composer.addFiles([file("one")]);
    const originalId = composer.snapshot().items[0].id;
    composer.start("keep", context);
    composer.cancelIntent();
    expect(composer.previewItemIds()).toEqual([originalId]);
    composer.connect({ ...scope, endpointId: "other" }, () => true);
    composer.addFiles([file("other")]);
    const otherId = composer.snapshot().items[0].id;
    expect(composer.previewItemIds()).toEqual([originalId, otherId]);
    composer.remove(otherId);
    expect(composer.previewItemIds()).toEqual([originalId]);
    composer.connect(scope, () => true);
    composer.start("complete", context);
    await client.finish("one");
    expect(composer.previewItemIds()).toEqual([]);
    composer.addFiles([file("last")]);
    composer.dispose();
    expect(composer.previewItemIds()).toEqual([]);
  });

  test("a changed upload lease invalidates the batch but preserves the File draft", async () => {
    const { composer, client, onReady } = setup();
    composer.addFiles([file("one")]);
    composer.start("old", context);
    composer.disconnect();
    client.changed({ status: "checking" });
    client.lease = "new-branch";
    expect(composer.rebind(scope, () => true, undefined, "foreground")).toBe(true);
    await client.finish("one");
    expect(onReady).not.toHaveBeenCalled();
    expect(composer.snapshot()).toMatchObject({ active: false, issue: "send_failed" });
    expect(composer.snapshot().items[0].status).toBe("draft");
  });

  test("sync commit gate rejects removal and duplicate submission from ready callback", async () => {
    const { composer, client, onReady } = setup(() => {
      composer.remove(composer.snapshot().items[0].id);
      expect(composer.start("duplicate", context)).toBe(false);
      return "handled";
    });
    composer.addFiles([file("one")]);
    composer.start("", context);
    await client.finish("one");
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(client.cancel).not.toHaveBeenCalled();
  });

  test.each([false, "throw"] as const)("failed handoff keeps complete originals for explicit retry (%s)", async (mode) => {
    let accept = false;
    const { composer, client, onReady } = setup(() => {
      if (!accept && mode === "throw") throw new Error("handoff failed");
      return accept ? "handled" : "not-handled";
    });
    composer.addFiles([file("one")]);
    composer.start("", context);
    await client.finish("one");
    expect(composer.snapshot()).toMatchObject({ active: false, issue: "send_failed" });
    const jobs = client.jobs.size;
    accept = true;
    composer.start("retry", context);
    expect(client.jobs.size).toBe(jobs);
    expect(onReady).toHaveBeenCalledTimes(2);
  });

  test("queued cancellation restores only scoped descriptors, not fabricated Files", () => {
    const { composer, client, onReady } = setup();
    expect(composer.restoreAttachments([descriptor("queued")])).toBe(true);
    composer.start("restored", context);
    expect(client.jobs.size).toBe(0);
    expect(onReady.mock.calls[0][0].attachments).toEqual([descriptor("queued")]);
  });

  test("restored removal uses attachment ID and lease without inventing an upload job", () => {
    const { composer, client } = setup();
    composer.restoreAttachments([descriptor("queued")]);
    composer.remove(composer.snapshot().items[0].id);
    expect(client.cancelAttachment).toHaveBeenCalledWith("attachment-queued", "lease");
    expect(client.cancel).not.toHaveBeenCalled();
    expect(client.jobs.size).toBe(0);
    expect(composer.snapshot().items).toEqual([]);
  });

  test("cancel intent preserves restored and newly completed originals for resend", async () => {
    const { composer, client, onReady } = setup(() => "not-handled");
    composer.restoreAttachments([descriptor("queued")]);
    composer.addFiles([file("fresh"), file("waiting")]);
    composer.start("first", context);
    await client.finish("fresh");
    composer.cancelIntent();
    expect(client.cancelAttachment).not.toHaveBeenCalled();
    expect(composer.snapshot().items.slice(0, 2).map((item) => item.attachment)).toEqual([descriptor("queued"), descriptor("fresh")]);
    composer.remove(composer.snapshot().items[2].id);
    const jobs = client.jobs.size;
    composer.start("retry", context);
    expect(client.jobs.size).toBe(jobs);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady.mock.calls[0][0]).toMatchObject({ text: "retry", attachments: [descriptor("queued"), descriptor("fresh")] });
  });

  test.each(["target", "lease", "dispose"])("true abandonment cleans restored descriptors on %s without resurrection", (mode) => {
    const { composer, client, onReady } = setup();
    composer.restoreAttachments([descriptor("queued")]);
    if (mode === "dispose") composer.dispose();
    else if (mode === "lease") client.changed({ status: "supported", uploadScope: "new" });
    else {
      composer.connect({ ...scope, endpointId: "other" }, () => true);
      composer.connect(scope, () => true);
    }
    expect(client.cancelAttachment).toHaveBeenCalledWith("attachment-queued", "lease");
    expect(client.cancel).not.toHaveBeenCalled();
    if (mode !== "dispose") {
      expect(composer.snapshot().items[0]).toMatchObject({ status: "failed", errorCode: "invalid_scope" });
      expect(composer.snapshot().items[0].attachment).toBeUndefined();
      composer.start("retry", context);
      expect(onReady).not.toHaveBeenCalled();
    }
  });

  test("19 files plus one reaches 20 and 400 MiB atomically, then even an empty file is refused", () => {
    const { composer } = setup();
    const sized = (name: string, size: number) => Object.defineProperty(file(name), "size", { value: size });
    const unit = 1024 * 1024;
    expect(composer.addFiles([sized("over", 200 * unit + 1)])).toBe("too_large");
    expect(composer.addFiles(Array.from({ length: 19 }, (_, i) => sized(String(i), 20 * unit)))).toBeNull();
    expect(composer.addFiles([sized("overflow", 20 * unit + 1)])).toBe("total_too_large");
    expect(composer.addFiles([sized("last", 20 * unit)])).toBeNull();
    expect(composer.addFiles([sized("empty", 0)])).toBe("too_many");
    expect(composer.snapshot().items).toHaveLength(20);
  });

  test("selection limits are atomic and unsupported capability never uploads", () => {
    const { composer, client } = setup();
    expect(composer.addFiles(Array.from({ length: 21 }, (_, index) => file(String(index))))).toBe("too_many");
    expect(composer.snapshot().items).toEqual([]);
    const invalid = new File(["x"], "bad\nname");
    expect(composer.addFiles([file("valid"), invalid])).toBe("invalid_file");
    expect(composer.snapshot().items).toEqual([]);
    client.changed({ status: "unsupported" });
    expect(composer.addFiles([file("one")])).toBe("unsupported");
    expect(composer.start("text", context)).toBe(false);
    expect(client.jobs.size).toBe(0);
  });

  test("a stopped session can select local files without a Worker and keep them through resume", async () => {
    const { composer, onReady, clients } = setup();
    const local = { deviceId: scope.deviceId, endpointId: scope.endpointId, sessionId: "stopped" };
    const original = file("local-original");
    composer.selectLocal(local);
    expect(composer.canSubmitLocal()).toBe(true);
    expect(composer.addFiles([original])).toBeNull();
    const ids = composer.previewItemIds();
    expect(composer.snapshot()).toMatchObject({ target: null, capability: { status: "unknown" }, active: false });
    expect(composer.start("without Worker", context)).toBe(false);
    composer.selectLocal({ ...local, endpointId: "different" });
    expect(composer.snapshot().items).toEqual([]);
    composer.selectLocal(local);
    expect(composer.snapshot().items.map(({ id }) => id)).toEqual(ids);
    expect(clients).toHaveLength(1);
    const resumed = { ...scope, ...local, runtimeInstanceId: "resumed", channelId: "resumed channel" };
    composer.connect(resumed, () => true);
    expect(composer.snapshot()).toMatchObject({ target: attachmentTargetKey(resumed), active: false });
    expect(clients[1].jobs.size).toBe(0);
    expect(onReady).not.toHaveBeenCalled();
    expect(composer.start("after confirmed resume", context)).toBe(true);
    expect(clients[1].job(original.name).file).toBe(original);
    await clients[1].finish(original.name);
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  test("a retained descriptor without a File blocks stopped and replacement sends until explicitly removed", () => {
    const { composer, onReady, clients } = setup();
    expect(composer.restoreAttachments([descriptor("withdrawn")])).toBe(true);
    expect(composer.canSubmitLocal()).toBe(true);
    composer.selectLocal({ deviceId: scope.deviceId, endpointId: scope.endpointId, sessionId: scope.sessionId });
    expect(composer.snapshot().items).toMatchObject([{ fileName: "withdrawn", status: "failed", errorCode: "invalid_scope" }]);
    expect(composer.canSubmitLocal()).toBe(false);
    composer.addFiles([file("new original")]);
    composer.connect({ ...scope, runtimeInstanceId: "resumed" }, () => true);
    expect(composer.canSubmitLocal()).toBe(false);
    expect(composer.start("must not go partially", context)).toBe(false);
    expect(clients[1].jobs.size).toBe(0);
    expect(onReady).not.toHaveBeenCalled();
    composer.remove(composer.snapshot().items[0].id);
    expect(composer.canSubmitLocal()).toBe(true);
    expect(composer.start("edited by user", context)).toBe(true);
    expect(clients[1].jobs.size).toBe(1);
  });

  test("a runtime replacement separates a partially uploaded message from the next draft and waits for explicit retry", async () => {
    const { composer, client, clients, onReady } = setup();
    const files = [file("completed"), file("failed"), file("still-pending")];
    const restoreText = vi.fn(() => false);
    const settleText = vi.fn();
    const onUploaded = vi.fn();
    composer.addFiles(files);
    composer.start("previous message", { ...context, restoreText, settleText, onUploaded });
    await client.finish("completed");
    await client.fail("failed");
    const oldJobIds = [...client.jobs.keys()];
    composer.connect({ ...scope, runtimeInstanceId: "replacement", channelId: "replacement" }, () => true);
    expect(client.job("still-pending").signal?.aborted).toBe(true);
    await client.finish("still-pending");
    client.changed({ status: "supported", uploadScope: "late-lease" });
    expect(onUploaded).toHaveBeenCalledTimes(1);
    expect(restoreText).toHaveBeenCalledTimes(1);
    expect(settleText).not.toHaveBeenCalled();
    expect(onReady).not.toHaveBeenCalled();
    expect(composer.snapshot().sending?.text).toBe("previous message");
    expect(composer.start("next draft", context)).toBe(false);
    expect(clients[1].jobs.size).toBe(0);
    const [, failed, stillPending] = composer.snapshot().items;
    composer.retry(failed.id);
    expect(clients[1].job("completed").file).toBe(files[0]);
    expect(clients[1].job("failed").file).toBe(files[1]);
    expect([...clients[1].jobs.keys()].some((id) => oldJobIds.includes(id))).toBe(false);
    await clients[1].finish("completed");
    await clients[1].finish("failed");
    expect(onReady).not.toHaveBeenCalled();
    composer.retry(stillPending.id);
    await clients[1].finish("still-pending");
    expect(onReady).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "previous message", uploadScope: "lease" }));
    expect(settleText).toHaveBeenCalledTimes(1);
  });

  test("a stopped draft follows its verified Owner, not a different Owner or computer", () => {
    const { composer } = setup();
    const local = { deviceId: scope.deviceId, endpointId: scope.endpointId, sessionId: scope.sessionId };
    composer.selectLocal(local);
    composer.addFiles([file("owner A")]);
    composer.connect({ ...scope, selfSenderRef: "owner B" }, () => true);
    expect(composer.snapshot().items).toEqual([]);
    composer.selectLocal(local);
    expect(composer.snapshot().items).toEqual([]);
    composer.addFiles([file("owner B")]);
    composer.selectLocal({ ...local, deviceId: "other computer", selfSenderRef: scope.selfSenderRef });
    expect(composer.snapshot().items).toEqual([]);
    composer.connect({ ...scope, runtimeInstanceId: "new generation" }, () => true);
    expect(composer.snapshot().items.map(({ fileName }) => fileName)).toEqual(["owner A"]);
  });

  test("removing a pairing drops its local Files and pending callbacks without affecting other devices", async () => {
    const { composer, client, onReady } = setup();
    vi.stubGlobal("window", { localStorage: { getItem: () => null, setItem: vi.fn() }, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    composer.selectLocal({ ...scope, deviceId: "other device" });
    composer.addFiles([file("other device")]);
    composer.connect(scope, () => true);
    composer.addFiles([file("should disappear")]);
    const restoreText = vi.fn(() => true);
    composer.start("must not come back", { ...context, restoreText });
    await clearStoredDeviceDrafts(scope.deviceId);
    await client.finish("should disappear");
    expect(onReady).not.toHaveBeenCalled();
    expect(restoreText).not.toHaveBeenCalled();
    expect(composer.snapshot().items).toEqual([]);
    expect(composer.previewItemIds()).toHaveLength(1);
    composer.selectLocal(scope);
    expect(composer.snapshot().items).toEqual([]);
    await clearStoredDrafts();
    expect(composer.previewItemIds()).toEqual([]);
  });

  test("different targets can finish out of order while the selected draft stays independent", async () => {
    const { composer, client, clients, onReady } = setup();
    const second = { ...scope, sessionId: "second", channelId: "second" };
    const third = { ...scope, sessionId: "third", channelId: "third" };
    const firstFile = file("first");
    composer.addFiles([firstFile]);
    expect(composer.park(scope)).toBe(false);
    expect(composer.start("first text", { ...context, clientRequestId: "first-request" })).toBe(true);
    expect(composer.park(scope)).toBe(true);
    expect(composer.snapshot()).toMatchObject({ target: null, active: false });
    composer.disconnect();
    composer.selectLocal(second);
    composer.connect(second, () => true);
    composer.addFiles([file("second")]);
    expect(composer.start("second text", context)).toBe(true);
    expect(composer.park(second)).toBe(true);
    composer.selectLocal(third);
    composer.connect(third, () => true);
    composer.addFiles([file("third")]);
    const current = composer.snapshot();
    expect(client.disconnect).not.toHaveBeenCalled();
    expect(client.job("first").file).toBe(firstFile);
    await clients[1].finish("second");
    await client.finish("first");
    expect(onReady.mock.calls.map(([message]) => [message.target, message.text, message.attachments[0].file_name])).toEqual([
      [attachmentTargetKey(second), "second text", "second"], [attachmentTargetKey(scope), "first text", "first"],
    ]);
    expect(onReady.mock.calls[1][0].clientRequestId).toBe("first-request");
    expect(composer.snapshot()).toEqual(current);
    expect(composer.previewItemIds()).toEqual(current.items.map((item) => item.id));
  });

  test("only the exact target and channel can claim a parked batch or receive its frames", async () => {
    const { composer, client, clients, onReady } = setup();
    const frame = { protocol_version: 3, type: "protocol_error", in_reply_to: "request",
      target_channel_id: scope.channelId, code: "unsupported_type", message: "Unsupported" } as const;
    const wrong = ["deviceId", "endpointId", "runtimeInstanceId", "sessionId", "selfSenderRef", "channelId"] as const;
    composer.addFiles([file("one")]);
    composer.start("in flight", context);
    const job = client.job("one");
    for (const field of wrong) expect(composer.park({ ...scope, [field]: "other" })).toBe(false);
    expect(composer.park({ ...scope, leafId: "advanced" })).toBe(true);
    client.receive.mockReturnValue(true);
    for (const field of wrong) {
      const candidate = { ...scope, [field]: "other" };
      expect(composer.snapshotFor(candidate)).toBeNull();
      expect(composer.receiveBackground(candidate, frame)).toBe(false);
      composer.disconnectBackground(candidate);
    }
    expect(composer.receiveBackground({ ...scope, leafId: "advanced" }, frame)).toBe(true);
    expect(client.receive).toHaveBeenCalledExactlyOnceWith(frame);
    expect(client.dispose).not.toHaveBeenCalled();
    composer.connect({ ...scope, leafId: "advanced" }, () => true);
    composer.disconnectBackground(scope);
    expect(clients).toEqual([client]);
    expect(client.disconnect).not.toHaveBeenCalled();
    expect(client.dispose).not.toHaveBeenCalled();
    expect(client.job("one")).toBe(job);
    expect(job.signal?.aborted).toBe(false);
    expect(composer.receive(frame)).toBe(true);
    await client.finish("one");
    expect(onReady).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: attachmentTargetKey(scope), text: "in flight" }));
  });

  test("a failed batch can be parked; background failures notify without changing the selected draft", async () => {
    const { composer, client, onReady, onChange } = setup();
    composer.addFiles([file("done"), file("first failure"), file("second failure")]);
    composer.start("retry only failures", context);
    await client.finish("done");
    await client.fail("first failure");
    expect(composer.snapshot().issue).toBe("failed");
    expect(composer.park(scope)).toBe(true);
    composer.connect({ ...scope, sessionId: "unrelated" }, () => true);
    const current = composer.snapshot();
    onChange.mockClear();
    await client.fail("second failure");
    expect(onChange).toHaveBeenCalled();
    expect(composer.snapshot()).toEqual(current);
    const completed = client.job("done");
    composer.connect(scope, () => true);
    expect(composer.snapshot().items.map(item => item.status)).toEqual(["complete", "failed", "failed"]);
    for (const item of composer.snapshot().items.filter(item => item.status === "failed")) composer.retry(item.id);
    await client.finish("first failure");
    expect(onReady).not.toHaveBeenCalled();
    await client.finish("second failure");
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(client.job("done")).toBe(completed);
  });

  test("background recovery binds originals by exact item IDs without selecting their draft", async () => {
    const { composer, clients, onReady, onChange } = setup();
    const local = { deviceId: scope.deviceId, endpointId: scope.endpointId, sessionId: "stopped" };
    const resumed = { ...scope, ...local, runtimeInstanceId: "resumed", channelId: "resumed" };
    const originals = [file("one"), file("two")];
    composer.selectLocal(local);
    composer.addFiles(originals);
    const ids = composer.snapshot().items.map(item => item.id);
    composer.connect(scope, () => true);
    composer.addFiles([file("unrelated")]);
    const current = composer.snapshot();
    expect(composer.hasOtherFiles(local, ids)).toBe(false);
    expect(composer.hasOtherFiles(local, [ids[0]])).toBe(true);
    expect(composer.hasOtherFiles(scope, ids)).toBe(true);
    composer.connectBackground(resumed, () => true);
    expect(composer.hasOtherFiles(local, ids)).toBe(false);
    const resumedClient = clients[1];
    expect(composer.snapshot()).toEqual(current);
    expect(composer.snapshotFor(resumed)?.items.map(item => item.id)).toEqual(ids);
    onChange.mockClear();
    resumedClient.changed({ status: "checking" });
    expect(onChange).toHaveBeenCalled();
    expect(composer.startFor(resumed, "not ready", context, ids)).toBe(false);
    resumedClient.changed({ status: "supported", uploadScope: "lease" });
    expect(composer.startFor(resumed, "missing", context, [ids[0]])).toBe(false);
    expect(composer.startFor(resumed, "duplicate", context, [ids[0], ids[0]])).toBe(false);
    expect(composer.startFor(resumed, "wrong", context, [ids[0], current.items[0].id])).toBe(false);
    expect(composer.startFor({ ...resumed, channelId: "other" }, "wrong channel", context, ids)).toBe(false);
    expect(resumedClient.jobs.size).toBe(0);
    expect(composer.startFor(resumed, "original", context, ids)).toBe(true);
    expect(composer.startFor(resumed, "duplicate", context, ids)).toBe(false);
    expect(resumedClient.job("one").file).toBe(originals[0]);
    expect(resumedClient.job("two").file).toBe(originals[1]);
    await resumedClient.finish("one");
    await resumedClient.finish("two");
    expect(onReady).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: attachmentTargetKey(resumed), text: "original" }));
    expect(composer.snapshot()).toEqual(current);
  });

  test("the selected local draft can see its background connection without owning its disconnect", async () => {
    const { composer, clients, onReady } = setup();
    const resumed = { ...scope, sessionId: "stopped", channelId: "resumed" };
    composer.selectLocal(resumed);
    composer.addFiles([file("one")]);
    composer.connectBackground(resumed, () => true);
    composer.selectLocal(resumed);
    expect(composer.snapshot()).toEqual(composer.snapshotFor(resumed));
    expect(composer.startFor(resumed, "resumed", context, composer.previewItemIds())).toBe(true);
    composer.disconnect();
    composer.selectLocal(scope);
    expect(clients[1].disconnect).not.toHaveBeenCalled();
    await clients[1].finish("one");
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  test.each(["close", "channelId", "runtimeInstanceId"] as const)("a background %s does not carry an old commit to the replacement", async (change) => {
    const { composer, client, clients, onReady } = setup();
    const original = file("one");
    const restoreText = vi.fn(() => false);
    composer.addFiles([original]);
    composer.start("disconnected batch", { ...context, restoreText });
    composer.park(scope);
    if (change === "close") composer.disconnectBackground(scope);
    const replacement = change === "close" ? scope : { ...scope, [change]: "replacement" };
    composer.connect(replacement, () => true);
    expect(composer.snapshotFor(scope)).toEqual(change === "close" ? composer.snapshot() : null);
    expect(client.dispose).toHaveBeenCalledTimes(1);
    expect(client.job("one").signal?.aborted).toBe(true);
    expect(restoreText).toHaveBeenCalledTimes(1);
    expect(composer.snapshot()).toMatchObject({ sending: { text: "disconnected batch" }, items: [{ status: "failed" }] });
    await client.finish("one");
    expect(onReady).not.toHaveBeenCalled();
    expect(clients[1].jobs.size).toBe(0);
    composer.retry(composer.snapshot().items[0].id);
    expect(clients[1].job("one").file).toBe(original);
    await clients[1].finish("one");
    expect(onReady).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: attachmentTargetKey(replacement), text: "disconnected batch" }));
  });

  test("an imported launch parks on its original channel and only starts once with its receipt", async () => {
    const { composer, client, onReady } = setup();
    const files = [file("cold")];
    const revision = composer.revisionForScope(scope);
    client.changed({ status: "checking" });
    expect(prepareLaunchAttachments(composer, scope, files, undefined, revision)).toEqual({ state: "waiting" });
    client.changed({ status: "supported", uploadScope: "lease" });
    expect(prepareLaunchAttachments(composer, scope, files, undefined, revision + 1)).toEqual({ state: "invalid" });
    const imported = prepareLaunchAttachments(composer, scope, files, undefined, revision);
    if (imported.state !== "imported") throw new Error("missing launch receipt");
    const { receipt } = imported;
    expect(composer.startFor(scope, "no receipt", context, receipt.itemIds)).toBe(false);
    expect(composer.boundScope()).toEqual(scope);
    expect(composer.park(scope)).toBe(true);
    const other = { ...scope, sessionId: "other" };
    composer.connect(other, () => true);
    composer.addFiles([file("other draft")]);
    const next = composer.snapshot();
    expect(prepareLaunchAttachments(composer, scope, files, receipt)).toEqual(imported);
    expect(prepareLaunchAttachments(composer, other, files, receipt)).toEqual({ state: "invalid" });
    expect(composer.startImported(other, receipt, "wrong", context)).toBe(false);
    expect(composer.startImported(scope, receipt, "cold", context)).toBe(true);
    expect(composer.startImported(scope, receipt, "duplicate", context)).toBe(false);
    await client.finish("cold");
    expect(composer.snapshot()).toEqual(next);
    expect(composer.ownsImport(receipt, scope)).toBe(false);
    expect(onReady).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: attachmentTargetKey(scope), text: "cold" }));
  });

  test.each(["revoke", "dispose", "branch"])("paused background transfer cannot rebind after %s", async (mode) => {
    const { composer, client, onReady } = setup();
    vi.stubGlobal("window", { localStorage: { getItem: () => null, setItem: vi.fn() }, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const restoreText = vi.fn(() => true);
    composer.addFiles([file("stale")]);
    composer.start("discard", { ...context, restoreText });
    composer.park(scope);
    composer.disconnectBackground(scope, true);
    expect(composer.isInterrupted(scope)).toBe(true);
    composer.selectLocal({ ...scope, deviceId: "other device" });
    composer.addFiles([file("unrelated")]);
    if (mode === "revoke") await clearStoredDeviceDrafts(scope.deviceId);
    else if (mode === "branch") composer.invalidateTarget(scope);
    else composer.dispose();
    expect(composer.rebind(scope, () => true, undefined, "background")).toBe(false);
    expect(client.dispose).toHaveBeenCalledTimes(1);
    expect(client.job("stale").signal?.aborted).toBe(true);
    expect(composer.snapshotFor(scope)).toBeNull();
    await client.finish("stale");
    expect(restoreText).toHaveBeenCalledTimes(mode === "branch" ? 1 : 0);
    expect(onReady).not.toHaveBeenCalled();
    expect(composer.snapshot().items.map(item => item.fileName)).toEqual(mode === "dispose" ? [] : ["unrelated"]);
  });

  test("target identity includes owner/runtime/session, not leaf or channel", () => {
    expect(attachmentTargetKey(scope)).toBe(attachmentTargetKey({ ...scope, leafId: "next", channelId: "next" }));
    for (const property of ["sessionId", "runtimeInstanceId", "selfSenderRef", "endpointId", "deviceId"] as const) {
      expect(attachmentTargetKey({ ...scope, [property]: "other" })).not.toBe(attachmentTargetKey(scope));
    }
  });
});
