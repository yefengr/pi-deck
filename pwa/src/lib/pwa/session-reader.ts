import type { ProjectSummary, SlotSummary } from "@pi-air/protocol/control";
import { ControlClient, ControlClientError, ControlResponseError, type ControlTransport } from "../control/control-client";
import type { DiscoveredDevice } from "../pi-air/device-discovery";
import { getPwaDatabase } from "./db";
import { emptyProgress, readError, readSelectedSlot, readSlotRange, supplementFirst, withKnownCreation } from "./session-reader-slots";
import type { UnifiedSession } from "./unified-sessions";
import type { UnifiedSessionDeviceState, UnifiedSessionReadError } from "./use-unified-sessions";

type ReadTask = { first: boolean; sent: boolean; promise: Promise<void> };
type Pager<T> = {
  revision: number;
  items: T[];
  cursor?: string;
  error: UnifiedSessionReadError | null;
  loaded: boolean;
  task?: ReadTask;
  queuedRefresh?: Promise<void>;
  queuedMore?: Promise<void>;
};

function makePager<T>(): Pager<T> {
  return { items: [], revision: 0, loaded: false, error: null };
}

type PinCheck = { slotId: string; revision: number; confirmed: boolean; finish: () => void };
export type ReaderPairing = { fileChannelId?: string; ownerId: string; pairedAt?: string; knownCreation: Map<string, number>; denied: boolean };
type ReaderOptions = {
  relay: ControlTransport;
  pairing: ReaderPairing;
  device: DiscoveredDevice;
  selectedKey?: string;
  discovery: () => DiscoveredDevice | undefined;
  depth: () => number | undefined;
  publish: () => void;
};

export function endpointSetKey(device: DiscoveredDevice): string {
  // working、显示名称等元数据变化不算成员变化。
  return device.endpoints.map(({ endpoint_id, runtime_instance_id }) => `${endpoint_id}:${runtime_instance_id}`).sort().join(",");
}

/** 仅更新已回收正文的现有离线入口，不能因置顶新增入口或恢复权限。 */
async function syncOfflinePins(deviceId: string, slots: readonly SlotSummary[], complete: boolean) {
  const db = getPwaDatabase();
  const listed = new Map(slots.map(slot => [slot.slot_id, slot]));
  await db.slots.where("deviceId").equals(deviceId).modify(cached => {
    const slot = listed.get(cached.slot_id);
    if (!slot && !complete) return false;
    const pinnedAt = slot?.session_id === cached.session_id ? slot.pinned_at : undefined;
    if (cached.pinned_at === pinnedAt) return false;
    if (pinnedAt === undefined) delete cached.pinned_at;
    else cached.pinned_at = pinnedAt;
  });
}

/** 一台电脑、一个控制代次共用读通道。正常页与补查合成业务行，只有正常页能推进覆盖证据。 */
export class DeviceReader {
  readonly id = Symbol();
  readonly client: ControlClient;
  readonly relay: ControlTransport;
  readonly pairing: ReaderPairing;
  readonly runtimeId: string;
  readonly discovery: ReaderOptions["discovery"];
  private readonly slots = makePager<SlotSummary>();
  private readonly projects = makePager<ProjectSummary>();
  private readonly pinChecks = new Set<PinCheck>();
  private readonly publish: () => void;
  private readonly depth: ReaderOptions["depth"];
  private readonly deviceId: string;
  private progress = emptyProgress();
  private previousDepth = 0;
  private appendError: UnifiedSessionReadError | null = null;
  private pinNotice?: symbol;
  private endpointSet: string;
  private closed = false;
  private verifying?: Promise<void>;
  selectedKey?: string;
  selectedLookup?: symbol;

  constructor({ relay, pairing, device, selectedKey, discovery, depth, publish }: ReaderOptions) {
    this.relay = relay;
    this.pairing = pairing;
    this.runtimeId = device.controlRuntimeId;
    this.deviceId = device.deviceId;
    this.discovery = discovery;
    this.selectedKey = selectedKey;
    this.endpointSet = endpointSetKey(device);
    this.depth = depth;
    this.publish = publish;
    this.client = new ControlClient({ relay, deviceId: this.deviceId, controlRuntimeId: this.runtimeId,
      fileChannelId: pairing.fileChannelId ??= crypto.randomUUID(),
      onPinsChanged: () => {
        if (!this.available) return;
        if (!this.pinNotice || !(this.slots.task?.first || this.slots.queuedRefresh)) this.pinNotice = Symbol();
        void this.loadPage("slots", false);
      },
    });
  }

