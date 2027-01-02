import { parseSessionDraftKey, sessionDraftKey } from "./session-draft-key";

/** 草稿文字按正式会话身份保存在当前浏览器，握手前仍用运行代暂存键。 */
export const DRAFT_STORAGE_KEY = "pi-air-drafts";
/** 只保留最近更新的这些草稿。 */
export const DRAFT_MAX_ENTRIES = 50;
export const DRAFT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/** 超过该长度的草稿不持久化，避免占满浏览器的本地存储配额。 */
export const DRAFT_MAX_CHARS = 100_000;

export type DraftMetadata = Readonly<Record<string, { sourceLegacyKey: string }>>;
/** at 是本次变更时间，order 指向原始编辑，stamp 区分同一时刻的不同变更。 */
export type DraftRevision = Readonly<{ at: number; order?: number; stamp?: string }>;
type StoredDraft = DraftRevision & { text: string; sourceLegacyKey?: string };
type DraftBarriers = { clearedAt?: number; removedThrough?: number; devices?: Record<string, number> };
type StoredDrafts = { drafts: Map<string, StoredDraft>; barriers: DraftBarriers };
export type DraftChange = { key: string; text: string; sourceLegacyKey?: string; basis?: DraftRevision };
export type DraftChangeMode = "edit" | "settle";

/** 清除本地数据后到页面重载前不再写入，避免内存里的草稿被重新落盘。 */
let cleared = false;
let lastEditClock = 0;
const identityWatchers = new Set<(deviceId: string | undefined, at: number) => void>();

function validTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function readBarriers(value: unknown): DraftBarriers {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid draft barriers");
  const { clearedAt, removedThrough, devices } = value as DraftBarriers;
  if ((clearedAt !== undefined && !validTime(clearedAt)) || (removedThrough !== undefined && !validTime(removedThrough)) ||
      (devices !== undefined && (!devices || typeof devices !== "object" || Array.isArray(devices) || !Object.values(devices).every(validTime)))) {
    throw new Error("Invalid draft barriers");
  }
  return { clearedAt, removedThrough, devices };
}

function readStored(strict = false): StoredDrafts {
  let barriers: DraftBarriers = {};
  const drafts = new Map<string, StoredDraft>();
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(DRAFT_STORAGE_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid drafts");
    for (const [key, value] of Object.entries(parsed)) {
      try {
        if (key === "") { barriers = readBarriers(value); continue; }
        const draft = value as Partial<StoredDraft> | null;
        if (!draft || typeof draft.text !== "string" || !validTime(draft.at) || (draft.order !== undefined && !validTime(draft.order)) ||
            (draft.stamp !== undefined && typeof draft.stamp !== "string")) {
          throw new Error("Invalid draft");
        }
        drafts.set(key, draft as StoredDraft);
      } catch (error) { if (strict) throw error; }
    }
  } catch (error) { if (strict) throw error; }
  return { drafts, barriers };
}

function migrateSessionDrafts({ drafts }: StoredDrafts, now: number): boolean {
  const groups = new Map<string, Array<[string, StoredDraft]>>();
  for (const [key, draft] of drafts) {
    const address = parseSessionDraftKey(key);
    if (!address?.legacy || address.sessionId === null) continue;
    const target = sessionDraftKey(address.deviceId, address.endpointId, address.sessionId);
    if (!groups.has(target)) groups.set(target, []);
    if (now - draft.at <= DRAFT_MAX_AGE_MS && draft.text) groups.get(target)!.push([key, draft]);
    drafts.delete(key);
  }
  for (const [target, sources] of groups) {
    const stable = drafts.get(target);
    const current = stable && now - stable.at <= DRAFT_MAX_AGE_MS ? stable : undefined;
    // 目标的清空也是有效版本，旧正文不能从已淘汰的运行代复活。
    const eligible = sources.filter(([, draft]) => !current || current.text || draft.at > current.at)
      .sort(([a, left], [b, right]) => right.at - left.at || (a < b ? -1 : 1));
    if (!eligible.length) continue;
    const versions = current ? [[target, current] as const, ...eligible] : eligible;
    const text = [...new Set(versions.flatMap(([, draft]) => draft.text ? [draft.text] : []))].join("\n\n");
    // 即使文字相同也迁移最新版本，旧回执不能清掉另一窗口同文重写的内容。
    drafts.set(target, { text, at: Math.max(...versions.map(([, draft]) => draft.at)),
      order: Math.max(...versions.map(([, draft]) => draft.order ?? draft.at)),
      stamp: JSON.stringify(versions.map(([key, { at, order, stamp }]) => [key, at, order, stamp])) });
  }
  return groups.size > 0;
}

