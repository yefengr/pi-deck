import { parseReaderWidth, readerWidthRange, READER_MIN_WIDTH, READER_WIDTH_KEY } from "@/lib/ui/reader-width";
import { useStoredPanelWidth } from "./use-sidebar-width";

const readerPreference = { key: READER_WIDTH_KEY, parse: parseReaderWidth, reset: null, min: READER_MIN_WIDTH, direction: -1 } as const;

export function useReaderWidth(
  space: { width: number; safeLeft: number; safeRight: number; desktop: boolean },
  sidebarWidth: number,
  active: boolean,
  interactive: boolean,
) {
  const { fits, cap, defaultWidth } = readerWidthRange(space.width, space.safeLeft, space.safeRight, sidebarWidth);
  const split = space.desktop && fits;
  return { ...useStoredPanelWidth(readerPreference, cap, defaultWidth, split && active && interactive && cap > READER_MIN_WIDTH), split };
}
