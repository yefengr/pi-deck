import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

// 冻结的 RC.2 v17 浏览器夹具。不能用新版构造器创建，否则改坏物理结构也会测成通过。
const EVENTS = ["deviceId", "[deviceId+endpointId+sessionId]", "[deviceId+endpointId+sessionId+eventSeq]",
  "[deviceId+endpointId+sessionId+timestamp+eventId]", "[deviceId+endpointId+sessionId+hasPreview+timestamp+eventId]",
  "[deviceId+timestamp]", "timestamp", "eventId", "[deviceId+endpointId+sessionId+event.payload.data.message_id]",
  "[deviceId+endpointId+sessionId+event.payload.data.client_request_id]"];
const SCHEMA = {
  identities: ["id", "publicKey"], devices: ["id", "deviceId", "relayUrl", "pairedAt"],
  settings: ["key"], endpoints: ["id", "deviceId", "[deviceId+endpointId]", "endpointId", "updatedAt"],
  events: ["id", ...EVENTS], sessions: ["id", "deviceId", "updatedAt"], cacheGuards: ["pageId"],
  projects: ["id", "deviceId", "[deviceId+project_id]"], slots: ["id", "deviceId", "[deviceId+slot_id]", "[deviceId+session_id]"],
  originals: ["id", "deviceId", "usedAt"], originalBlobs: ["id", "deviceId"], toolDetails: ["id", "deviceId", "usedAt"],
};
const CACHE_STORES = Object.keys(SCHEMA).filter(name => !["identities", "devices", "settings"].includes(name));
const CACHE_KEYS = ["project-model:smoke", "project-quota:smoke", "workspace_session"];
const SELECTION_KEY = "air.release.selection";

function pairing(relayUrl) {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  const other = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" });
  const deviceId = Buffer.from(other.x, "base64url").toString("base64");
  return {
    owner: { id: "owner", publicKey: key.x, secretKey: key.d, createdAt: 123 },
    device: { id: encodeURIComponent(deviceId), deviceId, relayUrl, pairedAt: "2026-01-01T00:00:00.000Z", nickname: "原配对电脑" },
  };
}

export async function seedLegacy(page, relayUrl) {
  const pair = pairing(relayUrl);
  await page.evaluate(async ({ schema, pair, relayUrl }) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("pi-air", 170);
      req.onupgradeneeded = () => {
        for (const [name, [keyPath, ...indexes]] of Object.entries(schema)) {
          const store = req.result.createObjectStore(name, { keyPath });
          for (const key of indexes) store.createIndex(key, key.startsWith("[") ? key.slice(1, -1).split("+") : key);
        }
      };
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
    });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(["identities", "devices", "settings"], "readwrite");
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
        tx.objectStore("identities").add(pair.owner);
        tx.objectStore("devices").add(pair.device);
        tx.objectStore("settings").add({ key: "relay_url", value: relayUrl });
        tx.objectStore("settings").add({ key: "smoke.pending-operation", value: "keep" });
      });
    } finally { db.close(); }
    localStorage.setItem("pi-air-drafts", JSON.stringify({ '["new-session"]': { text: "原草稿", at: Date.now() } }));
  }, { schema: SCHEMA, pair, relayUrl });
  await seedCaches(page);
  return pair;
}

export async function seedCaches(page) {
  await page.evaluate(async ({ cacheStores, cacheKeys }) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("pi-air");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction([...cacheStores, "settings"], "readwrite");
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
        for (const name of cacheStores) {
          tx.objectStore(name).put(name === "cacheGuards" ? { pageId: "smoke", keys: [] } : { id: "smoke" });
        }
        for (const key of cacheKeys) tx.objectStore("settings").put({ key, value: "clear" });
      });
    } finally { db.close(); }
  }, { cacheStores: CACHE_STORES, cacheKeys: CACHE_KEYS });
}

export async function storageSnapshot(page) {
  return page.evaluate(async ({ cacheStores, cacheKeys, selectionKey }) => {
    const request = req => new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const db = await request(indexedDB.open("pi-air"));
    try {
      const tx = db.transaction([...cacheStores, "identities", "devices", "settings"]);
      const setting = async key => (await request(tx.objectStore("settings").get(key)))?.value ?? null;
      const rows = await Promise.all(cacheStores.map(name => request(tx.objectStore(name).get("smoke"))));
      return {
        version: db.version,
        pairing: { owner: await request(tx.objectStore("identities").get("owner")), device: (await request(tx.objectStore("devices").getAll()))[0] },
        selection: JSON.parse(await setting(selectionKey)),
        cacheRows: rows.filter(Boolean).length,
        cacheKeys: (await Promise.all(cacheKeys.map(setting))).filter(Boolean).length,
        draft: JSON.parse(localStorage.getItem("pi-air-drafts"))?.['["new-session"]']?.text ?? null,
        relayUrl: await setting("relay_url"),
        pending: await setting("smoke.pending-operation"),
      };
    } finally { db.close(); }
  }, { cacheStores: CACHE_STORES, cacheKeys: CACHE_KEYS, selectionKey: SELECTION_KEY });
}

export function expectCaches(storage, present) {
  assert.equal(storage.cacheRows, present ? CACHE_STORES.length : 0, "仅匹配夹具种入的业务缓存行");
  assert.equal(storage.cacheKeys, present ? CACHE_KEYS.length : 0, "业务缓存设置未按格式清理");
}

export function expectPairing(storage, pair, relayUrl) {
  // 避免断言输出里带密钥，即使这里只使用临时生成的身份。
  for (const [key, value] of Object.entries(pair.owner)) assert(storage.pairing.owner?.[key] === value, `Owner ${key} 已改变`);
  assert.deepEqual(storage.pairing.device, pair.device);
  assert.equal(storage.version, 170);
  assert.equal(storage.relayUrl, relayUrl);
  assert.equal(storage.draft, "原草稿");
  assert.equal(storage.pending, "keep");
}