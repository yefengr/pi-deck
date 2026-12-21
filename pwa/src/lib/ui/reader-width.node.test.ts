import { expect, test } from "vitest";
import { parseReaderWidth, readerWidthRange } from "./reader-width";

test.each([
  [1000, 360, 360], [1180, 486, 540], [1440, 680, 800], [1920, 984, 1280],
])("matches the specified default and maximum at desktop width %s", (width, defaultWidth, cap) => {
  expect(readerWidthRange(width, 0, 0, 280)).toEqual({ fits: true, defaultWidth, cap });
});

test.each([[719, false, 360], [720, true, 360], [721, true, 361]])("uses the usable width after both safe insets and the actual sidebar: %s", (available, fits, cap) => {
  const safeLeft = 24;
  const safeRight = 32;
  const sidebar = 280;
  expect(readerWidthRange(available + safeLeft + safeRight + sidebar, safeLeft, safeRight, sidebar)).toMatchObject({ fits, cap });
});

test("keeps the sidebar independent of the reader and supports a collapsed sidebar", () => {
  expect(readerWidthRange(1024, 0, 0, 280).fits).toBe(true);
  expect(readerWidthRange(1024, 0, 0, 360).fits).toBe(false);
  expect(readerWidthRange(768, 0, 0, 0)).toEqual({ fits: true, defaultWidth: 408, cap: 408 });
});

test.each([null, "null", "false", "[]", "{}", '"720"', "NaN", "1e+3000", "359.999", "{"])("ignores missing or invalid width %s", (stored) => {
  expect(parseReaderWidth(stored)).toBeNull();
});

test.each([360, 486.5, 1500, 4000])("preserves width %s without imposing a fixed upper limit", (width) => {
  expect(parseReaderWidth(JSON.stringify(width))).toBe(width);
});
