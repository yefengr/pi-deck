import type { CompletionPage, CompletionRecord } from "@pi-air/protocol/control";
import { ControlResponseError, type ControlClient } from "../control/control-client";
import { workspaceSessionKey } from "./active-selection-keys";
import { matchesIntent, parseIntent, readIntent, type CompletionPairing, type CompletionIntentStore, type CompletionReadIntent } from "./completion-read-intents";
import type { PwaDeviceRecord } from "./db";
import { PageActivityReporter, type PageActivity } from "./page-activity";
import type { UnifiedSession } from "./unified-sessions";

type CompletionClient = Pick<ControlClient, "pageActivity" | "listCompletions" | "readCompletion" | "onCompletionsChanged">;
export type CompletionSelection = { deviceId: string; slotId: string; sessionId: string };
export type BackgroundCompletionInput = { ownerId: string | null; devices: readonly PwaDeviceRecord[]; sessions: readonly UnifiedSession[] };
export type BackgroundCompletionNoticeSets = { completedSessionKeys: ReadonlySet<string>; completedDeviceIds: ReadonlySet<string> };
export type CompletionSnapshot = BackgroundCompletionNoticeSets & { records: ReadonlyMap<string, CompletionRecord> };

type Connection = {
  client: CompletionClient;
  unsubscribe: () => void;
  reporter: PageActivityReporter;
  revision: number;
  observed: number;
  denied: boolean;
  refresh: boolean;
  flush: boolean;
  busy: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

const REFRESH_COALESCE_MS = 100;
const MAX_COMPLETION_PAGES = 1024;
const activitySequences = new WeakMap<CompletionClient, { last: number }>();
const EMPTY_SNAPSHOT: CompletionSnapshot = { records: new Map(), completedSessionKeys: new Set(), completedDeviceIds: new Set() };

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every(key => b.has(key));
}

function changedRecord(a: CompletionRecord | undefined, b: CompletionRecord): boolean {
  return !a || a.revision !== b.revision || a.result_id !== b.result_id || a.unread !== b.unread
    || a.project_id !== b.project_id || a.session_id !== b.session_id;
}

type KnownSlot = { session_id: string; project_id: string };

class DeviceCompletions {
  records = new Map<string, CompletionRecord>();
  slots = new Map<string, KnownSlot>();
  discovery = "";

  updateSlots(current: Map<string, KnownSlot>) {
    // 已明确换归属的旧槽不能在掉线后因为清单不可用而重新投影。
    for (const slot of this.records.keys()) {
      const known = this.slots.get(slot);
      if (known && !current.has(slot)) current.set(slot, known);
    }
    this.slots = current;
  }
  private connection?: Connection;
  private closed = false;
  private readonly pending = new Map<string, CompletionReadIntent>();

  constructor(readonly pairing: CompletionPairing, private readonly intents: CompletionIntentStore,
    private readonly publish: () => void, private readonly currentClient: () => CompletionClient | null,
    private readonly activity: () => PageActivity) {}

  private current(connection: Connection): boolean {
    return !this.closed && !connection.denied && this.connection === connection && this.currentClient() === connection.client;
  }

  connect() {
    const client = this.currentClient();
    if (client === (this.connection?.client ?? null)) return;
    this.detach();
    if (!client) return;
    const sequence = activitySequences.get(client) ?? { last: 0 };
    activitySequences.set(client, sequence);
    const connection: Connection = {
      client, revision: -1, observed: -1, denied: false, refresh: true, flush: false, busy: false,
      unsubscribe: () => {}, reporter: new PageActivityReporter(request => client.pageActivity(request), this.activity,
        revision => this.checkRevision(connection, revision, true), sequence),
    };
    this.connection = connection;
    connection.unsubscribe = client.onCompletionsChanged(revision => this.checkRevision(connection, revision));
    connection.reporter.report();
    this.schedule(connection);
  }

  private detach(release = false) {
    const connection = this.connection;
    if (!connection) return;
    this.connection = undefined;
    clearTimeout(connection.timer);
    connection.unsubscribe();
    connection.reporter.close(release);
  }

  close(release = false) {
    this.closed = true;
    this.detach(release);
  }

  report() {
    if (this.connection && this.current(this.connection)) this.connection.reporter.report();
  }

  refresh() {
    const connection = this.connection;
    if (!connection || !this.current(connection)) return;
    connection.refresh = true;
    this.schedule(connection);
  }

  private checkRevision(connection: Connection, revision: number, activity = false) {
    if (!this.current(connection) || revision < connection.observed) return;
    connection.observed = revision;
    if (revision > connection.revision) this.refresh();
    else if (activity && this.pending.size) {
      connection.flush = true;
      this.schedule(connection);
    }
  }

