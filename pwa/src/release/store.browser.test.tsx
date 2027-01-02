import Dexie from "dexie";
import { afterEach, expect, test, vi } from "vitest";
import { generateOwnerKeyPair, publicKeyToRelayId } from "../lib/pi-air/crypto";
import { makePwaDeviceId, PwaDatabase, type PwaIdentityRecord } from "../lib/pwa/db";
import { toStoredKey } from "../lib/pwa/runtime";
import { createSelectionStore, type Selection } from "./store";
import { releaseSelectionLease, selectionLockName } from "./store-lock";
import { SELECTION_KEY } from "./store-record";
import { pageState } from "./store-state";

const cacheStores = ["endpoints", "projects", "slots", "sessions", "events", "cacheGuards", "toolDetails", "originals", "originalBlobs"];
const fixtureSelection: Selection = {
  channel: "preview", version: "1.0.0-rc.3", pwa: 1, host: 1, cache: 1, generation: 1,
  cacheName: "fixture-1", indexSha256: "a".repeat(64),
};
const next: Selection = { ...fixtureSelection, channel: "stable", version: "1.0.0", pwa: 2, generation: 2, cacheName: "fixture-2" };
const retainedSettings = ["relay_url", "air.release.checked", "active_device", "operation_pending"].map(key => ({ key, value: "retain" }));
const cacheSettings = ["project-model:fixture", "project-quota:fixture", "workspace_session"].map(key => ({ key, value: "clear" }));
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture() {
  const name = `pi-air-store-test-${crypto.randomUUID()}`;
  const connections: Dexie[] = [];
  cleanups.push(async () => {
    await releaseSelectionLease(pageState(name));
    connections.forEach(db => db.close());
    await Dexie.delete(name);
  });
  async function open() {
    const db = new PwaDatabase(name);
    connections.push(db);
    await db.open();
    return db;
  }
  const create = vi.fn(async () => { (await open()).close(); });
  return { name, open, create, store: createSelectionStore(name, create) };
}

async function seedOwner(db: PwaDatabase) {
  const key = await generateOwnerKeyPair();
  const owner: PwaIdentityRecord = { id: "owner", publicKey: toStoredKey(key.publicKey), secretKey: toStoredKey(key.privateKey), createdAt: 123 };
  const deviceId = publicKeyToRelayId((await generateOwnerKeyPair()).publicKey);
  const device = { id: makePwaDeviceId(deviceId), deviceId, relayUrl: "wss://fixture.test/", pairedAt: "2026-09-01T00:00:00.000Z", nickname: "已配对" };
  await db.identities.add(owner);
  await db.devices.add(device);
  return { owner, device };
}

async function nativeWrite(db: PwaDatabase, tableNames: string[], write: (tx: IDBTransaction) => void) {
  const tx = db.backendDB().transaction(tableNames, "readwrite");
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("Fixture transaction aborted"));
    write(tx);
  });
}

async function seedCaches(db: PwaDatabase) {
  await nativeWrite(db, [...cacheStores, "settings"], tx => {
    for (const name of cacheStores) tx.objectStore(name).put(name === "cacheGuards" ? { pageId: "seed", keys: [] } : { id: "seed" });
    for (const row of cacheSettings) tx.objectStore("settings").put(row);
  });
}

async function expectCaches(db: PwaDatabase, count: 0 | 1) {
  expect(await Promise.all(cacheStores.map(name => db.table(name).count()))).toEqual(cacheStores.map(() => count));
  expect((await db.settings.bulkGet(cacheSettings.map(setting => setting.key))).filter(Boolean)).toEqual(count ? cacheSettings : []);
}

function anotherPage(name: string) {
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const done = navigator.locks.request(selectionLockName(name), { mode: "shared" }, () => {
    entered.resolve();
    return release.promise;
  });
  cleanups.push(async () => { release.resolve(); await done; });
  return { entered: entered.promise, close: async () => { release.resolve(); await done; } };
}

test("缺库探测不留下数据库；选择确认才建 v17，不生成 Owner", async () => {
  const { name, open, create, store } = fixture();
  expect(await store.readSelection()).toBeNull();
  expect((await indexedDB.databases()).some(db => db.name === name)).toBe(false);
  expect(create).not.toHaveBeenCalled();
  await store.commitSelection(null, fixtureSelection);
  expect(create).toHaveBeenCalledOnce();
  const db = await open();
  expect(db.backendDB().version).toBe(170);
  expect(await db.identities.count()).toBe(0);
  expect(await db.settings.get(SELECTION_KEY)).toEqual({ key: SELECTION_KEY, value: JSON.stringify(fixtureSelection) });
  expect(await store.readSelection()).toEqual(fixtureSelection);
});

