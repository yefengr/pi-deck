import { expect, test } from "vitest";
import { encodeBase64 } from "@/lib/pi-air/encoding";
import { completionIntentStore, parseIntent, type CompletionReadIntent } from "./completion-read-intents";
import { completionReadIntentPrefix } from "./completion-read-key";
import { openPwaDatabase } from "./db";

const publicKey = new Uint8Array(32).fill(137);
const ownerId = encodeBase64(publicKey, "standard");
const pairing = { ownerId, id: "completion-test-pairing", deviceId: "completion-test-device", pairedAt: "2026-01-01T00:00:00Z" };
const intent: CompletionReadIntent = { slot_id: "test-slot", project_id: "test-project", session_id: "test-session", result_id: "test-result", revision: 1 };

async function fixture(run: (db: Awaited<ReturnType<typeof openPwaDatabase>>) => Promise<void>) {
  const db = await openPwaDatabase();
  const previous = await db.identities.get("owner");
  await db.identities.put({ id: "owner", publicKey: encodeBase64(publicKey, "url"), secretKey: "fixture-only", createdAt: 0 });
  await db.devices.put({ ...pairing, relayUrl: "ws://127.0.0.1" });
  try {
    await run(db);
  } finally {
    await db.transaction("rw", [db.settings, db.devices, db.identities], async () => {
      await db.settings.where("key").startsWith(completionReadIntentPrefix(pairing.deviceId)).delete();
      await db.devices.delete(pairing.id);
      if (previous) await db.identities.put(previous);
      else await db.identities.delete("owner");
    });
  }
}

test("the real store isolates pairing generations and old asynchronous writes or deletions cannot replace a newer intention", async () => {
  await fixture(async () => {
    await completionIntentStore.save(pairing, intent);
    const [older] = await completionIntentStore.load(pairing);
    expect(parseIntent(older!)).toEqual(intent);
    const latest = { ...intent, result_id: "new-result", revision: 2 };
    await completionIntentStore.save(pairing, latest);
    await completionIntentStore.save(pairing, intent);
    await completionIntentStore.remove(older!);
    expect((await completionIntentStore.load(pairing)).map(parseIntent)).toEqual([latest]);
    expect(await completionIntentStore.load({ ...pairing, pairedAt: "2026-01-02T00:00:00Z" })).toEqual([]);
    expect(await completionIntentStore.load({ ...pairing, ownerId: "not-the-local-owner" })).toEqual([]);
  });
});

test("a delayed page cannot recreate completion intentions after local device cleanup or pairing replacement", async () => {
  await fixture(async db => {
    await completionIntentStore.save(pairing, intent);
    await db.transaction("rw", [db.settings, db.devices], async () => {
      await db.settings.where("key").startsWith(completionReadIntentPrefix(pairing.deviceId)).delete();
      await db.devices.delete(pairing.id);
    });
    await completionIntentStore.save(pairing, intent);
    expect(await completionIntentStore.load(pairing)).toEqual([]);

    const replacement = { ...pairing, pairedAt: "2026-01-02T00:00:00Z" };
    await db.devices.put({ ...replacement, relayUrl: "ws://127.0.0.1" });
    await completionIntentStore.save(pairing, intent);
    await completionIntentStore.save({ ...replacement, ownerId: "another-owner" }, intent);
    expect(await db.settings.where("key").startsWith(completionReadIntentPrefix(pairing.deviceId)).count()).toBe(0);
    await completionIntentStore.save(replacement, intent);
    expect((await completionIntentStore.load(replacement)).map(parseIntent)).toEqual([intent]);
  });
});
