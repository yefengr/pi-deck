import type { SlotSummary } from "@pi-deck/protocol/control";
import type { PendingOperation } from "../control/operation-ledger";
import { makePwaDeviceId, makePwaEndpointId } from "./db";
import { readStoredDrafts } from "./draft-storage";
import { NEW_SESSION_DRAFT_KEY, legacyNewSessionTarget, type DraftMap } from "./new-session-draft";
import { makeTimelineScopeId } from "./timeline-store";

export type CacheTarget = { deviceId: string; endpointId?: string; sessionId?: string };
type Launch = { deviceId: string; slot?: SlotSummary };
export type HistoryProtection = {
  viewing: CacheTarget | null;
  active: readonly CacheTarget[];
  drafts: DraftMap;
  files: readonly CacheTarget[];
  pending: readonly CacheTarget[];
  launching: readonly (Launch | null)[];
  operations: () => PendingOperation[];
};

export function cacheTargetKey({ deviceId, endpointId, sessionId }: CacheTarget): string {
  if (!endpointId) return makePwaDeviceId(deviceId);
  if (!sessionId) return makePwaEndpointId(deviceId, endpointId);
  return makeTimelineScopeId({ deviceId, endpointId, sessionId, leafId: null });
}

function draftKeys(drafts: DraftMap): string[] {
  const keys: string[] = [];
  for (const [key, text] of Object.entries(drafts)) {
    if (!text || key === NEW_SESSION_DRAFT_KEY || legacyNewSessionTarget(key)) continue;
    const parts: unknown = JSON.parse(key);
    if (!Array.isArray(parts) || parts.length !== 4) return ["*"];
    const [deviceId, type, slot, sessionId] = parts;
    if (type === "new-worktree") continue;
    const endpointId = type === "resume" ? slot : type;
    if (typeof deviceId !== "string" || typeof endpointId !== "string" || (sessionId !== null && typeof sessionId !== "string")) return ["*"];
    keys.push(cacheTargetKey({ deviceId, endpointId, sessionId: sessionId ?? undefined }));
  }
  return keys;
}

/** 只登记关联身份。未启动的独立新建稿没有现存历史；已发出但尚无槽位的意图先保护整台电脑。 */
export function historyProtectionKeys(input: HistoryProtection): string[] {
  try {
    const keys = new Set([...input.active, ...input.files, ...input.pending].map(cacheTargetKey));
    if (input.viewing) keys.add(cacheTargetKey(input.viewing));
    for (const key of draftKeys(input.drafts)) keys.add(key);
    for (const launch of input.launching) {
      if (launch?.slot) keys.add(cacheTargetKey({ deviceId: launch.deviceId, endpointId: launch.slot.slot_id, sessionId: launch.slot.session_id }));
    }
    for (const { deviceId, slotId, sessionId } of input.operations()) {
      keys.add(cacheTargetKey({ deviceId, endpointId: slotId, sessionId }));
    }
    return [...keys].sort();
  } catch { return ["*"]; }
}

/** 最后一页关闭后文字仍可保留，不能只查活页登记。 */
export function storedDraftGuards(): string[] {
  try { return draftKeys(readStoredDrafts(Date.now(), true)); }
  catch { return ["*"]; }
}
