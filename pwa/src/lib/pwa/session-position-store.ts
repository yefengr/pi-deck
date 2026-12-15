import { anchorFromLocator } from "./timeline-viewport-anchor";
import type { TimelineSessionPosition } from "./use-timeline-viewport";
import type { TimelinePreviewTarget } from "./timeline-runtime";
import type { TimelineBranchCheckpoint } from "./timeline-store";

export type StoredViewportPosition = { following: true } | { following: false; row: string; block: number | null; rowOffsetTop: number; offsetTop: number };
export type SavedSessionPosition = TimelineSessionPosition | StoredViewportPosition;
export type ReadingPosition = StoredViewportPosition & {
  runtime?: string;
  anchorEvent?: TimelineBranchCheckpoint;
  boundary?: TimelineBranchCheckpoint;
  unread?: string[];
  uncertain?: boolean;
};

export const SESSION_POSITION_STORAGE_KEY = "pi-deck-session-positions";
export const SESSION_POSITION_MAX_ENTRIES = 50;
export const MAX_UNREAD_GROUPS = 160;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const validMark = (mark?: TimelineBranchCheckpoint) => mark === undefined || (mark && Number.isSafeInteger(mark.eventSeq)
  && mark.eventSeq > 0 && typeof mark.eventId === "string" && mark.eventId.length > 0);

export function positionKey({ deviceId, endpointId, sessionId }: TimelinePreviewTarget): string {
  return `${deviceId}\u0000${endpointId}\u0000${sessionId}`;
}

function validPosition(value: unknown): value is ReadingPosition {
  if (!value || typeof value !== "object") return false;
  const p = value as ReadingPosition;
  if (!validMark(p.anchorEvent) || !validMark(p.boundary) || (p.runtime !== undefined && typeof p.runtime !== "string")
    || (p.uncertain !== undefined && typeof p.uncertain !== "boolean")
    || (p.unread !== undefined && (!Array.isArray(p.unread) || p.unread.length > MAX_UNREAD_GROUPS || p.unread.some(id => typeof id !== "string")))) return false;
  return p.following === true || (p.following === false && typeof p.row === "string" && p.row !== ""
    && (p.block === null || (Number.isSafeInteger(p.block) && p.block >= 0)) && finite(p.rowOffsetTop) && finite(p.offsetTop));
}

export function toStoredPosition(position: TimelineSessionPosition): StoredViewportPosition | null {
  if (position.following) return { following: true };
  const locator = position.anchor.rowLocator;
  if (!locator) return null;
  return { following: false, row: locator.key, block: locator.blockIndex, rowOffsetTop: position.anchor.rowOffsetTop, offsetTop: position.anchor.offsetTop };
}

export function isStoredPosition(position: SavedSessionPosition): position is StoredViewportPosition {
  return position.following || "row" in position;
}

export function fromStoredPosition(list: HTMLDivElement, stored: StoredViewportPosition): TimelineSessionPosition {
  if (stored.following) return { following: true };
  return { following: false, anchor: anchorFromLocator(list, { attribute: "data-viewport-row", key: stored.row, blockIndex: stored.block }, stored.rowOffsetTop, stored.offsetTop) };
}

/** 只保存行定位信息和已读边界；每次写前重读，避免其他标签页刚保存的位置被旧副本覆盖。 */
export class SessionPositionStore {
  private entries = new Map<string, ReadingPosition>();
  private cleared = false;
  private memoryOnly = false;

  private refresh() {
    if (this.memoryOnly || this.cleared || typeof window === "undefined") return;
    try {
      const raw = window.localStorage.getItem(SESSION_POSITION_STORAGE_KEY);
      const parsed: unknown = raw && JSON.parse(raw);
      this.entries.clear();
      if (Array.isArray(parsed)) for (const pair of parsed.slice(-SESSION_POSITION_MAX_ENTRIES)) {
        if (Array.isArray(pair) && typeof pair[0] === "string" && validPosition(pair[1])) this.entries.set(pair[0], pair[1]);
      }
    } catch (error) {
      if (error instanceof SyntaxError) this.entries.clear();
      else this.memoryOnly = true;
    }
  }

  get(key: string): ReadingPosition | undefined {
    this.refresh();
    return this.entries.get(key);
  }

  set(key: string, position: ReadingPosition | null): void {
    if (this.cleared) return;
    this.refresh();
    this.entries.delete(key);
    if (position) this.entries.set(key, position);
    while (this.entries.size > SESSION_POSITION_MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
    this.persist();
  }

  removeDevice(deviceId: string): void {
    this.refresh();
    for (const key of this.entries.keys()) if (key.startsWith(`${deviceId}\u0000`)) this.entries.delete(key);
    this.persist();
  }

  clear(): void {
    this.cleared = true;
    this.entries.clear();
    this.persist();
  }

  private persist(): void {
    try {
      if (this.entries.size === 0) window.localStorage.removeItem(SESSION_POSITION_STORAGE_KEY);
      else window.localStorage.setItem(SESSION_POSITION_STORAGE_KEY, JSON.stringify([...this.entries]));
    } catch { this.memoryOnly = true; }
  }
}
