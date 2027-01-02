import { getPublicKeyAsync } from "@noble/ed25519";
import type { TableSchema } from "dexie";
import { decodeBase64, encodeBase64 } from "../lib/pi-air/encoding";
import { PROJECT_MODEL_PREFIX, PwaDatabase, type PwaDeviceRecord, type PwaIdentityRecord } from "../lib/pwa/db";
import { projectQuotaPrefix } from "../lib/pwa/project-quota-key";
import { fromStoredKey } from "../lib/pwa/runtime";
import { decodeSetting, invalidStorage, sameSelection, selectionChanged, SELECTION_KEY, type Selection, type StoredSelection } from "./store-record";

const IDB_VERSION = 170; // Dexie 17 对应的物理版本。
const OPEN_TIMEOUT_MS = 10_000;
const cacheStores = ["endpoints", "projects", "slots", "events", "sessions", "cacheGuards", "toolDetails", "originals", "originalBlobs"];
const durableStores = ["identities", "devices", "settings"];
const allStores = [...durableStores, ...cacheStores];
let expectedSchema: TableSchema[] | undefined;

function validSchema(db: IDBDatabase): boolean {
  if (db.version !== IDB_VERSION || db.objectStoreNames.length !== allStores.length
      || !allStores.every(name => db.objectStoreNames.contains(name))) return false;
  // 复用 Dexie 的声明，不复制索引规格；缺失索引时 Dexie 自身可能尝试递增物理版本。
  expectedSchema ??= new PwaDatabase().tables.map(table => table.schema);
  const tx = db.transaction(allStores, "readonly");
  const samePath = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
  return expectedSchema.every(({ name, primKey, indexes }) => {
    const store = tx.objectStore(name);
    return samePath(store.keyPath, primKey.keyPath) && store.autoIncrement === Boolean(primKey.auto)
      && store.indexNames.length === indexes.length && indexes.every(spec => {
        if (!store.indexNames.contains(spec.name)) return false;
        const index = store.index(spec.name);
        return samePath(index.keyPath, spec.keyPath) && index.unique === Boolean(spec.unique) && index.multiEntry === Boolean(spec.multi);
      });
  });
}

function storageUnavailable(): Error {
  return new Error("暂时无法打开或写入本地工作区。");
}

/** 不带版本号探测，只有确证是缺库引起的 upgrade 才返回 null。 */
async function probe(name: string): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    let missing = false;
    let expired = false;
    const request = indexedDB.open(name);
    const expire = () => {
      expired = true;
      clearTimeout(timeout);
      reject(storageUnavailable());
    };
    const timeout = setTimeout(expire, OPEN_TIMEOUT_MS);
    request.onblocked = expire;
    request.onupgradeneeded = (event) => {
      missing = event.oldVersion === 0;
      request.transaction!.abort();
    };
    request.onerror = () => {
      clearTimeout(timeout);
      if (!expired && missing && request.error?.name === "AbortError") resolve(null);
      else reject(storageUnavailable());
    };
    request.onsuccess = () => {
      clearTimeout(timeout);
      const db = request.result;
      try {
        if (expired || !validSchema(db)) throw invalidStorage();
        db.onversionchange = () => db.close();
        resolve(db);
      } catch (error) {
        db.close();
        reject(error);
      }
    };
  });
}

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(storageUnavailable());
  });
}

async function transact<T>(db: IDBDatabase, names: string[], mode: IDBTransactionMode, operation: (tx: IDBTransaction) => Promise<T>): Promise<T> {
  const tx = db.transaction(names, mode);
  const complete = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(storageUnavailable());
  });
  try {
    const [value] = await Promise.all([operation(tx), complete]);
    return value;
  } catch (error) {
    try { tx.abort(); } catch { /* 请求失败时 IndexedDB 可能已中止。 */ }
    await complete.catch(() => {});
    throw error;
  }
}

