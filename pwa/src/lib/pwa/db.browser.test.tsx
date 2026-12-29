import Dexie from "dexie";
import { expect, test } from "vitest";
import {
  clearPwaData,
  makePwaDeviceId,
  makePwaEndpointId,
  openPwaDatabase,
  PwaDatabase,
  removePwaDeviceData,
  savePairedDevice,
  RELAY_SETTING,
  type PwaTimelineEventRecord,
  type PwaTimelineSessionRecord,
} from "./db";
import { ACTIVE_DEVICE_SETTING, activeEndpointSettingKey } from "./active-selection-keys";

const legacyTimelineSchema = "id, [deviceId+endpointId+sessionId+leafId], timestamp, eventId";
const attachmentTimelineSchema = "id, deviceId, [deviceId+endpointId+sessionId], [deviceId+endpointId+sessionId+eventSeq], [deviceId+endpointId+sessionId+timestamp+eventId], [deviceId+endpointId+sessionId+hasPreview+timestamp+eventId], [deviceId+timestamp], timestamp, eventId, [deviceId+endpointId+sessionId+event.payload.data.message_id], [deviceId+endpointId+sessionId+event.payload.data.client_request_id]";

function timelineRecord(deviceId: string): PwaTimelineEventRecord {
  return {
    id: `${deviceId}:endpoint:session:generation:event`,
    deviceId,
    endpointId: "endpoint",
    sessionId: "session",
    leafId: "generation",
    eventId: "event",
    timestamp: 1,
    event: {
      event_id: "event",
      session_id: "session",
      leaf_id: "generation",
      timestamp: 1,
      kind: "custom",
      payload: { notice: true },
      truncated: false,
    },
  };
}

test("re-pairing at the same instant or after a clock rollback advances the persisted pairing stamp", async () => {
  const db = await openPwaDatabase();
  const deviceId = btoa("a".repeat(32));
  const device = { id: makePwaDeviceId(deviceId), deviceId, relayUrl: "ws://127.0.0.1", pairedAt: new Date(1000).toISOString() };
  try {
    await db.devices.put(device);
    await savePairedDevice(device);
    expect((await db.devices.get(device.id))?.pairedAt).toBe(new Date(1001).toISOString());
    await savePairedDevice({ ...device, pairedAt: new Date(900).toISOString() });
    expect((await db.devices.get(device.id))?.pairedAt).toBe(new Date(1002).toISOString());
  } finally { await db.devices.delete(device.id); }
});

test("creates stable device and endpoint keys without room aliases", () => {
  const device = "ER0CaBbQVX";
  expect(makePwaDeviceId(device)).toBe(device);
  expect(makePwaEndpointId(device, "endpoint-a")).not.toBe(makePwaEndpointId(device, "endpoint-b"));
  expect(makePwaEndpointId(device, "endpoint/a")).toBe("ER0CaBbQVX:endpoint%2Fa");
});

test("upgrading v13 indexes existing attachment records in place and preserves pairing and session summaries", async () => {
  const name = `pi-air-v13-upgrade-${Date.now()}`;
  const legacy = new Dexie(name);
  legacy.version(13).stores({
    events: "id, deviceId, [deviceId+endpointId+sessionId], [deviceId+endpointId+sessionId+eventSeq], [deviceId+endpointId+sessionId+timestamp+eventId], [deviceId+endpointId+sessionId+hasPreview+timestamp+eventId], [deviceId+timestamp], timestamp, eventId",
    devices: "id, deviceId, relayUrl, pairedAt", sessions: "id, deviceId, updatedAt",
  });
  const record = timelineRecord("paired");
  const binding = { ...record, event: { ...record.event, payload: { data: { message_id: "msg", client_request_id: "req" } } } };
  const device = { id: "paired", deviceId: "paired", pairedAt: 123 };
  const summary = { id: "saved", deviceId: "paired", eventCount: 1, preview: "Saved conversation", branchCheckpoint: { eventSeq: 1, eventId: "event" } };
  await legacy.open();
  await legacy.table("events").put(binding);
  await legacy.table("devices").put(device);
  await legacy.table("sessions").put(summary);
  legacy.close();
  const upgraded = new PwaDatabase(name);
  try {
    await upgraded.open();
    expect(await upgraded.devices.get("paired")).toEqual(device);
    expect(await upgraded.sessions.get("saved")).toEqual(summary);
    for (const [field, key] of [["message_id", "msg"], ["client_request_id", "req"]] as const) {
      const index = `[deviceId+endpointId+sessionId+event.payload.data.${field}]`;
      expect(await upgraded.events.where(index).equals(["paired", "endpoint", "session", key]).toArray()).toEqual([binding]);
    }
  } finally { upgraded.close(); await Dexie.delete(name); }
});