  get available() { return this.active && !this.pairing.denied; }
  get rechecking() { return this.verifying; }
  private get active() { return !this.closed && this.relay.state === "open" && this.relay.ownerId === this.pairing.ownerId; }

  close() {
    this.closed = true;
    this.client.close();
    if (this.pairing.denied) this.pairing.knownCreation.clear();
    for (const check of this.pinChecks) check.finish();
    this.pinChecks.clear();
  }

  private deny() {
    if (!this.active) return;
    this.pairing.denied = true;
    this.close();
    this.progress = emptyProgress();
    this.pinNotice = undefined;
    this.appendError = null;
    Object.assign(this.slots, makePager<SlotSummary>(), { cursor: undefined });
    Object.assign(this.projects, makePager<ProjectSummary>(), { cursor: undefined });
    this.publish();
  }

  snapshot(): UnifiedSessionDeviceState {
    const { slots, projects, pairing: { denied }, progress } = this;
    const slotsLoading = !denied && Boolean(slots.task?.first || slots.queuedRefresh);
    const slotAppending = !denied && slots.task?.first === false;
    const projectsLoading = !denied && Boolean(projects.task || projects.queuedRefresh);
    const slotError = denied ? "unauthorized" : slots.error;
    const projectError = denied ? "unauthorized" : projects.error;
    const error = slotError ?? projectError;
    return {
      readerId: this.id, endpointSet: this.endpointSet, controlRuntimeId: this.runtimeId, controlReady: slots.loaded && projects.loaded && error === null,
      slots: denied ? [] : slots.items, projects: denied ? [] : projects.items,
      pinsComplete: !slotError && !slotsLoading && progress.pinsComplete, pinNotice: this.pinNotice,
      loading: slotsLoading || projectsLoading || slotAppending, error, slotsLoading, slotAppending, projectsLoading,
      slotsLoaded: !denied && slots.loaded, slotPages: denied ? new Map() : progress.pages,
      slotBoundary: denied ? undefined : progress.boundary, slotCursor: denied ? undefined : slots.cursor,
      projectCursor: denied ? undefined : projects.cursor, slotError, projectError, slotAppendError: this.appendError,
    };
  }

  /** 重核未授权时，两个首页都成功前不发布任何远端数据，也不允许借通道操作。 */
  start() {
    if (!this.pairing.denied) return this.refresh();
    this.verifying = this.refreshBoth().then(() => {
      if (!this.active) return;
      if (!this.slots.loaded || !this.projects.loaded) return this.deny();
      this.pairing.denied = false;
      this.savePins();
      this.publish();
    }).finally(() => { this.verifying = undefined; });
    return this.verifying;
  }

  private refreshBoth() {
    return Promise.all([this.loadPage("slots", false), this.loadPage("projects", false)]).then(() => undefined);
  }

  refresh() {
    if (!this.available) return Promise.resolve();
    this.pinNotice = undefined;
    return this.refreshBoth();
  }

  private refreshPins() {
    if (!this.available) return;
    this.pinNotice = undefined;
    void this.loadPage("slots", false);
  }

  more(kind: "slots" | "projects") {
    if (!this.available || (kind === "slots" && this.appendError)) return Promise.resolve();
    return this.loadPage(kind, true);
  }

  retrySlots() {
    if (!this.available) return Promise.resolve();
    const pending = this.slots.queuedRefresh ?? this.slots.task?.promise;
    if (pending) return pending;
    if (this.slots.error || this.appendError === "invalid_cursor") return this.loadPage("slots", false);
    return this.appendError ? this.loadPage("slots", true) : Promise.resolve();
  }