/** 一次读取正文、来源和排序标记，发送收尾不能拿后来写入的版本当作自己看到的草稿。 */
export function readStoredDraftSnapshot(now = Date.now(), strict = false) {
  const store = typeof window === "undefined" ? null : readStored(strict);
  if (store) migrateSessionDrafts(store, now);
  const live = [...(store?.drafts ?? [])].filter(([, draft]) => now - draft.at <= DRAFT_MAX_AGE_MS);
  const visible = live.filter(([, draft]) => draft.text !== "");
  return {
    drafts: Object.fromEntries(visible.map(([key, draft]) => [key, draft.text])),
    metadata: Object.fromEntries(visible.flatMap(([key, { sourceLegacyKey }]) =>
      typeof sourceLegacyKey === "string" && sourceLegacyKey ? [[key, { sourceLegacyKey }]] : [])) as DraftMetadata,
    revisions: new Map<string, DraftRevision>(live.map(([key, { at, order, stamp }]) => [key, { at, order, stamp }])),
  };
}

/** 展示时允许退化为空，回收判断须区分不可读和没有草稿。 */
export function readStoredDrafts(now = Date.now(), strict = false): Record<string, string> {
  return readStoredDraftSnapshot(now, strict).drafts;
}

export function readStoredDraftMetadata(now = Date.now()): DraftMetadata {
  return readStoredDraftSnapshot(now).metadata;
}

function saveStored(entries: Iterable<[string, StoredDraft | DraftBarriers]>): void {
  try {
    const stored = Object.fromEntries(entries);
    if (Object.keys(stored).length === 0) window.localStorage.removeItem(DRAFT_STORAGE_KEY);
    else window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(stored));
  } catch { /* 存储不可用或超出配额时草稿只保留在本次运行内 */ }
}

/** 测试和展示场景用于植入完整快照；实际编辑必须走按键合并的 writeDraftChanges。 */
export function writeStoredDrafts(drafts: Readonly<Record<string, string>>, now = Date.now(), metadata?: DraftMetadata): void {
  if (cleared || typeof window === "undefined") return;
  const previous = readStored().drafts;
  const entries = Object.entries(drafts)
    .filter(([key, text]) => key !== "" && text !== "" && text.length <= DRAFT_MAX_CHARS)
    .map(([key, text]): [string, StoredDraft] => {
      const prior = previous.get(key);
      const sourceLegacyKey = metadata ? metadata[key]?.sourceLegacyKey : prior?.sourceLegacyKey;
      return [key, { text, at: prior?.text === text ? prior.at : now,
        ...(typeof sourceLegacyKey === "string" && sourceLegacyKey ? { sourceLegacyKey } : {}) }];
    })
    .sort((left, right) => right[1].at - left[1].at)
    .slice(0, DRAFT_MAX_ENTRIES);
  saveStored(entries);
}

/** 可比较的跨窗口时钟；同页连续编辑也不会被系统时间回拨或时钟精度折叠。 */
export function draftEditTime(): number {
  lastEditClock = Math.max(performance.timeOrigin + performance.now(), lastEditClock + 0.001);
  return lastEditClock;
}

function updateStored(update: () => void): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  try {
    // 每次从最新内容开始按键合并。支持 Web Locks 的浏览器跨窗口串行读-改-写。
    if (typeof navigator !== "undefined" && navigator.locks) return navigator.locks.request(DRAFT_STORAGE_KEY, update).catch(() => {});
    update();
  } catch { /* 浏览器禁用本地存储时不影响正在编辑的正文 */ }
  return Promise.resolve();
}

function clearBarriers(raw: string | null): DraftBarriers {
  try { return readBarriers(JSON.parse(raw ?? "{}")[""] ?? {}); }
  catch { return {}; }
}