test("同号物理表缺索引不是新装，不让 Dexie 擅自修补版本", async () => {
  const { name, create, store } = fixture();
  const broken = new Dexie(name);
  broken.version(17).stores(Object.fromEntries(new PwaDatabase().tables.map(table => [table.name, table.schema.primKey.src])));
  await broken.open();
  try {
    await expect(store.readSelection()).rejects.toThrow("无效");
    await expect(store.commitSelection(null, fixtureSelection)).rejects.toThrow("无效");
    expect(create).not.toHaveBeenCalled();
    expect(broken.backendDB().version).toBe(170);
    expect(await broken.table("settings").count()).toBe(0);
  } finally { broken.close(); }
});

test("坏选择记录不当作旧版；无 Owner 的配对及不匹配密钥也拒绝迁移", async () => {
  const { open, create, store } = fixture();
  const db = await open();
  const { owner } = await seedOwner(db);
  await db.settings.put({ key: SELECTION_KEY, value: "{" });
  await expect(store.readSelection()).rejects.toThrow("无效");
  await expect(store.commitSelection("legacy", fixtureSelection)).rejects.toThrow("无效");
  expect(await db.settings.get(SELECTION_KEY)).toEqual({ key: SELECTION_KEY, value: "{" });
  await nativeWrite(db, ["settings", "identities"], tx => {
    tx.objectStore("settings").delete(SELECTION_KEY);
    tx.objectStore("identities").delete("owner");
  });
  await expect(store.readSelection()).rejects.toThrow("无效");
  await db.identities.put({ ...owner, secretKey: toStoredKey(new Uint8Array(32)) });
  await expect(store.commitSelection("legacy", fixtureSelection)).rejects.toThrow("无效");
  expect(await db.devices.count()).toBe(1);
  expect(await db.settings.get(SELECTION_KEY)).toBeUndefined();
  expect(create).not.toHaveBeenCalled();
});

test("迁移仅清业务缓存，兼容切换保留缓存，格式变更双向清理", async () => {
  const { open, create, store } = fixture();
  const db = await open();
  const { owner, device } = await seedOwner(db);
  await db.settings.bulkPut(retainedSettings);
  await seedCaches(db);
  expect(await store.readSelection()).toBe("legacy");
  await store.commitSelection("legacy", fixtureSelection);
  await expectCaches(db, 0);
  await seedCaches(db);
  await store.commitSelection(fixtureSelection, next);
  await expectCaches(db, 1);
  const newerFormat = { ...next, cache: 2, generation: 3, cacheName: "fixture-3" };
  await store.commitSelection(next, newerFormat);
  await expectCaches(db, 0);
  await seedCaches(db);
  const rolledBack = { ...fixtureSelection, generation: 4, cacheName: "fixture-4" };
  await store.commitSelection(newerFormat, rolledBack);
  await expectCaches(db, 0);
  expect(await db.identities.toArray()).toEqual([owner]);
  expect(await db.devices.toArray()).toEqual([device]);
  expect(await db.settings.bulkGet(retainedSettings.map(row => row.key))).toEqual(retainedSettings);
  expect(await store.readSelection()).toEqual(rolledBack);
  expect(db.backendDB().version).toBe(170);
  expect(create).not.toHaveBeenCalled();
});

test('最后一笔选择写入成功但事务尚未提交时失去安全条件，连同缓存清理一起撤销', async () => {
  const { open, store } = fixture();
  await store.commitSelection(null, fixtureSelection);
  await store.holdSelection(fixtureSelection);
  const db = await open();
  await seedCaches(db);
  let written = false;
  const put = IDBObjectStore.prototype.put;
  const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
    const request = put.call(this, value, key);
    if (this.name === 'settings' && value.key === SELECTION_KEY) request.addEventListener('success', () => { written = true; });
    return request;
  });
  await expect(store.commitSelection(fixtureSelection, { ...next, cache: 2 }, () => {
    if (written) throw new Error('unsafe');
  })).rejects.toThrow('unsafe');
  spy.mockRestore();
  expect(written).toBe(true);
  await expectCaches(db, 1);
  expect(await store.readSelection()).toEqual(fixtureSelection);
  await db.settings.put({ key: 'still-writing', value: 'yes' });
});

