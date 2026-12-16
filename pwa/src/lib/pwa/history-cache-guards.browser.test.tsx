import Dexie from "dexie";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PwaDatabase } from "./db";
import { createHistoryCacheGuard, pruneHistoryCacheGuards, readHistoryCacheGuards, withHistoryCacheDeletion } from "./history-cache-guards";

type Guard = ReturnType<typeof createHistoryCacheGuard>;
const locks = navigator.locks;
let db: PwaDatabase;
const connections: PwaDatabase[] = [];
const guards: Guard[] = [];
const externalReleases: (() => Promise<void>)[] = [];

function createGuard(connection = db): Guard {
  const guard = createHistoryCacheGuard(connection);
  guards.push(guard);
  return guard;
}

function lockPrefix() {
  return `pi-deck:history-cache-guards:${JSON.stringify(db.name)}`;
}

async function holdLock(name: string, mode: LockMode = "exclusive") {
  const acquired = Promise.withResolvers<void>();
  const lifetime = Promise.withResolvers<void>();
  const request = locks.request(name, { mode }, async () => {
    acquired.resolve();
    await lifetime.promise;
  });
  await acquired.promise;
  const release = async () => { lifetime.resolve(); await request; };
  externalReleases.push(release);
  return release;
}

function protectedKeys(connection = db) {
  return connection.transaction("r", connection.cacheGuards, () => readHistoryCacheGuards(connection));
}

beforeEach(async () => {
  db = new PwaDatabase(`pi-deck-history-guards-${crypto.randomUUID()}`);
  connections.push(db);
  await db.open();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(externalReleases.splice(0).map(release => release()));
  await Promise.all(guards.splice(0).map(guard => guard.dispose().catch(() => {})));
  for (const connection of connections.splice(0)) connection.close();
  await Dexie.delete(db.name);
});

test("两个连接独立登记保护，挂起期间不因时间流逝丢失，只有死页可收", async () => {
  const other = new PwaDatabase(db.name);
  connections.push(other);
  await other.open();
  const first = createGuard();
  const second = createGuard(other);
  await Promise.all([first.update(["first", "shared"]), second.update(["second", "shared"])]);
  const activeRows = await db.cacheGuards.toArray();
  expect(activeRows).toHaveLength(2);
  expect(new Set(activeRows.map(row => row.pageId)).size).toBe(2);
  for (const row of activeRows) expect(row.pageId).toMatch(/^[\da-f-]{36}$/);
  await db.cacheGuards.put({ pageId: crypto.randomUUID(), keys: ["dead"] });
  vi.spyOn(Date, "now").mockReturnValue(Number.MAX_SAFE_INTEGER);

  expect(await pruneHistoryCacheGuards(other)).toBe(true);
  expect(await db.cacheGuards.toArray()).toEqual(activeRows);
  expect(await protectedKeys()).toEqual(new Set(["first", "second", "shared"]));
});

test("生存期锁释放才证明旧页面死亡，不偷锁也不等待活页面", async () => {
  const pageId = crypto.randomUUID();
  await db.cacheGuards.put({ pageId, keys: ["suspended"] });
  const release = await holdLock(`${lockPrefix()}:page:${pageId}`);
  expect(await pruneHistoryCacheGuards(db)).toBe(true);
  expect(await protectedKeys()).toEqual(new Set(["suspended"]));
  await release();
  expect(await pruneHistoryCacheGuards(db)).toBe(true);
  expect(await protectedKeys()).toEqual(new Set());
});

test("真实同源子页面存活时保留，销毁页面后原生 Web Lock 自动释放", async () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const pageId = crypto.randomUUID();
  await db.cacheGuards.put({ pageId, keys: ["other page"] });
  const acquired = Promise.withResolvers<void>();
  const lifetime = Promise.withResolvers<void>();
  const request = frame.contentWindow!.navigator.locks.request(`${lockPrefix()}:page:${pageId}`, async () => {
    acquired.resolve();
    await lifetime.promise;
  });
  void request.catch(() => {});
  try {
    await acquired.promise;
    expect(await pruneHistoryCacheGuards(db)).toBe(true);
    expect(await protectedKeys()).toEqual(new Set(["other page"]));
    frame.remove();
    await vi.waitFor(async () => {
      expect(await pruneHistoryCacheGuards(db)).toBe(true);
      expect(await db.cacheGuards.count()).toBe(0);
    });
  } finally {
    lifetime.resolve();
    frame.remove();
  }
});

