import { decodeSetting, SELECTION_KEY, type Selection } from "../../release/store-record";
import { decodeBase64, encodeBase64 } from "../pi-air/encoding";
import type { PwaDeviceRecord, PwaIdentityRecord } from "./db";
import { requestValue, transact, WORKSPACE_STORES, workspaceDatabase } from "./push-idb";

export type PushRelease = Pick<Selection, "generation" | "pwa"> | null;
export type PushWorkspace = { selection: Selection | "legacy"; ownerId: string | null; devices: ReadonlyMap<string, string> };

export function pushRelease(selection: PushWorkspace["selection"]): PushRelease {
  return selection === "legacy" ? null : { generation: selection.generation, pwa: selection.pwa };
}

export function samePushRelease(a: PushRelease, b: PushRelease): boolean {
  if (a === null || b === null) return a === b;
  return !!a && !!b && a.generation === b.generation && a.pwa === b.pwa;
}

export function isPairedAt(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

function readOwner(owner: PwaIdentityRecord | undefined): string | null {
  if (owner === undefined) return null;
  const key = decodeBase64(owner.publicKey, "url");
  if (owner.id !== "owner" || key.length !== 32 || encodeBase64(key, "url") !== owner.publicKey) throw new Error("push_invalid_workspace");
  return encodeBase64(key, "standard");
}

/** 缺库和空库是已确认的本地删除；其他读取故障向上传播，不把故障当删除。 */
export async function readPushWorkspace(deviceId?: string): Promise<PushWorkspace | null> {
  const db = await workspaceDatabase();
  if (!db) return null;
  try {
    return await transact(db, WORKSPACE_STORES, "readonly", async tx => {
      const devices = tx.objectStore("devices");
      if (devices.keyPath !== "id" || tx.objectStore("identities").keyPath !== "id" || tx.objectStore("settings").keyPath !== "key") {
        throw new Error("push_invalid_workspace");
      }
      const [setting, owner, rows] = await Promise.all([
        requestValue(tx.objectStore("settings").get(SELECTION_KEY)),
        requestValue<PwaIdentityRecord | undefined>(tx.objectStore("identities").get("owner")),
        deviceId === undefined ? requestValue<PwaDeviceRecord[]>(devices.getAll())
          : requestValue<PwaDeviceRecord | undefined>(devices.get(encodeURIComponent(deviceId))).then(row => row ? [row] : []),
      ]);
      const ownerId = readOwner(owner);
      if (!ownerId && rows.length) throw new Error("push_invalid_workspace");
      const pairings = new Map<string, string>();
      for (const row of rows) {
        const key = decodeBase64(row.deviceId, "standard");
        if (row.id !== encodeURIComponent(row.deviceId) || !isPairedAt(row.pairedAt)
          || key.length !== 32 || encodeBase64(key, "standard") !== row.deviceId) throw new Error("push_invalid_workspace");
        pairings.set(row.deviceId, row.pairedAt);
      }
      return { selection: decodeSetting(setting), ownerId, devices: pairings };
    });
  } finally { db.close(); }
}
