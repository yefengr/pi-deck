import type { TimelineEvent } from "@/lib/pi-deck/protocol-v2/schema";
import { workspaceSessionKey } from "./active-selection-keys";
import type { PwaDeviceRecord } from "./db";
import type { UnifiedSession } from "./unified-sessions";

type RunEnd = Extract<TimelineEvent, { kind: "run_end" }>;
type Completion = { exact: RunEnd } | { exact?: undefined; after?: RunEnd; groupId?: string };
type NativeNotice = { deviceId: string; latestEnd?: RunEnd; outputGroupId?: string; completion?: Completion };
type Discovery = {
  deviceId: string;
  slotKey: string;
  nativeKey?: string;
  working: boolean;
  endedWhileWorking: boolean;
  completed: boolean;
};

export type BackgroundCompletionInput = {
  ownerId: string | null;
  devices: readonly Pick<PwaDeviceRecord, "deviceId">[];
  sessions: readonly UnifiedSession[];
};

export type BackgroundCompletionNoticeSets = {
  completedSessionKeys: ReadonlySet<string>;
  completedDeviceIds: ReadonlySet<string>;
};

const EMPTY_COMPLETION_NOTICES: BackgroundCompletionNoticeSets = { completedSessionKeys: new Set(), completedDeviceIds: new Set() };

function runAfter(event: RunEnd, prior: RunEnd | undefined): boolean {
  return !prior || event.event_id !== prior.event_id && (event.event_seq === undefined || prior.event_seq === undefined || event.event_seq > prior.event_seq);
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every(key => b.has(key));
}

const isRunEnd = (event: TimelineEvent): event is RunEnd => event.kind === "run_end";

type TurnOutput = Extract<TimelineEvent, { kind: "assistant" | "tool" | "provider_error" }>;

function isTurnOutput(event: TimelineEvent): event is TurnOutput {
  return event.kind === "assistant" || event.kind === "tool" || event.kind === "provider_error";
}

function startsOrEndsTurn(event: TimelineEvent): boolean {
  return event.kind === "user" || isTurnOutput(event) || isRunEnd(event);
}

/** 仅在本页保存观察结果；运行代用于把 discovery 证据绑定到原生会话，不用于清除未读。 */
export class BackgroundCompletionNotices {
  private ownerId: string | null = null;
  private paired = new Set<string>();
  private readonly native = new Map<string, NativeNotice>();
  private readonly discovery = new Map<string, Discovery>();
  private present = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private snapshot = EMPTY_COMPLETION_NOTICES;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  getSnapshot = (): BackgroundCompletionNoticeSets => this.snapshot;

  private publish() {
    const sessions = new Set<string>();
    const devices = new Set<string>();
    for (const [key, notice] of this.native) {
      if (!notice.completion) continue;
      sessions.add(key);
      devices.add(notice.deviceId);
    }
    for (const [key, observation] of this.discovery) {
      if (!observation.completed) continue;
      // 发现行的键不含运行代。同槽换代后不能把旧提醒投影到新的发现行。
      if (this.present.has(key)) sessions.add(observation.slotKey);
      devices.add(observation.deviceId);
    }
    const previous = this.snapshot;
    const completedSessionKeys = sameSet(previous.completedSessionKeys, sessions) ? previous.completedSessionKeys : sessions;
    const completedDeviceIds = sameSet(previous.completedDeviceIds, devices) ? previous.completedDeviceIds : devices;
    if (completedSessionKeys === previous.completedSessionKeys && completedDeviceIds === previous.completedDeviceIds) return;
    this.snapshot = { completedSessionKeys, completedDeviceIds };
    for (const listener of this.listeners) listener();
  }

  private session(key: string, deviceId: string): NativeNotice {
    const current = this.native.get(key);
    if (current) return current;
    const added = { deviceId };
    this.native.set(key, added);
    return added;
  }

  update({ ownerId, devices, sessions }: BackgroundCompletionInput) {
    if (this.ownerId !== ownerId) {
      this.ownerId = ownerId;
      this.native.clear();
      this.discovery.clear();
    }
    this.paired = new Set(ownerId === null ? [] : devices.map(device => device.deviceId));
    for (const [key, state] of this.native) if (!this.paired.has(state.deviceId)) this.native.delete(key);
    const present = new Set<string>();
    const seenSlots = new Set<string>();
    for (const row of sessions) {
      const endpoint = row.endpoint;
      if (!endpoint || !this.paired.has(row.deviceId)) continue;
      const slotKey = workspaceSessionKey(row.deviceId, endpoint.endpoint_id);
      const key = JSON.stringify([slotKey, endpoint.runtime_instance_id]);
      present.add(key);
      seenSlots.add(slotKey);
      // UnifiedSession 只会给当前清单中与 discovery 同运行代的 slot 附加 endpoint。
      const slot = row.slot;
      const nativeKey = slot?.runtime_instance_id === endpoint.runtime_instance_id && slot.slot_id === endpoint.endpoint_id
        ? workspaceSessionKey(row.deviceId, slot.slot_id, slot.session_id) : undefined;
      this.observeDiscovery(key, slotKey, row.deviceId, nativeKey, endpoint.metadata.working);
    }
    // 另一代不能继承 working。已发生的完成则保留，等待原运行代的身份得到核实。
    for (const [key, state] of this.discovery) {
      if (!this.paired.has(state.deviceId) || !state.completed && seenSlots.has(state.slotKey) && !present.has(key)) this.discovery.delete(key);
    }
    this.present = present;
    this.publish();
  }