/** 本页及其他窗口删除配对身份时，内存中的附件同批失效。 */
export function watchDraftIdentityRemoval(listener: (deviceId?: string) => void): () => void {
  if (typeof window === 'undefined') {
    identityWatchers.add(listener);
    return () => { identityWatchers.delete(listener); };
  }
  let observed = readStored().barriers;
  const check = (after: DraftBarriers) => {
    const before = observed;
    if ((after.clearedAt ?? -Infinity) > (before.clearedAt ?? -Infinity)) {
      observed = after;
      listener();
      return;
    }
    for (const [deviceId, at] of Object.entries(after.devices ?? {})) {
      if (at <= Math.max(before.clearedAt ?? -Infinity, before.devices?.[deviceId] ?? -Infinity)) continue;
      observed = { ...observed, devices: { ...observed.devices, [deviceId]: at } };
      listener(deviceId);
    }
  };
  // 冻结的标签页可能迟于网络回调拿到 storage 事件。恢复时同步检查，迟到事件不重复清理新配对。
  const resume = () => check(readStored().barriers);
  const visible = () => { if (!document.hidden) resume(); };
  const onStorage = ({ key, newValue }: StorageEvent) => { if (key === DRAFT_STORAGE_KEY) check(clearBarriers(newValue)); };
  const local = (deviceId: string | undefined, at: number) => {
    observed = deviceId === undefined ? { clearedAt: at } : { ...observed, devices: { ...observed.devices, [deviceId]: at } };
    listener(deviceId);
  };
  identityWatchers.add(local);
  window.addEventListener?.('storage', onStorage);
  window.addEventListener?.('pageshow', resume, true);
  globalThis.document?.addEventListener?.('resume', resume, true);
  globalThis.document?.addEventListener?.('visibilitychange', visible, true);
  return () => {
    identityWatchers.delete(local);
    window.removeEventListener?.('storage', onStorage);
    window.removeEventListener?.('pageshow', resume, true);
    globalThis.document?.removeEventListener?.('resume', resume, true);
    globalThis.document?.removeEventListener?.('visibilitychange', visible, true);
  };
}

function deviceForDraft(key: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(key);
    return Array.isArray(parsed) && typeof parsed[0] === "string" ? parsed[0] : undefined;
  } catch { return undefined; }
}

/** 草稿键的首项是电脑的 deviceId；删除配对时据此移除该电脑的草稿。 */
export function draftBelongsToDevice(key: string, deviceId: string): boolean {
  return deviceForDraft(key) === deviceId;
}

function saveBounded({ drafts, barriers }: StoredDrafts, now: number): void {
  const recent = [...drafts].sort(([, left], [, right]) => right.at - left.at);
  const active: Array<[string, StoredDraft]> = [];
  const markers: Array<[string, StoredDraft]> = [];
  const drop = (at: number) => { barriers.removedThrough = Math.max(barriers.removedThrough ?? -Infinity, at); };
  // 空稿和被淘汰的内容只留有限的排序标记，不能被迟到的旧编辑复活。
  for (const [key, draft] of recent) {
    if (now - draft.at > DRAFT_MAX_AGE_MS) drop(draft.order ?? draft.at);
    else if (draft.text && active.length < DRAFT_MAX_ENTRIES) active.push([key, draft]);
    else if (markers.length < DRAFT_MAX_ENTRIES) {
      const { at, order, stamp } = draft;
      markers.push([key, { text: "", at, order, stamp: draft.text ? undefined : stamp }]);
    } else drop(draft.order ?? draft.at);
  }
  const devices = Object.entries(barriers.devices ?? {}).sort(([, left], [, right]) => right - left);
  barriers.devices = Object.fromEntries(devices.filter(([, at], index) => {
    if (index < DRAFT_MAX_ENTRIES && now - at <= DRAFT_MAX_AGE_MS) return true;
    drop(at);
    return false;
  }));
  saveStored([...active, ...markers, ["", barriers]]);
}