  update(device: DiscoveredDevice, selected?: string) {
    const endpointSet = endpointSetKey(device);
    const changed = this.selectedKey !== selected;
    if (changed) {
      this.selectedKey = selected;
      this.selectedLookup = undefined;
    }
    if (this.endpointSet !== endpointSet) {
      this.endpointSet = endpointSet;
      void this.refresh();
    } else if (changed && selected && this.available) {
      // 正在翻页时等清单落定，避免重复读取。一旦另有刷新，旧补查不能再提交。
      const { slots } = this;
      void (slots.queuedRefresh ?? slots.task?.promise ?? Promise.resolve()).then(async () => {
        if (!this.available || selected !== this.selectedKey || !slots.cursor || slots.error) return;
        const revision = slots.revision;
        const slot = await readSelectedSlot(this, new Map(slots.items.map(item => [item.slot_id, item])));
        if (!slot || !this.available || revision !== slots.revision || !slots.cursor || slots.items.some(item => item.slot_id === slot.slot_id)) return;
        slots.items = [...slots.items, withKnownCreation(slot, this.pairing.knownCreation)];
        this.publish();
      });
    }
  }

  async lookup(ids: string[]) {
    if (!this.active) return;
    try {
      return await this.client.listSlotsById(ids);
    } catch (reason) {
      if (readError(reason) === "unauthorized") this.deny();
      // 其他补查失败只让缺失端点保持未核对，正常页仍然有效。
    }
  }

  private loadPage(kind: "slots" | "projects", more: boolean): Promise<void> {
    if (!this.active) return Promise.resolve();
    const pager = this[kind];
    const pending = pager.queuedRefresh ?? pager.task?.promise;
    if (pending) {
      if (more) {
        if (!pager.queuedRefresh && !pager.task?.first) return pending;
        if (pager.queuedMore) return pager.queuedMore;
        // 最多保留一次追加意图；刷新优先，不排一串 then(loadMore)。
        const queued = pending.then(() => {
          if (pager.queuedMore === queued) pager.queuedMore = undefined;
          return this.more(kind);
        });
        pager.queuedMore = queued;
        return queued;
      }
      if (!pager.queuedRefresh && !(pager.task?.first && !pager.task.sent)) {
        const queued = pending.then(() => {
          if (pager.queuedRefresh === queued) pager.queuedRefresh = undefined;
          return this.loadPage(kind, false);
        });
        pager.queuedRefresh = queued;
      }
      this.publish();
      return pager.queuedRefresh ?? pending;
    }
    const cursor = more ? pager.cursor : undefined;
    if (more && (cursor === undefined || kind === "slots" && pager.error)) return Promise.resolve();
    const task: ReadTask = {
      first: !more, sent: false,
      promise: Promise.resolve().then(async () => {
        if (!this.active) return;
        task.sent = true;
        if (!more) pager.revision++;
        const revision = pager.revision;
        const notice = this.pinNotice;
        const current = () => this.active && task === pager.task && revision === pager.revision && (!more || cursor === pager.cursor);
        try {
          if (kind === "slots") await this.readSlots(task, current, notice);
          else await this.readProjects(cursor, current);
        } catch (reason) {
          const error = readError(reason);
          if (error === "unauthorized") return this.deny();
          if (!current()) return;
          if (kind === "slots") {
            if (notice === this.pinNotice) this.pinNotice = undefined;
            if (!task.first) {
              this.appendError = error;
              return;
            }
            this.appendError = null;
            this.progress = emptyProgress();
            pager.loaded = false;
            pager.cursor = undefined;
          }
          pager.error = error;
        }
      }).finally(() => {
        if (pager.task !== task) return;
        pager.task = undefined;
        if (this.active) this.publish();
      }),
    };
    pager.task = task;
    this.publish();
    return task.promise;
  }

  private async readProjects(cursor: string | undefined, current: () => boolean) {
    let page;
    try {
      page = await this.client.listProjects(cursor);
    } catch (reason) {
      if (cursor === undefined || readError(reason) !== "invalid_cursor" || !current()) throw reason;
      cursor = undefined;
      page = await this.client.listProjects();
    }
    if (!current()) return;
    const projects = new Map(cursor === undefined ? [] : this.projects.items.map(project => [project.project_id, project]));
    for (const item of page.items) projects.set(item.project_id, item);
    Object.assign(this.projects, { items: [...projects.values()], cursor: page.next_cursor, loaded: true, error: null });
  }