test("清理中途失败回滚缓存和选择，恢复当前页面的读锁与写入", async () => {
  const { name, open, store } = fixture();
  await store.commitSelection(null, fixtureSelection);
  await store.holdSelection(fixtureSelection);
  const db = await open();
  await seedCaches(db);
  const clear = IDBObjectStore.prototype.clear;
  const failure = vi.spyOn(IDBObjectStore.prototype, "clear").mockImplementation(function (this: IDBObjectStore) {
    if (this.name === "sessions") throw new Error("fixture clear failure");
    return clear.call(this);
  });
  await expect(store.commitSelection(fixtureSelection, { ...next, cache: 2 })).rejects.toThrow("fixture clear failure");
  failure.mockRestore();
  await expectCaches(db, 1);
  expect(await store.readSelection()).toEqual(fixtureSelection);
  await db.settings.put({ key: "still-writing", value: "yes" });
  expect(await navigator.locks.request(selectionLockName(name), { ifAvailable: true }, lock => !!lock)).toBe(false);
});

test("其他读锁使切换立即失败；成功后旧页面不能重开写事务或持有旧选择", async () => {
  const { name, open, store } = fixture();
  await store.commitSelection(null, fixtureSelection);
  await store.holdSelection(fixtureSelection);
  const oldDb = await open();
  const peer = anotherPage(name);
  await peer.entered;
  await expect(store.commitSelection(fixtureSelection, next)).rejects.toThrow("关闭其他");
  await oldDb.settings.put({ key: "still-writing", value: "yes" });
  await peer.close();
  await store.commitSelection(fixtureSelection, next);
  await expect(oldDb.settings.put({ key: "stale", value: "no" })).rejects.toThrow();
  await expect(store.holdSelection(fixtureSelection)).rejects.toThrow("改变");
  await store.holdSelection(next);
  const newDb = await open();
  await newDb.settings.put({ key: "new", value: "yes" });
  expect(await newDb.settings.get("stale")).toBeUndefined();
  expect(await newDb.settings.get("new")).toEqual({ key: "new", value: "yes" });
});

test("切换期间冻结延迟写，并发提交与陈旧确认都不能覆盖当前选择", async () => {
  const { open, store } = fixture();
  await store.commitSelection(null, fixtureSelection);
  await store.holdSelection(fixtureSelection);
  const db = await open();
  const started = Promise.withResolvers<void>();
  const deferred = Promise.withResolvers<void>();
  const delayed = db.transaction("rw", db.endpoints, async () => {
    await db.endpoints.count();
    started.resolve();
    await Dexie.waitFor(deferred.promise);
    await db.endpoints.add({ id: "late", deviceId: "fixture", endpointId: "fixture", runtimeInstanceId: "fixture", updatedAt: 1 });
  });
  const rejectedWrite = expect(delayed).rejects.toThrow();
  await started.promise;
  const switching = store.commitSelection(fixtureSelection, next);
  const competing = expect(store.commitSelection(fixtureSelection, { ...next, cacheName: "competing" })).rejects.toThrow("关闭其他");
  deferred.resolve();
  await Promise.all([switching, competing, rejectedWrite]);
  // 用独立的只读事务查实际提交结果，不复用刚被中止的 Dexie.waitFor 上下文。
  expect(await Dexie.ignoreTransaction(() => db.endpoints.get("late"))).toBeUndefined();
  await expect(store.commitSelection(fixtureSelection, { ...next, cacheName: "stale" })).rejects.toThrow("改变");
  expect(await store.readSelection()).toEqual(next);
});

test("写事务内复核实际设置行；旧运行时即使仍有本地读锁也不能误写", async () => {
  const { open, store } = fixture();
  await store.commitSelection(null, fixtureSelection);
  await store.holdSelection(fixtureSelection);
  const db = await open();
  // 模拟另一个写入者在规格之外更换记录；仅有进程内标记不足以允许写入。
  await nativeWrite(db, ["settings"], tx => tx.objectStore("settings").put({ key: SELECTION_KEY, value: JSON.stringify(next) }));
  await expect(db.events.clear()).rejects.toThrow();
  expect(await store.readSelection()).toEqual(next);
});
