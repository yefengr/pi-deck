/// <reference lib="dom.asynciterable" />

const DIRECTORY = "pi-air-transfers";
const lockName = (name: string) => `${DIRECTORY}:${name}`;
const openDirectory = async () => (await navigator.storage.getDirectory()).getDirectoryHandle(DIRECTORY, { create: true });

function storageWorker() {
  const worker = new Worker(new URL("./file-storage.worker.ts", import.meta.url), { type: "module" });
  let rejectPending: ((error: Error) => void) | undefined;
  let stopped = false;
  function stop() {
    stopped = true;
    worker.terminate();
    rejectPending?.(new Error("Storage worker stopped"));
    rejectPending = undefined;
  }
  worker.onerror = stop;
  worker.onmessageerror = stop;
  function request<T>(operation: object, transfer: Transferable[] = []) {
    return new Promise<T>((resolve, reject) => {
      if (stopped || rejectPending) throw new Error("Storage worker unavailable");
      rejectPending = reject;
      worker.onmessage = ({ data }) => {
        rejectPending = undefined;
        if (data.ok) resolve(data.result);
        else reject(data.quota ? new DOMException("Storage full", "QuotaExceededError") : new Error("Storage verification failed"));
      };
      worker.postMessage(operation, transfer);
    });
  }
  return { request, stop };
}

let verifier = Promise.resolve();
function verifySerial<T>(operation: () => Promise<T>) {
  const result = verifier.then(operation);
  verifier = result.then(() => undefined, () => undefined);
  return result;
}

export function hashFile(blob: Blob, signal?: AbortSignal) {
  return verifySerial(() => hashInWorker(blob, signal));
}

async function hashInWorker(blob: Blob, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const worker = storageWorker();
  signal?.addEventListener("abort", worker.stop, { once: true });
  try { return await worker.request<string>({ type: "hash", blob }); }
  finally {
    signal?.removeEventListener("abort", worker.stop);
    worker.stop();
  }
}

export async function sweepTemporaryFiles() {
  if (!navigator.locks || !navigator.storage?.getDirectory) return;
  const directory = await openDirectory();
  for await (const [name, entry] of directory.entries()) {
    if (entry.kind !== "file" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(name)) continue;
    await navigator.locks.request(lockName(name), { ifAvailable: true }, async lock => {
      if (lock) await directory.removeEntry(name).catch(() => undefined);
    });
  }
}

// 锁覆盖创建、写入、复验和浏览器保存。下载交接不是写盘完成，只有持有方能释放。
export async function temporaryFile(size: number, signal: AbortSignal) {
  if (!navigator.locks || !navigator.storage?.getDirectory || !Number.isSafeInteger(size) || size < 0) {
    throw new Error("Temporary storage unavailable");
  }
  signal.throwIfAborted();
  const { quota, usage } = await navigator.storage.estimate();
  if (quota !== undefined && usage !== undefined && quota - usage < size) throw new DOMException("Storage full", "QuotaExceededError");
  const directory = await openDirectory();
  const name = crypto.randomUUID();
  const acquired = Promise.withResolvers<void>();
  const lifetime = Promise.withResolvers<void>();
  const lock = navigator.locks.request(lockName(name), { signal }, async () => {
    acquired.resolve();
    await lifetime.promise;
  });
  lock.catch(acquired.reject);
  await acquired.promise;
  let worker: ReturnType<typeof storageWorker> | undefined;
  let url: string | undefined;
  let cleanup: Promise<void> | undefined;
  function release() {
    if (cleanup) return cleanup;
    signal.removeEventListener("abort", release);
    worker?.stop();
    if (url) URL.revokeObjectURL(url);
    // Worker 被强制中止时浏览器可能尚未释放写句柄；下次启动仍可按同名锁清孤儿。
    cleanup = directory.removeEntry(name).catch(() => undefined).then(async () => {
      lifetime.resolve();
      await lock;
    });
    return cleanup;
  }
  try {
    signal.throwIfAborted();
    const handle = await directory.getFileHandle(name, { create: true });
    signal.throwIfAborted();
    signal.addEventListener("abort", release, { once: true });
    const io = worker = storageWorker();
    await io.request({ type: "open", handle });
    signal.throwIfAborted();
    return {
      async write(offset: number, bytes: Uint8Array) {
        try {
          if (offset + bytes.length > size) throw new Error("Temporary file overflow");
          const block = bytes.buffer instanceof ArrayBuffer && bytes.buffer.byteLength === bytes.byteLength ? bytes : bytes.slice();
          await io.request({ type: "write", offset, bytes: block }, [block.buffer]);
          signal.throwIfAborted();
        } catch (error) { await release(); throw error; }
      },
      async verify(sha256: string, mime?: string) {
        try {
          const file = await verifySerial(() => io.request<File>({ type: "verify", sha256, size }));
          io.stop();
          signal.throwIfAborted();
          if (cleanup) throw new Error("Temporary file released");
          url = URL.createObjectURL(mime ? file.slice(0, size, mime) : file);
          return { file, url, release };
        } catch (error) { await release(); throw error; }
      },
      release,
    };
  } catch (error) { await release(); throw error; }
}
