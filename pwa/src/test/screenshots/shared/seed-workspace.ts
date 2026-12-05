import { setLanguagePreference } from "@/lib/i18n";
import { generateOwnerKeyPair } from "@/lib/pi-deck/crypto";
import { ACTIVE_DEVICE_SETTING, activeEndpointSettingKey } from "@/lib/pwa/active-selection-keys";
import { makePwaDeviceId, openPwaDatabase, RELAY_SETTING } from "@/lib/pwa/db";
import { toStoredKey } from "@/lib/pwa/runtime";
import { APPEARANCE_STORAGE_KEY } from "@/lib/ui/appearance";
import { DEMO_BASE_MS, DEMO_COMPUTER, DEMO_DEVICE_ID, DEMO_ENDPOINT } from "./demo-data";
import { COMPANION_COMPUTER, COMPANION_DEVICE_ID, getRecordingScenario } from "./recording-scenario";

const RECORDING_SEED = "recording_seed";

/** 首次运行只写入合成配对，保留同一录屏上下文在设置页重载后的改动。 */
export async function seedRecordingWorkspace(relayUrl: string): Promise<void> {
  const db = await openPwaDatabase();
  if (await db.settings.get(RECORDING_SEED)) return;
  const identity = await generateOwnerKeyPair();
  const deviceId = makePwaDeviceId(DEMO_DEVICE_ID);
  await db.transaction("rw", db.tables, async () => {
    if (await db.settings.get(RECORDING_SEED)) return;
    await Promise.all(db.tables.map((table) => table.clear()));
    const devices = [{ id: deviceId, deviceId: DEMO_DEVICE_ID, nickname: DEMO_COMPUTER, relayUrl, pairedAt: new Date(DEMO_BASE_MS).toISOString() }];
    if (getRecordingScenario() === "02-workspace") devices.push({ id: makePwaDeviceId(COMPANION_DEVICE_ID), deviceId: COMPANION_DEVICE_ID,
      nickname: COMPANION_COMPUTER, relayUrl, pairedAt: new Date(DEMO_BASE_MS - 1_000).toISOString() });
    await Promise.all([
      db.identities.put({ id: "owner", publicKey: toStoredKey(identity.publicKey), secretKey: toStoredKey(identity.privateKey), createdAt: DEMO_BASE_MS }),
      db.devices.bulkPut(devices),
      db.settings.bulkPut([
        { key: RECORDING_SEED, value: "1" },
        { key: RELAY_SETTING, value: relayUrl },
        { key: ACTIVE_DEVICE_SETTING, value: deviceId },
        { key: activeEndpointSettingKey(deviceId), value: DEMO_ENDPOINT.endpoint_id },
      ]),
    ]);
    localStorage.clear();
    localStorage.setItem(APPEARANCE_STORAGE_KEY, "light");
    setLanguagePreference("zh");
  });
}
