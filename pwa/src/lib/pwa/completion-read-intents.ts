import type { CompletionRecord } from "@pi-air/protocol/control";
import { encodeBase64 } from "@/lib/pi-air/encoding";
import { getPwaDatabase, type PwaDeviceRecord } from "./db";
import { fromStoredKey } from "./runtime";
import { completionReadIntentPrefix } from "./completion-read-key";

export type CompletionPairing = Pick<PwaDeviceRecord, "id" | "deviceId" | "pairedAt"> & { ownerId: string };
export type CompletionReadTarget = Pick<CompletionRecord, "slot_id" | "session_id" | "result_id" | "revision">;
export type CompletionReadIntent = CompletionReadTarget & Pick<CompletionRecord, "project_id">;

export function readIntent(record: CompletionRecord): CompletionReadIntent {
  const { project_id, slot_id, session_id, result_id, revision } = record;
  return { project_id, slot_id, session_id, result_id, revision };
}

export function matchesIntent(intent: CompletionReadIntent, current: CompletionRecord | undefined): current is CompletionRecord {
  return current?.unread === true && current.project_id === intent.project_id && current.slot_id === intent.slot_id
    && current.session_id === intent.session_id && current.result_id === intent.result_id && current.revision === intent.revision;
}

export type StoredCompletionIntent = { key: string; value: string };
export type CompletionIntentStore = {
  save: (pairing: CompletionPairing, intent: CompletionReadIntent) => Promise<void>;
  load: (pairing: CompletionPairing) => Promise<StoredCompletionIntent[]>;
  remove: (entry: StoredCompletionIntent) => Promise<void>;
};

const prefix = ({ deviceId, ownerId, pairedAt }: CompletionPairing) =>
  `${completionReadIntentPrefix(deviceId)}${encodeURIComponent(ownerId)}:${encodeURIComponent(pairedAt)}:`;

export function parseIntent(entry: StoredCompletionIntent): CompletionReadIntent | null {
  try {
    const intent: CompletionReadIntent = JSON.parse(entry.value);
    if (typeof intent.slot_id === "string" && entry.key.endsWith(`:${intent.slot_id}`)) return intent;
  } catch { /* 损坏的本地键不用于 Host 请求。 */ }
  return null;
}

export const completionIntentStore: CompletionIntentStore = {
  async save(pairing, intent) {
    const db = getPwaDatabase();
    await db.transaction("rw", [db.identities, db.devices, db.settings], async () => {
      const [identity, device] = await Promise.all([db.identities.get("owner"), db.devices.get(pairing.id)]);
      // 与清库、重配事务互斥，延迟中的旧页面不能重建已经删除的意图。
      if (!identity || encodeBase64(fromStoredKey(identity.publicKey), "standard") !== pairing.ownerId
        || device?.deviceId !== pairing.deviceId || device.pairedAt !== pairing.pairedAt) return;
      const key = `${prefix(pairing)}${intent.slot_id}`;
      const previous = await db.settings.get(key);
      const known = previous && parseIntent(previous);
      // 异步保存的旧观察不能覆盖另一个页面已保存的新修订。
      if (known && Number.isSafeInteger(known.revision) && known.revision > intent.revision) return;
      await db.settings.put({ key, value: JSON.stringify(intent) });
    });
  },
  load(pairing) {
    return getPwaDatabase().settings.where("key").startsWith(prefix(pairing)).toArray();
  },
  async remove(entry) {
    const db = getPwaDatabase();
    await db.transaction("rw", db.settings, async () => {
      // 同源的另一个页面可能已看到更新的结果，旧回包不能删掉该意图。
      if ((await db.settings.get(entry.key))?.value === entry.value) await db.settings.delete(entry.key);
    });
  },
};