async function inspect(tx: IDBTransaction) {
  const [setting, owners, devices] = await Promise.all([
    result(tx.objectStore("settings").get(SELECTION_KEY)),
    result<PwaIdentityRecord[]>(tx.objectStore("identities").getAll(undefined, 2)),
    result<PwaDeviceRecord[]>(tx.objectStore("devices").getAll()),
  ]);
  const selection = decodeSetting(setting);
  const owner = owners[0];
  if (owners.length > 1 || (devices.length > 0 && !owner)) throw invalidStorage();
  if (owner && (owner.id !== "owner" || typeof owner.createdAt !== "number" || !Number.isFinite(owner.createdAt)
      || typeof owner.publicKey !== "string" || typeof owner.secretKey !== "string")) throw invalidStorage();
  if (selection === "legacy") for (const device of devices) {
    if (typeof device?.deviceId !== "string" || typeof device.relayUrl !== "string" || typeof device.pairedAt !== "string"
        || !Number.isFinite(Date.parse(device.pairedAt)) || device.id !== encodeURIComponent(device.deviceId)) throw invalidStorage();
    try {
      const key = decodeBase64(device.deviceId, "standard");
      if (key.length !== 32 || encodeBase64(key, "standard") !== device.deviceId) throw invalidStorage();
    } catch { throw invalidStorage(); }
  }
  return { selection, owner };
}

async function verifyOwner(owner: PwaIdentityRecord | undefined): Promise<void> {
  // 新库和用户手动清除后可以没有 Owner，但不能把损坏的 Owner 当作新装。
  if (!owner) return;
  try {
    const secret = fromStoredKey(owner.secretKey);
    const publicKey = fromStoredKey(owner.publicKey);
    if (secret.length !== 32 || publicKey.length !== 32) throw invalidStorage();
    const derived = await getPublicKeyAsync(secret);
    if (!derived.every((byte, index) => byte === publicKey[index])) throw invalidStorage();
  } catch { throw invalidStorage(); }
}

function clearCache(tx: IDBTransaction): void {
  for (const name of cacheStores) tx.objectStore(name).clear();
  const settings = tx.objectStore("settings");
  for (const prefix of [PROJECT_MODEL_PREFIX, projectQuotaPrefix()]) {
    // 两类 key 均以冒号分隔，用下一个字符作为排他上界，覆盖所有可能的后缀。
    settings.delete(IDBKeyRange.bound(prefix, `${prefix.slice(0, -1)};`, false, true));
  }
  settings.delete("workspace_session");
}

export async function readLocalSelection(name: string, selectionOnly = false): Promise<StoredSelection> {
  const db = await probe(name);
  if (!db) return null;
  try {
    if (selectionOnly) return await transact(db, ["settings"], "readonly", async tx => decodeSetting(await result(tx.objectStore("settings").get(SELECTION_KEY))));
    const data = await transact(db, durableStores, "readonly", inspect);
    await verifyOwner(data.owner);
    return data.selection;
  } finally { db.close(); }
}

export async function commitLocalSelection(name: string, openFresh: () => Promise<unknown>, previous: StoredSelection, next: Selection, assertSafe?: () => void): Promise<void> {
  let db = await probe(name);
  const fresh = db === null;
  if (fresh !== (previous === null)) {
    db?.close();
    throw selectionChanged();
  }
  if (!db) {
    await openFresh();
    db = await probe(name);
    if (!db) throw storageUnavailable();
  }
  try {
    const expected = previous ?? "legacy";
    const data = await transact(db, durableStores, "readonly", inspect);
    if (!sameSelection(data.selection, expected)) throw selectionChanged();
    await verifyOwner(data.owner);

    const clear = previous === "legacy" || (previous !== null && previous.cache !== next.cache);
    await transact(db, fresh || clear ? allStores : durableStores, "readwrite", async tx => {
      // 新装必须仍为空；若另一条路径已初始化 v17，绝不能以新装跳过迁移。
      const [current, counts] = await Promise.all([
        inspect(tx), fresh ? Promise.all(allStores.map(store => result(tx.objectStore(store).count()))) : [],
      ]);
      if (!sameSelection(current.selection, expected) || current.owner?.secretKey !== data.owner?.secretKey
          || current.owner?.publicKey !== data.owner?.publicKey || counts.some(count => count !== 0)) throw selectionChanged();
      // 准备、锁和存储核验都可能等待；在真正写入前复核页内状态。
      assertSafe?.();
      // 清理和选择记录在同一事务；任一请求失败时整笔回滚。
      if (clear) clearCache(tx);
      await result(tx.objectStore("settings").put({ key: SELECTION_KEY, value: JSON.stringify(next) }));
      // 最后一笔请求已成功，但事务仍可撤销；此时失去安全条件，缓存和选择一起回滚。
      try { assertSafe?.(); } catch (error) { tx.abort(); throw error; }
    });
  } finally { db.close(); }
}