test("v16 adds original file stores without changing v15 pairing, history or cache guards", async () => {
  const name = `pi-air-v15-upgrade-${Date.now()}`;
  const legacy = new Dexie(name);
  legacy.version(15).stores({
    devices: "id, deviceId, relayUrl, pairedAt",
    events: attachmentTimelineSchema,
    sessions: "id, deviceId, updatedAt",
    cacheGuards: "pageId",
  });
  const device = { id: "paired", deviceId: "paired", pairedAt: "2026-09-01", relayUrl: "ws://127.0.0.1:9" };
  const summary = { id: "paired:endpoint:session", deviceId: "paired", eventCount: 1, preview: "Kept preview", previewEventId: "event" };
  const record = timelineRecord(device.id);
  const preview = { ...record, id: `${summary.id}:event`, event: { ...record.event, payload: summary.preview }, hasPreview: 1 };
  const guard = { pageId: "page", keys: [summary.id] };
  await legacy.open();
  await legacy.table("devices").put(device);
  await legacy.table("events").put(preview);
  await legacy.table("sessions").put(summary);
  await legacy.table("cacheGuards").put(guard);
  legacy.close();
  const upgraded = new PwaDatabase(name);
  try {
    await upgraded.open();
    expect(upgraded.verno).toBe(17);
    expect(await upgraded.devices.get(device.id)).toEqual(device);
    expect(await upgraded.sessions.get(summary.id)).toEqual(summary);
    expect(await upgraded.cacheGuards.get(guard.pageId)).toEqual(guard);
    expect(await upgraded.originals.count()).toBe(0);
    expect(await upgraded.originalBlobs.count()).toBe(0);
  } finally { upgraded.close(); await Dexie.delete(name); }
});

