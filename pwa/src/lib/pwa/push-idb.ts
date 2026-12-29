const MAIN_DB = "pi-air"; // 必须与 PwaDatabase 和 release/store.ts 的默认工作区一致。
const PUSH_DB = "pi-air-push";
const PUSH_VERSION = 1;
const OPEN_TIMEOUT_MS = 3_000;
export const PUSH_STORE = "state";
export const WORKSPACE_STORES = ["settings", "identities", "devices"] as const;

function storageError(): Error { return new Error("push_storage_unavailable"); }

export function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(storageError());
  });
}

function openDatabase(name: string, create: boolean): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    const request = create ? indexedDB.open(name, PUSH_VERSION) : indexedDB.open(name);
    let missing = false;
    let expired = false;
    const expire = () => { expired = true; clearTimeout(timeout); reject(storageError()); };
    const timeout = setTimeout(expire, OPEN_TIMEOUT_MS);
    request.onblocked = expire;
    request.onupgradeneeded = (event) => {
      if (!expired && create && event.oldVersion === 0) {
        request.result.createObjectStore(PUSH_STORE);
        return;
      }
      // 只探测主库是否确实不存在。不能提交建库，也不能触发主库升级。
      missing = !create && event.oldVersion === 0;
      request.transaction!.abort();
    };
    request.onerror = () => {
      clearTimeout(timeout);
      if (!expired && missing && request.error?.name === "AbortError") resolve(null);
      else reject(storageError());
    };
    request.onsuccess = () => {
      clearTimeout(timeout);
      const db = request.result;
      if (expired) { db.close(); return; }
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

export async function workspaceDatabase(): Promise<IDBDatabase | null> {
  const db = await openDatabase(MAIN_DB, false);
  if (!db) return null;
  // 对齐 release/store-database.ts：Dexie v17 的物理版本是 170。
  if (db.version !== 170 || !WORKSPACE_STORES.every(name => db.objectStoreNames.contains(name))) {
    db.close();
    throw storageError();
  }
  return db;
}

export async function pushDatabase(): Promise<IDBDatabase> {
  const db = await openDatabase(PUSH_DB, true);
  if (!db) throw storageError();
  return db;
}

export async function transact<T>(db: IDBDatabase, names: readonly string[], mode: IDBTransactionMode,
  operation: (tx: IDBTransaction) => Promise<T>): Promise<T> {
  const tx = db.transaction([...names], mode);
  const completed = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(storageError());
  });
  const [value] = await Promise.all([operation(tx), completed]).catch(async (error: unknown) => {
    try { tx.abort(); } catch { /* 原生事务可能已经结束。 */ }
    await completed.catch(() => {});
    throw error;
  });
  return value;
}