test("切换按调用顺序原子替换单行，并在调用时复制不透明键", async () => {
  const guard = createGuard();
  const firstKeys = ["device:%2F:slot", "*", "arbitrary/plain key"];
  const first = guard.update(firstKeys);
  firstKeys.push("late mutation");
  await first;
  const pageId = (await db.cacheGuards.toArray())[0]!.pageId;
  expect(await protectedKeys()).toEqual(new Set(["device:%2F:slot", "*", "arbitrary/plain key"]));
  await Promise.all([guard.update(["next"]), guard.update(["last"])]);
  expect(await db.cacheGuards.toArray()).toEqual([{ pageId, keys: ["last"] }]);
  await guard.update([]);
  expect(await db.cacheGuards.toArray()).toEqual([{ pageId, keys: [] }]);
});

test("页面锁取得前不写登记，声明落库并读回后才 resolve", async () => {
  const originalRequest = locks.request.bind(locks);
  const beforePage = Promise.withResolvers<void>();
  const continuePage = Promise.withResolvers<void>();
  vi.spyOn(locks, "request").mockImplementation(((name: string, options: LockOptions, callback: LockGrantedCallback<unknown>) => {
    if (name.includes(":page:")) {
      beforePage.resolve();
      return continuePage.promise.then(() => originalRequest(name, options, callback));
    }
    return originalRequest(name, options, callback);
  }) as typeof locks.request);
  const guard = createGuard();
  let resolved = false;
  const update = guard.update(["new"]).then(() => { resolved = true; });
  await beforePage.promise;
  expect(resolved).toBe(false);
  expect(await db.cacheGuards.count()).toBe(0);
  expect(await pruneHistoryCacheGuards(db)).toBe(false);
  continuePage.resolve();
  await update;
  expect(await protectedKeys()).toEqual(new Set(["new"]));
});

test("并发 dispose 排在已接收更新后，之后不接受迟到更新", async () => {
  const guard = createGuard();
  const updates = [guard.update(["first"]), guard.update(["last"])];
  const disposed = guard.dispose();
  const disposedAgain = guard.dispose();
  await expect(guard.update(["late"])).rejects.toThrow();
  await Promise.all([...updates, disposed, disposedAgain]);
  expect(await db.cacheGuards.count()).toBe(0);
  const snapshot = await locks.query();
  expect(snapshot.held?.filter(lock => lock.name?.startsWith(lockPrefix()))).toEqual([]);
});

test("StrictMode 两实例独立，旧实例清理不删除新实例保护", async () => {
  const previous = createGuard();
  const current = createGuard();
  const oldUpdate = previous.update(["old"]);
  const oldDispose = previous.dispose();
  await current.update(["new"]);
  await Promise.all([oldUpdate, oldDispose]);
  expect(await protectedKeys()).toEqual(new Set(["new"]));
  expect(await db.cacheGuards.count()).toBe(1);
});

test("不支持 Web Locks 时声明拒绝，保留其他页面且禁止回收", async () => {
  await db.cacheGuards.put({ pageId: "existing", keys: ["keep"] });
  vi.spyOn(navigator, "locks", "get").mockReturnValue(undefined as never);
  const guard = createGuard();
  await expect(guard.update(["unavailable"])).rejects.toThrow();
  expect(await pruneHistoryCacheGuards(db)).toBe(false);
  expect(await db.cacheGuards.toArray()).toEqual([{ pageId: "existing", keys: ["keep"] }]);
});

test("锁服务拒绝时不清其他页面，失败不会成为成功声明", async () => {
  await db.cacheGuards.put({ pageId: "existing", keys: ["keep"] });
  vi.spyOn(locks, "request").mockRejectedValue(new DOMException("Denied", "SecurityError"));
  await expect(createGuard().update(["denied"])).rejects.toThrow();
  expect(await pruneHistoryCacheGuards(db)).toBe(false);
  expect(await db.cacheGuards.toArray()).toEqual([{ pageId: "existing", keys: ["keep"] }]);
});

test("首次登记写失败保留故障锁，重试成功后才重新允许回收", async () => {
  await db.cacheGuards.put({ pageId: "dead", keys: ["old"] });
  const guard = createGuard();
  const put = vi.spyOn(db.cacheGuards, "put").mockRejectedValueOnce(new Error("Quota"));
  await expect(guard.update(["new"])).rejects.toThrow("Quota");
  expect(await pruneHistoryCacheGuards(db)).toBe(false);
  expect(await protectedKeys()).toEqual(new Set(["old"]));
  put.mockRestore();
  await guard.update(["recovered"]);
  expect(await pruneHistoryCacheGuards(db)).toBe(true);
  expect(await protectedKeys()).toEqual(new Set(["recovered"]));
});