test("v17 清除 v16 错误原文和无来源预览，保留正式事件、普通预览、首条用户消息与配对", async () => {
  const name = `pi-air-v16-upgrade-${crypto.randomUUID()}`;
  const legacy = new Dexie(name);
  legacy.version(16).stores({
    identities: "id, publicKey", devices: "id, deviceId, relayUrl, pairedAt",
    endpoints: "id, deviceId, [deviceId+endpointId], endpointId, updatedAt",
    projects: "id, deviceId, [deviceId+project_id]",
    slots: "id, deviceId, [deviceId+slot_id], [deviceId+session_id]",
    events: attachmentTimelineSchema,
    sessions: "id, deviceId, updatedAt", cacheGuards: "pageId", toolDetails: "id, deviceId, usedAt",
    originals: "id, deviceId, usedAt", originalBlobs: "id, deviceId", settings: "key",
  });
  const device = { id: "paired", deviceId: "paired", pairedAt: "2026-09-01", relayUrl: "ws://127.0.0.1:9" };
  const firstPreview = "A normal first user message";
  const raw = "Bearer SYNTHETIC_SECRET /Users/fixture/debug.ts [unsafe](https://fixture.test/raw)";
  const eventBase = {
    deviceId: device.deviceId, endpointId: "slot/a", sessionId: "session", leafId: "leaf",
    groupId: "group", timestamp: 1, eventSeq: 1, hasPreview: 1,
  };
  const timelineIdentity = { event_id: "prompt", session_id: eventBase.sessionId, leaf_id: eventBase.leafId, group_id: eventBase.groupId, timestamp: 1, event_seq: 1 };
  const scopeId = "paired:slot%2Fa:session";
  const prompt = {
    ...eventBase, id: `${scopeId}:prompt`, eventId: "prompt",
    event: { ...timelineIdentity, kind: "user", message_id: "prompt", origin: "extension", delivery: "normal", status: "committed", blocks: [{ type: "text", text: firstPreview }] },
  };
  const error = {
    ...eventBase, id: `${scopeId}:error%3A1`, eventId: "error:1", timestamp: 2, eventSeq: 2,
    event: { ...timelineIdentity, event_id: "error:1", timestamp: 2, event_seq: 2, kind: "provider_error" },
  };
  const normal = { ...prompt, id: "paired:slot%2Fa:normal:prompt", sessionId: "normal", event: { ...prompt.event, session_id: "normal" } };
  const orphan = {
    ...eventBase, id: "paired:slot%2Fa:orphan:run-end", sessionId: "orphan", eventId: "run-end", hasPreview: undefined,
    event: { ...timelineIdentity, event_id: "run-end", session_id: "orphan", kind: "run_end", status: "error" },
  };
  const summary: PwaTimelineSessionRecord = {
    id: scopeId, deviceId: eventBase.deviceId, endpointId: eventBase.endpointId, sessionId: eventBase.sessionId, leafId: eventBase.leafId,
    startedAt: 1, updatedAt: 2, name: "Kept name", eventCount: 2, preview: raw, previewEventId: error.eventId,
    firstEventId: prompt.eventId, lastEventId: error.eventId, firstUserPreview: firstPreview, firstUserPreviewState: { throughSeq: 1, settled: true },
    cacheEventBytes: 1_000, cacheGeneration: "keep-generation", lastAccessedAt: 123,
    branchCheckpoint: { eventSeq: 2, eventId: error.eventId },
  };
  const normalSummary = {
    ...summary, id: "paired:slot%2Fa:normal", sessionId: "normal", eventCount: 1, updatedAt: 1,
    lastEventId: prompt.eventId, preview: firstPreview, previewEventId: prompt.eventId, branchCheckpoint: undefined,
  };
  const orphanSummary = {
    ...normalSummary, id: "paired:slot%2Fa:orphan", sessionId: "orphan", preview: raw, previewEventId: undefined,
    firstEventId: orphan.eventId, lastEventId: orphan.eventId, firstUserPreview: undefined, firstUserPreviewState: undefined,
  };
  await legacy.open();
  await legacy.table("events").bulkPut([prompt, { ...error, event: { ...error.event, message: raw } }, normal, orphan]);
  await legacy.table("sessions").bulkPut([summary, normalSummary, orphanSummary]);
  await legacy.table("devices").put(device);
  legacy.close();

  const upgraded = new PwaDatabase(name);
  try {
    await upgraded.open();
    expect(upgraded.verno).toBe(17);
    expect(await upgraded.events.count()).toBe(4);
    expect(await upgraded.events.bulkGet([error.id, prompt.id, normal.id, orphan.id])).toEqual([error, prompt, normal, orphan]);
    expect(await upgraded.events.where("[deviceId+endpointId+sessionId+eventSeq]").equals(["paired", "slot/a", "session", 2]).first()).toEqual(error);
    expect(await upgraded.sessions.get(summary.id)).toEqual({ ...summary, preview: "模型服务错误", cacheEventBytes: undefined });
    expect(await upgraded.sessions.get(normalSummary.id)).toEqual(normalSummary);
    expect(await upgraded.sessions.get(orphanSummary.id)).toEqual({ ...orphanSummary, preview: "Saved conversation" });
    expect(JSON.stringify([await upgraded.events.toArray(), await upgraded.sessions.toArray()])).not.toContain("SYNTHETIC_SECRET");
    expect(await upgraded.devices.get(device.id)).toEqual(device);
  } finally { upgraded.close(); await Dexie.delete(name); }
});

test("upgrades v7 timeline records with the v8 device indexes intact", async () => {
  const databaseName = `pi-air-v7-upgrade-${Date.now()}`;
  const legacy = new Dexie(databaseName);
  legacy.version(7).stores({
    identities: "id, publicKey",
    devices: "id, deviceId, relayUrl, pairedAt",
    endpoints: "id, deviceId, [deviceId+endpointId], endpointId, updatedAt",
    events: legacyTimelineSchema,
    settings: "key",
  });
  await legacy.open();
  await legacy.table<PwaTimelineEventRecord, string>("events").put(timelineRecord("legacy-device"));
  legacy.close();

  const upgraded = new PwaDatabase(databaseName);
  try {
    await upgraded.open();
    expect(await upgraded.events.where("deviceId").equals("legacy-device").count()).toBe(1);
    expect((await upgraded.events.toArray())[0]?.id).toBe("legacy-device:endpoint:session:event");
    expect(await upgraded.events.where("[deviceId+timestamp]").equals(["legacy-device", 1]).count()).toBe(1);
    expect(await upgraded.sessions.count()).toBe(1);
    expect(await upgraded.sessions.toArray()).toEqual([
      expect.objectContaining({
        deviceId: "legacy-device",
        endpointId: "endpoint",
        sessionId: "session",
        eventCount: 1,
        firstEventId: "event",
        lastEventId: "event",
      }),
    ]);
  } finally {
    upgraded.close();
    await Dexie.delete(databaseName);
  }
});