  private invalidateReplaced(items: SlotSummary[]) {
    const incoming = new Map(items.map(slot => [slot.slot_id, slot]));
    const retained = this.slots.items.filter(slot => {
      const next = incoming.get(slot.slot_id);
      return !next || (next.session_id === slot.session_id && next.project_id === slot.project_id
        && next.runtime_instance_id === slot.runtime_instance_id && (next.state !== "unknown" || slot.state === "unknown"));
    });
    if (retained.length === this.slots.items.length) return;
    this.slots.items = retained;
    this.publish();
  }

  private async readSlots(task: ReadTask, current: () => boolean, notice?: symbol) {
    const { slots } = this;
    const range = await readSlotRange({
      previous: task.first ? undefined : this.progress,
      read: cursor => this.client.listSlots(cursor), current,
      depth: () => this.previousDepth ? this.depth() ?? this.previousDepth : 1,
      onPage: items => this.invalidateReplaced(items),
      onRestart: () => {
        task.first = true;
        this.selectedLookup = undefined;
        this.publish();
      },
    });
    if (!range || !current()) return;
    const { items, progress, append, error } = range;
    let absent: Set<string> | undefined;
    if (!append) {
      this.invalidateReplaced([...items.values()]);
      const targets = new Set([...this.pinChecks].map(check => check.slotId));
      absent = await supplementFirst(this, items, progress, targets, current);
    }
    if (!current()) return;
    const merged = new Map(append ? slots.items.map(slot => [slot.slot_id, slot]) : []);
    for (const [id, item] of items) merged.set(id, withKnownCreation(item, this.pairing.knownCreation));
    this.progress = progress;
    this.previousDepth = progress.count;
    this.appendError = error;
    if (error && notice === this.pinNotice) this.pinNotice = undefined;
    Object.assign(slots, { items: [...merged.values()], cursor: progress.cursor, loaded: true, error: null });
    if (this.available) this.savePins();
    for (const check of this.pinChecks) {
      if (check.revision <= slots.revision && (progress.pinsComplete || items.has(check.slotId) || absent?.has(check.slotId))) check.confirmed = true;
    }
  }

  private savePins() {
    void syncOfflinePins(this.deviceId, this.slots.items, this.progress.pinsComplete).catch(() => { /* 离线缓存不阻塞清单。 */ });
  }

  /** 真实行已进入 React 提交态后才释放未知写入；临时页或失败的补查不能代替确认。 */
  finishPinChecks(state: UnifiedSessionDeviceState) {
    if (state.readerId !== this.id || state.slots !== this.slots.items) return;
    for (const check of this.pinChecks) {
      if (!check.confirmed) continue;
      this.pinChecks.delete(check);
      check.finish();
    }
  }

  async setSessionPin({ slotId, sessionId }: UnifiedSession, pinned: boolean, onUnknown?: () => void) {
    const { slots } = this;
    const matches = (slot: SlotSummary) => slot.slot_id === slotId && slot.session_id === sessionId;
    const current = slots.items.find(matches);
    if (!slotId || !sessionId || !this.available || !current || (pinned && current.state === "unknown")) {
      throw new ControlClientError("stale", "session changed");
    }
    let result;
    try {
      result = await this.client.setSessionPin(slotId, sessionId, pinned);
    } catch (reason) {
      if (reason instanceof ControlResponseError) {
        if (reason.code === "unauthorized") this.deny();
        else this.refreshPins();
        throw reason;
      }
      onUnknown?.();
      if (!this.available) return;
      const revision = ++slots.revision;
      const checked = new Promise<void>(finish => this.pinChecks.add({ slotId, revision, confirmed: false, finish }));
      this.refreshPins();
      return checked;
    }
    if (!this.available) return;
    // ControlClient 只交付精确命中请求身份及目标置顶值的成功回包。旧分页不得再覆盖该确认。
    slots.revision++;
    const listed = slots.items.find(matches);
    if (listed) {
      const confirmed = { ...listed };
      if (result.pinned_at === undefined) delete confirmed.pinned_at;
      else confirmed.pinned_at = result.pinned_at;
      slots.items = slots.items.map(slot => matches(slot) ? confirmed : slot);
      void syncOfflinePins(this.deviceId, [confirmed], false).catch(() => { /* 不阻塞确认。 */ });
      this.publish();
    }
    this.refreshPins();
  }
}
