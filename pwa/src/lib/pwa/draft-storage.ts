/** 草稿文字按草稿键（电脑、Pi 实例与会话）保存在当前浏览器，页面被系统回收重载后仍可恢复。 */
export const DRAFT_STORAGE_KEY = "pi-deck-drafts";
/** 只保留最近更新的这些草稿；Pi 重启后旧实例的草稿键不再出现，靠数量与期限淘汰。 */
export const DRAFT_MAX_ENTRIES = 50;
export const DRAFT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/** 超过该长度的草稿不持久化，避免占满浏览器的本地存储配额。 */
export const DRAFT_MAX_CHARS = 100_000;

export type DraftMetadata = Readonly<Record<string, { sourceLegacyKey: string }>>;
type StoredDraft = { text: string; at: number; sourceLegacyKey?: string };
type StoredDrafts = Record<string, StoredDraft>;

/** 清除本地数据后到页面重载前不再写入，避免内存里的草稿被重新落盘。 */
let cleared = false;

function readStored(strict = false): StoredDrafts {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(DRAFT_STORAGE_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid drafts");
    const drafts = Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, StoredDraft] => {
      const value = entry[1] as Partial<StoredDraft> | null;
      return !!value && typeof value.text === "string" && value.text !== "" && typeof value.at === "number" && Number.isFinite(value.at);
    }));
    if (strict && Object.keys(drafts).length !== Object.keys(parsed).length) throw new Error("Invalid draft");
    return drafts;
  } catch (error) {
    if (strict) throw error;
    return {};
  }
}

/** 展示时允许退化为空，回收判断须区分不可读和没有草稿。 */
export function readStoredDrafts(now = Date.now(), strict = false): Record<string, string> {
  if (typeof window === "undefined") return {};
  return Object.fromEntries(Object.entries(readStored(strict)).filter(([, draft]) => now - draft.at <= DRAFT_MAX_AGE_MS).map(([key, draft]) => [key, draft.text]));
}

export function readStoredDraftMetadata(now = Date.now()): DraftMetadata {
  if (typeof window === "undefined") return {};
  return Object.fromEntries(Object.entries(readStored()).filter(([, draft]) => now - draft.at <= DRAFT_MAX_AGE_MS &&
    typeof draft.sourceLegacyKey === "string" && draft.sourceLegacyKey !== "").map(([key, draft]) => [key, { sourceLegacyKey: draft.sourceLegacyKey! }]));
}

/** 以当前草稿整体覆盖存储：空草稿删除，文字未变的保留原时间，超出数量时淘汰最久未更新的。 */
export function writeStoredDrafts(drafts: Readonly<Record<string, string>>, now = Date.now(), metadata?: DraftMetadata): void {
  if (cleared || typeof window === "undefined") return;
  const previous = readStored();
  const entries = Object.entries(drafts)
    .filter(([key, text]) => key !== "" && text !== "" && text.length <= DRAFT_MAX_CHARS)
    .map(([key, text]): [string, StoredDraft] => {
      const sourceLegacyKey = metadata ? metadata[key]?.sourceLegacyKey : previous[key]?.sourceLegacyKey;
      return [key, { text, at: previous[key]?.text === text ? previous[key].at : now,
        ...(typeof sourceLegacyKey === "string" && sourceLegacyKey ? { sourceLegacyKey } : {}) }];
    })
    .sort((left, right) => right[1].at - left[1].at)
    .slice(0, DRAFT_MAX_ENTRIES);
  try {
    if (entries.length === 0) window.localStorage.removeItem(DRAFT_STORAGE_KEY);
    else window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch { /* 存储不可用或超出配额时草稿只保留在本次运行内 */ }
}

/** 草稿键的首项是电脑的 deviceId；删除配对时据此移除该电脑的草稿。 */
export function draftBelongsToDevice(key: string, deviceId: string): boolean {
  try {
    const parsed: unknown = JSON.parse(key);
    return Array.isArray(parsed) && parsed[0] === deviceId;
  } catch { return false; }
}

export function clearStoredDrafts(): void {
  cleared = true;
  try { window.localStorage.removeItem(DRAFT_STORAGE_KEY); } catch { /* 存储不可用时无内容可清 */ }
}

export function resetDraftStorageForTest(): void {
  cleared = false;
}