  private observeDiscovery(key: string, slotKey: string, deviceId: string, nativeKey: string | undefined, working: boolean | undefined) {
    const previous = this.discovery.get(key);
    if (!previous && working !== true) return;
    const observed: Discovery = previous ?? { deviceId, slotKey, working: false, endedWhileWorking: false, completed: false };
    const wasBound = observed.nativeKey !== undefined;
    const finished = working === false && observed.working && !observed.endedWhileWorking;
    observed.nativeKey ??= nativeKey;
    if (working !== undefined && working !== observed.working) {
      if (working) observed.endedWhileWorking = false;
      observed.working = working;
    }
    if (finished) observed.completed = true;
    if (observed.nativeKey && observed.completed) {
      const state = this.session(observed.nativeKey, deviceId);
      // 发现行稍后绑定时，不覆盖实时通道已经拿到的正式结束标记。
      if (finished && wasBound || !state.completion) state.completion = { after: state.latestEnd, groupId: state.outputGroupId };
      observed.completed = false;
    }
    this.discovery.set(key, observed);
  }

  noteReply(key: string, event: TimelineEvent) {
    const [deviceId, endpointId, sessionId] = key.split("\0");
    if (!deviceId || !endpointId || !sessionId || sessionId !== event.session_id || !this.paired.has(deviceId)
      || key !== workspaceSessionKey(deviceId, endpointId, sessionId)) return;
    if (isTurnOutput(event)) {
      const state = this.session(key, deviceId);
      state.outputGroupId = event.group_id;
      if (state.completion && !state.completion.exact) state.completion.groupId = event.group_id;
      return;
    }
    if (event.kind !== "run_end") return;
    const state = this.session(key, deviceId);
    // 调用方已确认它是当前分支接纳的新事件；换支后的 ordinal 可以回退。
    if (event.event_id === state.latestEnd?.event_id) return;
    state.latestEnd = event;
    state.outputGroupId = undefined;
    state.completion = { exact: event };
    for (const observed of this.discovery.values()) {
      if (observed.nativeKey === key && observed.working) observed.endedWhileWorking = true;
    }
    this.publish();
  }

  /** 只认父入口保证已核对会话和分支的正式条目，绝不以选中、partial 或旧轮次代替。 */
  matchingEnd(key: string, events: readonly TimelineEvent[]): RunEnd | undefined {
    const [deviceId, endpointId, sessionId] = key.split("\0");
    if (!deviceId || !endpointId || !sessionId || !this.paired.has(deviceId) || key !== workspaceSessionKey(deviceId, endpointId, sessionId)) return;
    const state = this.native.get(key);
    const latestEnd = events.findLast((event): event is RunEnd => event.session_id === sessionId && isRunEnd(event));
    if (!state?.completion) {
      // 已核对的时间线边界可作为下次仅靠 discovery 检测完成的下界。
      if (latestEnd) {
        const known = state ?? this.session(key, deviceId);
        if (runAfter(latestEnd, known.latestEnd)) known.latestEnd = latestEnd;
      }
      return;
    }
    const exact = state.completion.exact;
    if (exact) {
      if (!latestEnd || latestEnd.event_id === exact.event_id) return latestEnd;
      // 断线期间可能又完成一轮，补齐历史不会触发实时通知。只有同一分支能同时定位两个结束标记才推进。
      if (!runAfter(latestEnd, exact) || !events.some(event => isRunEnd(event) && event.session_id === sessionId && event.event_id === exact.event_id)) return;
      state.latestEnd = latestEnd;
      state.completion = { exact: latestEnd };
      return latestEnd;
    }
    const latest = events.findLast(event => event.session_id === sessionId && startsOrEndsTurn(event));
    const { after, groupId } = state.completion;
    // 第一次打开未订阅的会话：用已核对的最新边界及正式 run_end 定位，前一轮不能替代仍无结束标记的新一轮。
    if (latest?.kind !== "run_end" || groupId && latest.group_id !== groupId || !runAfter(latest, after)) return;
    state.latestEnd = latest;
    state.outputGroupId = undefined;
    state.completion = { exact: latest };
    return latest;
  }

  acknowledge(key: string, end: RunEnd) {
    const state = this.native.get(key);
    if (state?.completion?.exact?.event_id !== end.event_id) return;
    state.completion = undefined;
    this.publish();
  }
}