  acknowledge(record: CompletionRecord) {
    const intent = readIntent(record);
    if (this.closed || this.connection?.denied || !matchesIntent(intent, this.records.get(intent.slot_id))) return;
    const pending = this.pending.get(intent.slot_id);
    if (pending && matchesIntent(pending, record)) return;
    this.pending.set(intent.slot_id, intent);
    void this.intents.save(this.pairing, intent).catch(() => { /* 仍保留本页面内的重连意图。 */ }).then(() => {
      const connection = this.connection;
      if (!connection || !this.current(connection)) return;
      connection.flush = true;
      this.schedule(connection);
    });
  }

  private schedule(connection: Connection) {
    if (!this.current(connection) || connection.busy || connection.timer !== undefined) return;
    connection.timer = setTimeout(() => {
      connection.timer = undefined;
      if (this.current(connection)) void this.run(connection);
    }, REFRESH_COALESCE_MS);
  }

  private async run(connection: Connection) {
    connection.busy = true;
    try {
      const refresh = connection.refresh;
      connection.refresh = connection.flush = false;
      if (refresh && !await this.list(connection)) return;
      if (connection.revision < connection.observed || connection.revision < 0) {
        // 写入前必须取得这一控制代的可核验快照，不能重放离线旧修订。
        if (!refresh) connection.refresh = true;
        return;
      }
      await this.flush(connection);
    } catch (reason) {
      if (this.current(connection) && reason instanceof ControlResponseError && reason.code === "unauthorized") {
        connection.denied = true;
        connection.reporter.close();
        this.pending.clear();
        this.records.clear();
        this.publish();
      }
      // 其他请求失败时保留 Host 最后一次确认，不猜已读；恢复、续约或新事件再次核对。
    } finally {
      connection.busy = false;
      if (connection.refresh || connection.flush) this.schedule(connection);
    }
  }

  private async list(connection: Connection): Promise<boolean> {
    let cursor: string | undefined;
    let revision: number | undefined;
    const records = new Map<string, CompletionRecord>();
    for (let i = 0; i < MAX_COMPLETION_PAGES; i++) {
      const page = await connection.client.listCompletions(cursor ? { cursor } : undefined);
      if (!this.current(connection)) return false;
      if (page.revision < Math.max(connection.revision, connection.observed)) return false;
      if (revision !== undefined && page.revision !== revision) {
        connection.refresh = true;
        return false;
      }
      revision = page.revision;
      for (const item of page.items) {
        if (item.revision > revision || records.has(item.slot_id) || cursor !== undefined && item.slot_id <= cursor) return false;
        records.set(item.slot_id, item);
      }
      if (page.next_cursor === undefined) {
        connection.observed = connection.revision = revision;
        // 分页全部核实后才替换；上一页的缺项或旧代回包不能单独把新蓝点清掉。
        if (records.size !== this.records.size || [...records].some(([id, row]) => changedRecord(this.records.get(id), row))) {
          this.records = records;
          this.publish();
        }
        return true;
      }
      if (cursor !== undefined && page.next_cursor <= cursor) return false;
      cursor = page.next_cursor;
    }
    return false;
  }

  private matches(intent: CompletionReadIntent): boolean {
    const known = this.slots.get(intent.slot_id);
    return (!known || known.session_id === intent.session_id && known.project_id === intent.project_id)
      && matchesIntent(intent, this.records.get(intent.slot_id));
  }

  private async flush(connection: Connection) {
    const stored = await this.intents.load(this.pairing).catch(() => []);
    for (const entry of stored) {
      if (!this.current(connection) || connection.refresh) return;
      const intent = parseIntent(entry);
      if (intent && this.matches(intent)) {
        // 重载后首次提交可能遇到瞬时失败；记录待重试，使同修订的心跳也能推进它。
        if (!this.pending.has(intent.slot_id)) this.pending.set(intent.slot_id, intent);
        if (!await this.sendRead(connection, intent)) return;
      }
      await this.intents.remove(entry).catch(() => {});
    }
    for (const [slot, intent] of new Map(this.pending)) {
      if (!this.current(connection) || connection.refresh) return;
      if (this.matches(intent) && !await this.sendRead(connection, intent)) return;
      if (this.pending.get(slot) === intent) this.pending.delete(slot);
    }
  }