test("upgrades v10 events with sequence and summary indexes", async () => {
  const databaseName = `pi-air-v10-upgrade-${Date.now()}`;
  const legacy = new Dexie(databaseName);
  legacy.version(10).stores({
    events: "id, deviceId, [deviceId+endpointId+sessionId], [deviceId+timestamp], timestamp, eventId",
    sessions: "id, deviceId, updatedAt",
  });
  await legacy.open();
  const event = {
    ...timelineRecord("legacy-device"),
    id: "legacy-device:endpoint:session:event",
    eventSeq: undefined,
    event: {
      event_id: "event",
      event_seq: 7,
      session_id: "session",
      leaf_id: "generation",
      group_id: "group",
      timestamp: 1,
      kind: "user" as const,
      message_id: "message",
      blocks: [{ type: "text" as const, text: "Migrated preview" }],
      origin: "extension" as const,
      delivery: "normal" as const,
      status: "committed" as const,
    },
  };
  await legacy.table<PwaTimelineEventRecord, string>("events").put(event);
  await legacy.table("sessions").put({
    id: "legacy-device:endpoint:session",
    deviceId: "legacy-device",
    endpointId: "endpoint",
    sessionId: "session",
    leafId: "generation",
    name: "Kept title",
    startedAt: 99,
    updatedAt: 99,
    eventCount: 99,
    preview: "stale",
  });
  legacy.close();

  const upgraded = new PwaDatabase(databaseName);
  try {
    await upgraded.open();
    expect(await upgraded.events.where("[deviceId+endpointId+sessionId+eventSeq]").equals(["legacy-device", "endpoint", "session", 7]).count()).toBe(1);
    expect(await upgraded.events.toArray()).toEqual([expect.objectContaining({ eventSeq: 7, hasPreview: 1 })]);
    expect(await upgraded.sessions.get("legacy-device:endpoint:session")).toMatchObject({
      name: "Kept title",
      startedAt: 1,
      updatedAt: 1,
      eventCount: 1,
      preview: "Migrated preview",
      previewEventId: "event",
      firstEventId: "event",
      lastEventId: "event",
    });
  } finally {
    upgraded.close();
    await Dexie.delete(databaseName);
  }
});

test("rejects conflicting v10 projections without deleting the legacy data", async () => {
  const databaseName = `pi-air-v10-conflict-upgrade-${Date.now()}`;
  const schema = {
    events: "id, deviceId, [deviceId+endpointId+sessionId], [deviceId+timestamp], timestamp, eventId",
    sessions: "id, deviceId, updatedAt",
  };
  const legacy = new Dexie(databaseName);
  legacy.version(10).stores(schema);
  await legacy.open();
  const legacyEvent = (eventId: string, leafId: string) => ({
    ...timelineRecord("legacy-device"),
    id: `legacy-device:endpoint:conflict:${leafId}:${eventId}`,
    sessionId: "conflict",
    leafId,
    eventId,
    event: {
      event_id: eventId,
      event_seq: 1,
      session_id: "conflict",
      leaf_id: leafId,
      timestamp: 1,
      kind: "custom" as const,
      payload: { notice: true },
      truncated: false,
    },
  });
  const legacyEvents = [
    legacyEvent("branch-a", "leaf-a"),
    legacyEvent("branch-b", "leaf-b"),
  ];
  const legacySession = {
    id: "legacy-device:endpoint:conflict",
    deviceId: "legacy-device",
    endpointId: "endpoint",
    sessionId: "conflict",
    leafId: "leaf-b",
    name: "Preserved title",
    startedAt: 1,
    updatedAt: 1,
    eventCount: 2,
    preview: "mixed branches",
  };
  await legacy.table<PwaTimelineEventRecord, string>("events").bulkPut(legacyEvents);
  await legacy.table("sessions").put(legacySession);
  legacy.close();

  const upgraded = new PwaDatabase(databaseName);
  await expect(upgraded.open()).rejects.toThrow("conflicting sequence identities");
  upgraded.close();

  const preserved = new Dexie(databaseName);
  preserved.version(10).stores(schema);
  try {
    await preserved.open();
    expect(await preserved.table("events").orderBy("id").toArray()).toEqual(
      [...legacyEvents].sort((left, right) => left.id.localeCompare(right.id)),
    );
    expect(await preserved.table("sessions").get(legacySession.id)).toEqual(legacySession);
  } finally {
    preserved.close();
    await Dexie.delete(databaseName);
  }
});

