import { FILE_BLOCK_BYTES } from "@pi-air/protocol/outer";
import { afterEach, expect, test, vi } from "vitest";
import { readFileWindow, type ReadBlock } from "./file-read-window";
import { FileTransferError } from "./file-transfer-types";

const block = FILE_BLOCK_BYTES;
const signals: AbortController[] = [];
const windows: Promise<void>[] = [];

function start(read: ReadBlock, start: number, end: number, consume: (offset: number, bytes: Uint8Array) => Promise<void>, id = "file") {
  const controller = new AbortController();
  const result = readFileWindow(read, id, start, end, controller.signal, consume);
  void result.catch(() => {});
  signals.push(controller);
  windows.push(result);
  return { controller, result };
}

function reads() {
  type Attempt = { id: string; offset: number; length: number; finish: () => void; reject: (error: unknown) => void };
  const pending: Attempt[] = [];
  const read: ReadBlock = (id, offset, length, signal) => new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    pending.push({ id, offset, length,
      finish() { signal.removeEventListener("abort", abort); resolve(new Uint8Array(length)); },
      reject(error) { signal.removeEventListener("abort", abort); reject(error); },
    });
  });
  return { pending, read };
}

afterEach(async () => {
  for (const signal of signals.splice(0)) signal.abort();
  await Promise.allSettled(windows.splice(0));
  vi.useRealTimers();
});

test("holds four slots through reordering and consumption, sharing them with the next transfer", async () => {
  const { pending, read } = reads();
  const commit = Promise.withResolvers<void>();
  const consume = vi.fn(async (offset: number) => { if (offset === 12) await commit.promise; });
  const first = start(read, 12, 12 + block * 5 + 7, consume, "download");
  try {
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    const preview = vi.fn(async () => {});
    const second = start(read, 543, 544, preview, "preview");
    expect(pending.map(({ offset }) => offset)).toEqual([12, 12 + block, 12 + block * 2, 12 + block * 3]);
    pending[3].finish();
    pending[1].finish();
    pending[2].finish();
    await Promise.resolve();
    expect(consume).not.toHaveBeenCalled();
    pending[0].finish();
    await vi.waitFor(() => expect(consume).toHaveBeenCalledOnce());
    expect(pending).toHaveLength(4);
    expect(preview).not.toHaveBeenCalled();
    commit.resolve();
    await vi.waitFor(() => expect(pending).toHaveLength(7));
    const remaining = pending.slice(4);
    expect(remaining.map(({ id, offset, length }) => ({ id, offset, length }))).toEqual([
      { id: "download", offset: 12 + block * 4, length: block },
      { id: "preview", offset: 543, length: 1 },
      { id: "download", offset: 12 + block * 5, length: 7 },
    ]);
    for (const item of remaining.reverse()) item.finish();
    await Promise.all([first.result, second.result]);
    expect(consume.mock.calls.map(([offset]) => offset)).toEqual(Array.from({ length: 6 }, (_, index) => 12 + block * index));
    expect(preview).toHaveBeenCalledExactlyOnceWith(543, new Uint8Array(1));
  } finally { commit.resolve(); }
});

test("cancellation removes locally queued reads and discards later blocks, but waits for in-flight writes", async () => {
  const { pending, read } = reads();
  const commit = Promise.withResolvers<void>();
  const consume = vi.fn(() => commit.promise);
  const first = start(read, 0, block * 6, consume, "first");
  try {
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    pending[0].finish();
    pending[2].finish();
    await vi.waitFor(() => expect(consume).toHaveBeenCalledOnce());
    const canceled = start(read, 0, block, vi.fn(), "queued");
    canceled.controller.abort();
    await expect(canceled.result).rejects.toMatchObject({ code: "cancelled" });
    const observer = vi.fn();
    void first.result.catch(observer);
    first.controller.abort();
    const next = start(read, 0, block * 4, vi.fn(async () => {}), "next");
    await vi.waitFor(() => expect(pending.filter(item => item.id === "next")).toHaveLength(3));
    expect(observer).not.toHaveBeenCalled();
    expect(consume).toHaveBeenCalledOnce();
    expect(pending.filter(item => item.id === "queued")).toHaveLength(0);
    commit.resolve();
    await expect(first.result).rejects.toMatchObject({ code: "cancelled" });
    await vi.waitFor(() => expect(pending.filter(item => item.id === "next")).toHaveLength(4));
    for (const item of pending.filter(item => item.id === "next")) item.finish();
    await next.result;
  } finally { commit.resolve(); }
});

test.each(["busy", "timeout"] as const)("retries a %s offset at most three times without rereading later successes", async code => {
  vi.useFakeTimers();
  const offsets: number[] = [];
  const read: ReadBlock = async (_, offset, length) => {
    offsets.push(offset);
    if (offset === 0) throw new FileTransferError(code);
    return new Uint8Array(length);
  };
  const consume = vi.fn();
  const { result } = start(read, 0, block + 1, consume);
  await vi.advanceTimersByTimeAsync(350);
  await expect(result).rejects.toMatchObject({ code });
  expect(offsets).toEqual([0, block, 0, 0, 0]);
  expect(consume).not.toHaveBeenCalled();
});

test("a terminal error in an out-of-order block stops the missing earlier block with no retry", async () => {
  const { pending, read } = reads();
  const consume = vi.fn();
  const { result } = start(read, 0, block * 6, consume);
  await vi.waitFor(() => expect(pending).toHaveLength(4));
  pending[3].reject(new FileTransferError("permission_denied"));
  await expect(result).rejects.toMatchObject({ code: "permission_denied" });
  expect(pending).toHaveLength(4);
  expect(consume).not.toHaveBeenCalled();
});

test("does not read an empty range and rejects short blocks before consumption", async () => {
  const read = vi.fn(async () => new Uint8Array(1));
  const consume = vi.fn();
  await start(read, 12, 12, consume).result;
  expect(read).not.toHaveBeenCalled();
  await expect(start(read, 12, 14, consume).result).rejects.toMatchObject({ code: "invalid_message" });
  expect(consume).not.toHaveBeenCalled();
});