test("声明回读不符时回滚原子替换，并保留故障锁直到成功重试", async () => {
  const guard = createGuard();
  await guard.update(["before"]);
  const pageId = (await db.cacheGuards.toArray())[0]!.pageId;
  const get = vi.spyOn(db.cacheGuards, "get").mockResolvedValueOnce({ pageId, keys: ["wrong"] });
  await expect(guard.update(["after"])).rejects.toThrow("verify");
  get.mockRestore();
  expect(await protectedKeys()).toEqual(new Set(["before"]));
  expect(await pruneHistoryCacheGuards(db)).toBe(false);
  await guard.update(["recovered"]);
  expect(await pruneHistoryCacheGuards(db)).toBe(true);
  expect(await protectedKeys()).toEqual(new Set(["recovered"]));
});

test("切换写失败保留已取得保护，串行队列可恢复，dispose 可解除故障锁", async () => {
  const guard = createGuard();
  await guard.update(["before"]);
  const put = vi.spyOn(db.cacheGuards, "put").mockRejectedValueOnce(new Error("Write failed"));
  await expect(guard.update(["not acquired"])).rejects.toThrow("Write failed");
  expect(await protectedKeys()).toEqual(new Set(["before"]));
  expect(await pruneHistoryCacheGuards(db)).toBe(false);
  put.mockRestore();
  await guard.dispose();
  expect(await pruneHistoryCacheGuards(db)).toBe(true);
  expect(await protectedKeys()).toEqual(new Set());
});

test("dispose 删除失败不先释放页面锁，重试完成后才释放", async () => {
  const guard = createGuard();
  await guard.update(["keep"]);
  const remove = vi.spyOn(db.cacheGuards, "delete").mockRejectedValueOnce(new Error("Delete failed"));
  await expect(guard.dispose()).rejects.toThrow("Delete failed");
  expect(await protectedKeys()).toEqual(new Set(["keep"]));
  expect(await pruneHistoryCacheGuards(db)).toBe(true);
  expect(await protectedKeys()).toEqual(new Set(["keep"]));
  remove.mockRestore();
  await guard.dispose();
  expect(await protectedKeys()).toEqual(new Set());
});

test("检查死页锁中途拒绝时不删除已经判死的其他行", async () => {
  await db.cacheGuards.bulkPut([{ pageId: "dead-a", keys: ["a"] }, { pageId: "dead-b", keys: ["b"] }]);
  const request = locks.request.bind(locks);
  vi.spyOn(locks, "request").mockImplementation(((name: string, options: LockOptions, callback: LockGrantedCallback<unknown>) => {
    if (name.endsWith(":page:dead-b")) return Promise.reject(new Error("Lock service failed"));
    return request(name, options, callback);
  }) as typeof locks.request);
  expect(await pruneHistoryCacheGuards(db)).toBe(false);
  expect(await protectedKeys()).toEqual(new Set(["a", "b"]));
});

test("死页清理事务失败整体保留，读保护失败向上抛", async () => {
  await db.cacheGuards.bulkPut([{ pageId: "dead-a", keys: ["a"] }, { pageId: "dead-b", keys: ["b"] }]);
  const remove = vi.spyOn(db.cacheGuards, "bulkDelete").mockRejectedValueOnce(new Error("Transaction failed"));
  expect(await pruneHistoryCacheGuards(db)).toBe(false);
  expect(await protectedKeys()).toEqual(new Set(["a", "b"]));
  remove.mockRestore();
  vi.spyOn(db.cacheGuards, "toArray").mockRejectedValueOnce(new Error("Read failed"));
  await expect(protectedKeys()).rejects.toThrow("Read failed");
});

test("异常保护内容不被解释成空集合，必须读父事务且不在事务内等待锁", async () => {
  await db.cacheGuards.put({ pageId: "malformed", keys: null as never });
  expect(await protectedKeys()).toContain("*");
  await expect(readHistoryCacheGuards(db)).rejects.toThrow();
  const request = vi.spyOn(locks, "request");
  await db.transaction("rw", db.cacheGuards, async () => {
    expect(await pruneHistoryCacheGuards(db)).toBe(false);
  });
  expect(request).not.toHaveBeenCalled();
});

test("声明事务先提交时，后续回收事务在同一表锁内读到保护", async () => {
  const guard = createGuard();
  const other = new PwaDatabase(db.name);
  connections.push(other);
  await other.open();
  await guard.update(["candidate"]);
  await other.settings.put({ key: "candidate", value: "body" });
  const collected = await other.transaction("rw", [other.cacheGuards, other.settings], async () => {
    const keys = await readHistoryCacheGuards(other);
    if (keys.has("candidate")) return false;
    await other.settings.delete("candidate");
    return true;
  });
  expect(collected).toBe(false);
  expect(await other.settings.get("candidate")).toBeDefined();
});