test("clears a stale preview when v11 migration has no previewable event", async () => {
  const databaseName = `pi-air-v10-preview-upgrade-${Date.now()}`;
  const legacy = new Dexie(databaseName);
  legacy.version(10).stores({
    events: "id, deviceId, [deviceId+endpointId+sessionId], [deviceId+timestamp], timestamp, eventId",
    sessions: "id, deviceId, updatedAt",
  });
  await legacy.open();
  await legacy.table<PwaTimelineEventRecord, string>("events").put({
    ...timelineRecord("legacy-device"),
    id: "legacy-device:endpoint:no-preview:leaf:custom",
    sessionId: "no-preview",
    leafId: "leaf",
    eventId: "custom",
    event: {
      event_id: "custom",
      event_seq: 2,
      session_id: "no-preview",
      leaf_id: "leaf",
      timestamp: 2,
      kind: "custom",
      payload: { notice: true },
      truncated: false,
    },
  });
  await legacy.table("sessions").put({
    id: "legacy-device:endpoint:no-preview",
    deviceId: "legacy-device",
    endpointId: "endpoint",
    sessionId: "no-preview",
    leafId: "leaf",
    startedAt: 1,
    updatedAt: 1,
    eventCount: 1,
    preview: "deleted branch text",
    previewEventId: "deleted",
  });
  legacy.close();

  const upgraded = new PwaDatabase(databaseName);
  try {
    await upgraded.open();
    expect(await upgraded.sessions.get("legacy-device:endpoint:no-preview")).toEqual(expect.objectContaining({
      eventCount: 1,
      preview: "Saved conversation",
      firstEventId: "custom",
      lastEventId: "custom",
    }));
    expect((await upgraded.sessions.get("legacy-device:endpoint:no-preview"))?.previewEventId).toBeUndefined();
  } finally {
    upgraded.close();
    await Dexie.delete(databaseName);
  }
});


test("removing a pairing deletes only that computer's history", async () => {
  const database = await openPwaDatabase();
  await database.transaction("rw", [database.devices, database.events, database.sessions, database.settings], async () => {
    await Promise.all([database.devices.clear(), database.events.clear(), database.sessions.clear(), database.settings.clear()]);
    await database.devices.bulkPut([
      { id: makePwaDeviceId("first"), deviceId: "first", relayUrl: "https://relay.example.test", pairedAt: "2026-09-01T00:00:00.000Z" },
      { id: makePwaDeviceId("second"), deviceId: "second", relayUrl: "https://relay.example.test", pairedAt: "2026-09-02T00:00:00.000Z" },
    ]);
    await database.events.bulkPut([timelineRecord("first"), timelineRecord("second")]);
    await database.sessions.bulkPut(["first", "second"].map((deviceId) => ({
      id: `${deviceId}:endpoint:session`, deviceId, endpointId: "endpoint", sessionId: "session", leafId: "generation", name: `${deviceId} session`, startedAt: 1, updatedAt: 1, eventCount: 1, preview: "event",
    })));
  });

  const groupKey = (device: string) => `project-quota:${encodeURIComponent(device)}:paired:project:group`;
  await database.settings.bulkPut(['first', 'first:second'].map(device => ({ key: groupKey(device), value: 'quota' })));
  await removePwaDeviceData("first", makePwaDeviceId("first"));
  expect(await database.settings.get(groupKey('first'))).toBeUndefined();
  expect(await database.settings.get(groupKey('first:second'))).toBeDefined();

  expect(await database.events.where("deviceId").equals("first").count()).toBe(0);
  expect(await database.events.where("deviceId").equals("second").count()).toBe(1);
  expect(await database.sessions.where("deviceId").equals("first").count()).toBe(0);
  expect(await database.sessions.where("deviceId").equals("second").count()).toBe(1);

  const relay = { key: RELAY_SETTING, value: "https://saved-relay.example.test" };
  await database.settings.bulkPut([
    relay,
    { key: ACTIVE_DEVICE_SETTING, value: makePwaDeviceId("second") },
    ...["first", "second"].map(id => ({ key: activeEndpointSettingKey(makePwaDeviceId(id)), value: "endpoint" })),
  ]);
  try {
    await clearPwaData();
    expect(await database.settings.toArray()).toEqual([relay]);
    expect(await database.devices.count()).toBe(0);
    expect(await database.sessions.count()).toBe(0);
    expect(await database.events.count()).toBe(0);
  } finally {
    await database.settings.delete(RELAY_SETTING);
  }
});
