import Dexie from "dexie";
import type { PwaCacheGuard, PwaDatabase } from "./db";

type HeldLock = { release(): Promise<void> };
type HistoryCacheGuard = {
  update(keys: readonly string[]): Promise<void>;
  dispose(): Promise<void>;
};

function lockPrefix(db: PwaDatabase): string {
  return `pi-deck:history-cache-guards:${JSON.stringify(db.name)}`;
}

function lockManager(): LockManager | null {
  try {
    return typeof navigator !== "undefined" && typeof navigator.locks?.request === "function"
      ? navigator.locks : null;
  } catch {
    return null;
  }
}

function holdLock(manager: LockManager, name: string, options: LockOptions): Promise<HeldLock | null> {
  const acquired = Promise.withResolvers<HeldLock | null>();
  const lifetime = Promise.withResolvers<void>();
  try {
    const request = manager.request(name, options, (lock) => {
      if (!lock) {
        acquired.resolve(null);
        return;
      }
      acquired.resolve({ release: async () => { lifetime.resolve(); await request; } });
      return lifetime.promise;
    });
    // 同时处理同步拒绝与异步拒绝，避免未观察到的 request rejection。
    void request.catch(acquired.reject);
  } catch (error) {
    acquired.reject(error);
  }
  return acquired.promise;
}

function validRecord(record: PwaCacheGuard): boolean {
  return typeof record.pageId === "string" && Array.isArray(record.keys)
    && record.keys.every(key => typeof key === "string");
}

/** 声明取得以 update 完成为准；调用方须在保护取得后才使用关联缓存。 */
export function createHistoryCacheGuard(db: PwaDatabase): HistoryCacheGuard {
  const pageId = crypto.randomUUID();
  const prefix = lockPrefix(db);
  const manager = lockManager();
  let pageLock: HeldLock | null = null;
  let failureLock: HeldLock | null = null;
  let queue = Promise.resolve();
  let disposed = false;
  let disposal: Promise<void> | null = null;

  function enqueue(operation: () => Promise<void>): Promise<void> {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  }

  return {
    update(keys) {
      if (disposed) return Promise.reject(new Error("History cache guard is disposed."));
      if (Dexie.currentTransaction) return Promise.reject(new Error("History cache guards must be updated outside a transaction."));
      const declaration = [...keys];
      return enqueue(async () => {
        if (!manager) throw new Error("History cache guards require Web Locks.");
        // 写入前取得共享锁；失败时一直持有，使其他页面的清理检查保守失败。
        failureLock ??= await holdLock(manager, `${prefix}:declarations`, { mode: "shared" });
        if (!failureLock) throw new Error("Could not protect the history cache declaration.");
        pageLock ??= await holdLock(manager, `${prefix}:page:${pageId}`, { mode: "exclusive", ifAvailable: true });
        if (!pageLock) throw new Error("Could not acquire the history cache page lock.");
        await db.transaction("rw", db.cacheGuards, async () => {
          await db.cacheGuards.put({ pageId, keys: declaration });
          const saved = await db.cacheGuards.get(pageId);
          if (!saved || !validRecord(saved) || saved.keys.length !== declaration.length
            || saved.keys.some((key, index) => key !== declaration[index])) {
            throw new Error("Could not verify the history cache declaration.");
          }
        });
        await failureLock.release();
        failureLock = null;
      });
    },
    dispose() {
      if (Dexie.currentTransaction) return Promise.reject(new Error("History cache guards must be disposed outside a transaction."));
      if (disposal) return disposal;
      disposed = true;
      disposal = enqueue(async () => {
        if (pageLock) {
          await db.cacheGuards.delete(pageId);
          await pageLock.release();
          pageLock = null;
        }
        if (failureLock) {
          await failureLock.release();
          failureLock = null;
        }
      }).catch((error: unknown) => {
        // 删除失败仍保留生存期锁，允许调用方重试 dispose，但不再接受更新。
        disposal = null;
        throw error;
      });
      return disposal;
    },
  };
}

async function pruneWithLocks(db: PwaDatabase, manager: LockManager): Promise<boolean> {
  const prefix = lockPrefix(db);
  const declarationLock = await holdLock(manager, `${prefix}:declarations`, { mode: "exclusive", ifAvailable: true });
  if (!declarationLock) return false;
  const deadPages: { pageId: string; lock: HeldLock }[] = [];
  try {
    const records = await db.cacheGuards.toArray();
    if (records.some(record => !validRecord(record))) return false;
    for (const record of records) {
      const lock = await holdLock(manager, `${prefix}:page:${record.pageId}`, { mode: "exclusive", ifAvailable: true });
      if (lock) deadPages.push({ pageId: record.pageId, lock });
    }
    // 所有锁检查成功后才原子删行；锁服务中途拒绝不会部分清理其他页面。
    if (deadPages.length) {
      await db.transaction("rw", db.cacheGuards, () => db.cacheGuards.bulkDelete(deadPages.map(page => page.pageId)));
    }
    return true;
  } finally {
    await Promise.all([...deadPages.map(page => page.lock.release()), declarationLock.release()]);
  }
}

/** 只能在事务外调用；false 表示本轮不能证明跨页面保护可靠，禁止回收正文。 */
export async function pruneHistoryCacheGuards(db: PwaDatabase): Promise<boolean> {
  if (Dexie.currentTransaction) return false;
  const manager = lockManager();
  if (!manager) return false;
  try {
    return await pruneWithLocks(db, manager);
  } catch {
    return false;
  }
}

/** 删除与新声明互斥；回调只能开启短 IDB 事务，锁不可用时留待下一轮。 */
export async function withHistoryCacheDeletion<T>(db: PwaDatabase, remove: () => Promise<T>): Promise<T | undefined> {
  if (Dexie.currentTransaction) return undefined;
  const manager = lockManager();
  if (!manager) return undefined;
  let deletionLock: HeldLock | null;
  try {
    deletionLock = await holdLock(manager, `${lockPrefix(db)}:declarations`, { mode: "exclusive", ifAvailable: true });
  } catch {
    return undefined;
  }
  if (!deletionLock) return undefined;
  try {
    return await remove();
  } finally {
    await deletionLock.release();
  }
}

/** 与正文删除共享 cacheGuards 表事务锁，不在事务内等待 Web Locks。 */
export async function readHistoryCacheGuards(db: PwaDatabase): Promise<Set<string>> {
  const transaction = Dexie.currentTransaction;
  if (!transaction || transaction.db !== db || !transaction.storeNames.includes("cacheGuards")) {
    throw new Error("History cache guards must be read in the collection transaction.");
  }
  const keys = new Set<string>();
  for (const record of await db.cacheGuards.toArray()) {
    if (!validRecord(record)) {
      keys.add("*");
      continue;
    }
    for (const key of record.keys) keys.add(key);
  }
  return keys;
}
