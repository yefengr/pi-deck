import { Hash } from "fast-sha256";

const BLOCK = 256 * 1024;
const scope = self as unknown as DedicatedWorkerGlobalScope;
let writer: FileSystemSyncAccessHandle | undefined;
let handle: FileSystemFileHandle | undefined;
let offset = 0;

async function digest(blob: Blob) {
  const hash = new Hash();
  for (let start = 0; start < blob.size; start += BLOCK) {
    hash.update(new Uint8Array(await blob.slice(start, start + BLOCK).arrayBuffer()));
  }
  return Array.from(hash.digest(), byte => byte.toString(16).padStart(2, "0")).join("");
}

type Operation = { type: "hash"; blob: Blob } | { type: "open"; handle: FileSystemFileHandle }
  | { type: "write"; bytes: Uint8Array; offset: number } | { type: "verify"; size: number; sha256: string };

async function run(op: Operation) {
  if (op.type === "hash") return digest(op.blob);
  if (op.type === "open" && !handle) {
    handle = op.handle;
    writer = await handle.createSyncAccessHandle();
    if (writer.getSize() !== 0) throw new Error();
    return;
  }
  if (!writer || !handle) throw new Error();
  if (op.type === "write" && op.offset === offset && op.bytes.length > 0 && op.bytes.length <= BLOCK) {
    const written = writer.write(op.bytes, { at: offset });
    if (written !== op.bytes.length) throw new Error();
    offset += written;
    return;
  }
  if (op.type === "verify" && op.size === offset) {
    writer.flush();
    writer.close();
    writer = undefined;
    const file = await handle.getFile();
    if (file.size !== op.size || await digest(file) !== op.sha256) throw new Error();
    return file;
  }
  throw new Error();
}

scope.onmessage = async ({ data }: MessageEvent<Operation>) => {
  try {
    scope.postMessage({ ok: true, result: await run(data) });
  } catch (error) {
    try { writer?.close(); } catch { /* 主线程仍负责回收临时件。 */ }
    writer = undefined;
    scope.postMessage({ ok: false, quota: error instanceof DOMException && error.name === "QuotaExceededError" });
  }
};