/** 页面打开时提交一次归并；每次正文写入也会先在同一把锁里完成归并。 */
export function persistSessionDraftMigration(): Promise<void> {
  if (cleared || typeof window === "undefined" || ![...readStored().drafts.keys()].some((key) => parseSessionDraftKey(key)?.legacy)) return Promise.resolve();
  return updateStored(() => {
    if (cleared) return;
    const current = readStored();
    const now = Date.now();
    if (migrateSessionDrafts(current, now)) saveBounded(current, now);
  });
}

function mayWrite(store: StoredDrafts, change: DraftChange, at: number, mode: DraftChangeMode): boolean {
  if (!change.key || parseSessionDraftKey(change.key)?.legacy) return false;
  const stored = store.drafts.get(change.key);
  // 已过期且未清扫的文字不影响自动迁移到空键。
  const previous = mode === "settle" && stored && at - stored.at > DRAFT_MAX_AGE_MS ? undefined : stored;
  const { basis } = change;
  const device = deviceForDraft(change.key);
  const unpairedAt = device && store.barriers.devices && Object.hasOwn(store.barriers.devices, device) ? store.barriers.devices[device] : undefined;
  const floor = Math.max(store.barriers.clearedAt ?? -Infinity, unpairedAt ?? -Infinity,
    previous ? -Infinity : store.barriers.removedThrough ?? -Infinity);
  if ((mode === "settle" ? basis?.at ?? at : at) <= floor) return false;
  if (mode === "settle") return previous?.at === basis?.at && previous?.order === basis?.order && previous?.stamp === basis?.stamp;
  // 若浏览器折叠了两个窗口的时钟精度，同一时刻按编辑发出的加锁顺序处理。
  return !previous || at >= (previous.order ?? previous.at);
}

/** 实际编辑按发生时间排序；收尾只修改这一页原来看到、且仍然存在的版本。 */
export function writeDraftChanges(changes: readonly DraftChange[], at: number, mode: DraftChangeMode, stamp?: string): Promise<void> {
  if (!changes.length || cleared) return Promise.resolve();
  return updateStored(() => {
    if (cleared) return;
    const store = readStored();
    const migrated = migrateSessionDrafts(store, at);
    // 一次迁移或带来源的清空不能只删除源、不写目标。
    if (!changes.every((change) => mayWrite(store, change, at, mode))) {
      if (migrated) saveBounded(store, at);
      return;
    }
    // 旧停机与实时稿归并后可能超过单次编辑上限。可原样搬移，但不能为新增的超长稿删除原件。
    const retained = mode === "settle" ? new Set(changes.flatMap(({ key, text }) => {
      const previous = store.drafts.get(key)?.text;
      return previous && (!text || text === previous) ? [previous] : [];
    })) : null;
    if (retained && changes.some(({ text }) => text.length > DRAFT_MAX_CHARS && !retained.has(text))) {
      if (migrated) saveBounded(store, at);
      return;
    }
    for (const { key, text, sourceLegacyKey, basis } of changes) {
      const visible = retained || text.length <= DRAFT_MAX_CHARS ? text : "";
      const order = mode === "settle" ? basis?.order ?? basis?.at ?? 0 : undefined;
      store.drafts.set(key, { text: visible, at, order, stamp, ...(visible && sourceLegacyKey ? { sourceLegacyKey } : {}) });
    }
    saveBounded(store, at);
  });
}

export function clearStoredDeviceDrafts(deviceId: string): Promise<void> {
  if (cleared) return Promise.resolve();
  const at = draftEditTime();
  // 撤销当前页的交付权不能排在跨窗口持久化锁之后。
  for (const notify of identityWatchers) notify(deviceId, at);
  return updateStored(() => {
    if (cleared) return;
    const store = readStored();
    for (const key of store.drafts.keys()) if (draftBelongsToDevice(key, deviceId)) store.drafts.delete(key);
    store.barriers.devices = { ...store.barriers.devices, [deviceId]: at };
    saveBounded(store, at);
  });
}

export function clearStoredDrafts(): Promise<void> {
  cleared = true;
  const at = draftEditTime();
  for (const notify of identityWatchers) notify(undefined, at);
  // 删除正文，保留无内容的截止标记，拦住其他页面已排队的旧写入。
  return updateStored(() => {
    saveStored([["", { clearedAt: at }]]);
  });
}

export function resetDraftStorageForTest(): void {
  cleared = false;
  lastEditClock = 0;
}
