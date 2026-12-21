export const READER_WIDTH_KEY = "pi-deck-reader-width";
export const READER_MIN_WIDTH = 360;
export const SPLIT_CHAT_MIN_WIDTH = 360;
const PREFERRED_CHAT_MAX_WIDTH = 480;
const DEFAULT_READER_SHARE = 0.60;
const PREFERRED_CHAT_SHARE = 0.46;

export function parseReaderWidth(stored: string | null): number | null {
  try {
    const value: unknown = stored === null ? null : JSON.parse(stored);
    return typeof value === "number" && Number.isFinite(value) && value >= READER_MIN_WIDTH ? value : null;
  } catch { return null; }
}

export function readerWidthRange(workspaceWidth: number, safeLeft: number, safeRight: number, sidebarWidth: number) {
  const available = workspaceWidth - safeLeft - safeRight - sidebarWidth;
  const max = available - SPLIT_CHAT_MIN_WIDTH;
  const chatGoal = Math.min(PREFERRED_CHAT_MAX_WIDTH, Math.round(available * PREFERRED_CHAT_SHARE));
  const preferred = Math.min(Math.round(available * DEFAULT_READER_SHARE), available - chatGoal);
  return {
    fits: max >= READER_MIN_WIDTH,
    cap: Math.max(READER_MIN_WIDTH, max),
    defaultWidth: Math.max(READER_MIN_WIDTH, Math.min(preferred, max)),
  };
}