  private async sendRead(connection: Connection, { project_id, ...target }: CompletionReadIntent) {
    const page: CompletionPage = await connection.client.readCompletion(target);
    if (!this.current(connection)) return false;
    if (page.revision < Math.max(connection.revision, connection.observed)) {
      if (connection.observed > connection.revision) connection.refresh = true;
      return false;
    }
    const record = page.items[0];
    if (page.items.length > 1 || record && (record.slot_id !== target.slot_id || record.session_id !== target.session_id
      || record.project_id !== project_id || record.revision > page.revision || record.revision < target.revision)) return false;
    if (matchesIntent({ project_id, ...target }, record)) return false;
    if (!record) this.records.delete(target.slot_id);
    else this.records.set(target.slot_id, record);
    this.publish();
    // 定向回包只覆盖目标这行；其他修订仍靠一次完整刷新收敛。
    if (page.revision > connection.revision) this.checkRevision(connection, page.revision);
    return true;
  }
}

/** 蓝点只投影 Host 确认的最新记录，发现和实时事件都只是复核触发器。 */
export class BackgroundCompletionNotices {
  private readonly devices = new Map<string, DeviceCompletions>();
  private readonly listeners = new Set<() => void>();
  private snapshot = EMPTY_SNAPSHOT;

  constructor(private readonly intents: CompletionIntentStore) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  getSnapshot = () => this.snapshot;

  private publish = () => {
    const records = new Map<string, CompletionRecord>();
    const sessions = new Set<string>();
    const devices = new Set<string>();
    for (const [id, device] of this.devices) for (const record of device.records.values()) {
      const known = device.slots.get(record.slot_id);
      if (known && (known.session_id !== record.session_id || known.project_id !== record.project_id)) continue;
      const key = workspaceSessionKey(id, record.slot_id, record.session_id);
      records.set(key, record);
      if (record.unread) { sessions.add(key); devices.add(id); }
    }
    const previous = this.snapshot;
    if (records.size === previous.records.size && [...records].every(([key, row]) => previous.records.get(key) === row)) return;
    this.snapshot = { records, completedSessionKeys: sameSet(previous.completedSessionKeys, sessions) ? previous.completedSessionKeys : sessions,
      completedDeviceIds: sameSet(previous.completedDeviceIds, devices) ? previous.completedDeviceIds : devices };
    for (const listener of this.listeners) listener();
  };

  update({ ownerId, devices, sessions }: BackgroundCompletionInput, getClient: (deviceId: string) => CompletionClient | null,
    denied: ReadonlySet<string>, activity: () => PageActivity) {
    const paired = new Map(ownerId ? devices.filter(device => !denied.has(device.deviceId)).map(device => [device.deviceId, device]) : []);
    for (const [id, state] of this.devices) {
      const next = paired.get(id);
      if (next?.id === state.pairing.id && next.pairedAt === state.pairing.pairedAt && ownerId === state.pairing.ownerId) continue;
      this.devices.delete(id);
      state.close();
    }
    const discovery = new Map<string, string[]>();
    const knownSlots = new Map<string, Map<string, KnownSlot>>();
    for (const row of sessions) {
      if (!paired.has(row.deviceId)) continue;
      if (row.slot) {
        const slots = knownSlots.get(row.deviceId) ?? new Map();
        const { slot_id, project_id, session_id } = row.slot;
        slots.set(slot_id, { project_id, session_id });
        knownSlots.set(row.deviceId, slots);
      }
      if (!row.endpoint && !row.slot) continue;
      const signature = discovery.get(row.deviceId) ?? [];
      signature.push(JSON.stringify([row.key, row.slot?.state, row.endpoint?.runtime_instance_id, row.endpoint?.metadata.working]));
      discovery.set(row.deviceId, signature);
    }
    for (const [id, device] of paired) {
      let state = this.devices.get(id);
      if (!state) {
        state = new DeviceCompletions({ ...device, ownerId: ownerId! }, this.intents, this.publish, () => getClient(id), activity);
        this.devices.set(id, state);
      }
      state.updateSlots(knownSlots.get(id) ?? new Map());
      state.connect();
      const signature = (discovery.get(id) ?? []).sort().join("\n");
      if (state.discovery !== signature) {
        state.discovery = signature;
        state.refresh();
      }
    }
    this.publish();
  }

  acknowledge(selection: CompletionSelection, record: CompletionRecord) {
    const { deviceId, slotId, sessionId } = selection;
    if (!matchesIntent(readIntent(record), this.snapshot.records.get(workspaceSessionKey(deviceId, slotId, sessionId)))) return;
    this.devices.get(deviceId)?.acknowledge(record);
  }

  refresh = (deviceId?: string) => {
    if (deviceId !== undefined) this.devices.get(deviceId)?.refresh();
    else for (const device of this.devices.values()) device.refresh();
  };
  report = () => { for (const device of this.devices.values()) device.report(); };
  close = () => {
    for (const device of this.devices.values()) device.close(true);
    this.devices.clear();
    this.publish();
  };
}