test("删除锁竞争、不支持或拒绝时不执行回调", async () => {
  const remove = vi.fn(async () => "deleted");
  const release = await holdLock(`${lockPrefix()}:declarations`, "shared");
  expect(await withHistoryCacheDeletion(db, remove)).toBeUndefined();
  expect(remove).not.toHaveBeenCalled();
  await release();
  const unsupported = vi.spyOn(navigator, "locks", "get").mockReturnValue(undefined as never);
  expect(await withHistoryCacheDeletion(db, remove)).toBeUndefined();
  unsupported.mockRestore();
  vi.spyOn(locks, "request").mockRejectedValueOnce(new DOMException("Denied", "SecurityError"));
  expect(await withHistoryCacheDeletion(db, remove)).toBeUndefined();
  expect(remove).not.toHaveBeenCalled();
});

test("删除仅执行一次并返回结果，另一删除不等待独占锁", async () => {
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const remove = vi.fn(async () => {
    entered.resolve();
    await proceed.promise;
    return db.transaction("rw", db.cacheGuards, async () => {
      expect(await readHistoryCacheGuards(db)).toEqual(new Set());
      return "deleted";
    });
  });
  const first = withHistoryCacheDeletion(db, remove);
  await entered.promise;
  const competing = vi.fn(async () => "second");
  expect(await withHistoryCacheDeletion(db, competing)).toBeUndefined();
  expect(competing).not.toHaveBeenCalled();
  proceed.resolve();
  expect(await first).toBe("deleted");
  expect(remove).toHaveBeenCalledTimes(1);
});

test("删除回调抛错原样上抛且释放锁，事务内调用不请求 Web Locks", async () => {
  const error = new Error("Rollback");
  await expect(withHistoryCacheDeletion(db, async () => { throw error; })).rejects.toBe(error);
  expect(await withHistoryCacheDeletion(db, async () => "retry")).toBe("retry");
  const remove = vi.fn(async () => "forbidden");
  const request = vi.spyOn(locks, "request");
  await db.transaction("rw", db.cacheGuards, async () => {
    expect(await withHistoryCacheDeletion(db, remove)).toBeUndefined();
  });
  expect(request).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

test("声明写失败持有故障锁时，正文删除回调也不执行", async () => {
  const guard = createGuard();
  vi.spyOn(db.cacheGuards, "put").mockRejectedValueOnce(new Error("Quota"));
  await expect(guard.update(["unacquired"])).rejects.toThrow("Quota");
  const remove = vi.fn(async () => "deleted");
  expect(await withHistoryCacheDeletion(db, remove)).toBeUndefined();
  expect(remove).not.toHaveBeenCalled();
});

test("删除独占锁持有期间新声明等待，提交并释放后才取得保护", async () => {
  const guard = createGuard();
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const order: string[] = [];
  const deleting = withHistoryCacheDeletion(db, async () => {
    entered.resolve();
    await proceed.promise;
    return db.transaction("rw", db.cacheGuards, async () => {
      expect(await readHistoryCacheGuards(db)).toEqual(new Set());
      order.push("deleted");
      return "done";
    });
  });
  await entered.promise;
  const update = guard.update(["new"]).then(() => { order.push("acquired"); });
  await vi.waitFor(async () => {
    const snapshot = await locks.query();
    expect(snapshot.pending?.some(lock => lock.name === `${lockPrefix()}:declarations` && lock.mode === "shared")).toBe(true);
  });
  expect(await db.cacheGuards.count()).toBe(0);
  proceed.resolve();
  expect(await deleting).toBe("done");
  await update;
  expect(order).toEqual(["deleted", "acquired"]);
  expect(await protectedKeys()).toEqual(new Set(["new"]));
});

test("回收事务先取得表锁时，声明必须排在其提交后才 resolve", async () => {
  const guard = createGuard();
  await db.settings.put({ key: "candidate", value: "body" });
  const order: string[] = [];
  let update: Promise<void> | undefined;
  await db.transaction("rw", [db.cacheGuards, db.settings], async () => {
    const keys = await readHistoryCacheGuards(db);
    expect(keys.size).toBe(0);
    // ignoreTransaction 只用于模拟另一页面在当前事务进行时发起独立声明。
    update = Dexie.ignoreTransaction(() => guard.update(["candidate"]).then(() => { order.push("acquired"); }));
    await db.settings.delete("candidate");
    order.push("deleted");
  });
  order.push("committed");
  await update;
  expect(order).toEqual(["deleted", "committed", "acquired"]);
  expect(await protectedKeys()).toEqual(new Set(["candidate"]));
});
