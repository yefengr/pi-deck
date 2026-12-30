import { describe, expect, test } from "vitest";
import { mediaLayout, singleMediaLayout, specialRatio } from "./media-layout";

const widescreen = 16 / 9;
const epsilon = 1e-7;
const squares = (count: number) => Array<number>(count).fill(1);

function rowLengths({ tiles }: ReturnType<typeof mediaLayout>): number[] {
  const rows = new Map<number, number>();
  for (const tile of tiles) rows.set(tile.y, (rows.get(tile.y) ?? 0) + 1);
  return [...rows.values()];
}

function expectGeometry(ratios: readonly number[], width: number, viewportHeight: number, expanded: boolean): void {
  const layout = mediaLayout(ratios, width, viewportHeight, expanded);
  const hidden = !expanded && ratios.length >= 10 ? ratios.length - 8 : 0;
  expect(layout.tiles).toHaveLength(hidden ? 9 : ratios.length);
  expect(layout.width).toBeLessThanOrEqual(Math.min(width, 560));
  expect(layout.height).toBeCloseTo(Math.max(...layout.tiles.map((tile) => tile.y + tile.height)));
  for (const [index, tile] of layout.tiles.entries()) {
    expect(tile.width).toBeGreaterThan(0);
    expect(tile.height).toBeGreaterThan(0);
    expect(tile.height).toBeLessThanOrEqual(Math.min(viewportHeight * 0.54, 420) + epsilon);
    expect(tile.x).toBeGreaterThanOrEqual(0);
    expect(tile.y).toBeGreaterThanOrEqual(0);
    expect(tile.x + tile.width).toBeLessThanOrEqual(layout.width + epsilon);
    expect(tile.y + tile.height).toBeLessThanOrEqual(layout.height + epsilon);
    if (hidden && index === layout.tiles.length - 1) {
      expect(tile.hidden).toBe(hidden);
    } else {
      expect(tile.hidden).toBeUndefined();
      expect(tile.width / tile.height).toBeCloseTo(ratios[index], 8);
    }
    for (const earlier of layout.tiles.slice(0, index)) {
      expect(Math.max(tile.x - earlier.x - earlier.width, tile.y - earlier.y - earlier.height)).toBeGreaterThanOrEqual(4 - epsilon);
    }
  }
}

describe("single media geometry", () => {
  test("fits portrait, landscape and short viewports without changing the aspect ratio", () => {
    expect(singleMediaLayout(720 / 1280, 720, 900)).toEqual({ width: 236.25, height: 420, compact: false });
    expect(singleMediaLayout(2, 800, 900)).toEqual({ width: 560, height: 280, compact: false });
    expect(singleMediaLayout(2, 320, 200)).toEqual({ width: 216, height: 108, compact: false });
    expect(singleMediaLayout(2, 320, 150)).toEqual({ width: 162, height: 81, compact: true });
  });

  test("uses strict intrinsic aspect and fitted-size thresholds", () => {
    expect([1 / 3 - epsilon, 1 / 3, 1, 3, 3 + epsilon].map(specialRatio)).toEqual([true, false, false, false, true]);
    expect(singleMediaLayout(4, 560, 900)).toEqual({ width: 560, height: 140, compact: true });
    expect(singleMediaLayout(1 / 4, 560, 900)).toEqual({ width: 105, height: 420, compact: true });
    expect(singleMediaLayout(1, 160, 900).compact).toBe(false);
    expect(singleMediaLayout(1, 160 - epsilon, 900).compact).toBe(true);
    expect(singleMediaLayout(2, 176, 900).compact).toBe(false);
    expect(singleMediaLayout(2, 176 - epsilon, 900).compact).toBe(true);
  });
});

describe("ordered media group geometry", () => {
  test("follows the two-landscape side-by-side cutoff and left-aligns height-capped rows", () => {
    const ratios = [widescreen, widescreen];
    expect(mediaLayout(ratios, 358, 900, false).tiles).toEqual([
      { x: 0, y: 0, width: 177, height: 99.5625 },
      { x: 181, y: 0, width: 177, height: 99.5625 },
    ]);
    expect(mediaLayout(ratios, 288, 900, false).tiles).toEqual([
      { x: 0, y: 0, width: 288, height: 162 },
      { x: 0, y: 166, width: 288, height: 162 },
    ]);
    expect(mediaLayout([1, 1.5], 560, 200, false).tiles).toEqual([
      { x: 0, y: 0, width: 108, height: 108 },
      { x: 112, y: 0, width: 162, height: 108 },
    ]);
    expect(rowLengths(mediaLayout([2, 0.5], 560, 200, false))).toEqual([1, 1]);
    expect(rowLengths(mediaLayout([1, 1], 180, 900, false))).toEqual([2]);
    expect(rowLengths(mediaLayout([1, 1], 180 - epsilon, 900, false))).toEqual([1, 1]);
  });

  test("prefers left-one/right-two, top-one/bottom-two and three portrait columns when they fit", () => {
    const ratios = [0.6, widescreen, 1.4];
    const { tiles: [left, upper, lower] } = mediaLayout(ratios, 430, 900, false);
    expect([left.y, upper.y]).toEqual([0, 0]);
    expect(upper.x).toBe(left.width + 4);
    expect(lower.x).toBe(upper.x);
    expect(lower.y).toBe(upper.height + 4);
    expect(lower.width).toBe(upper.width);
    expect(lower.y + lower.height).toBeCloseTo(left.height);
    expectGeometry(ratios, 430, 900, false);
    const capped = mediaLayout(ratios, 430, 540, false);
    expect(capped.height).toBeCloseTo(540 * 0.54);
    expect(capped.tiles[0].height).toBeCloseTo(capped.height);
    expect(capped.tiles[1].x + capped.tiles[1].width).toBeLessThan(capped.width);
    expect(rowLengths(mediaLayout(ratios, 220, 900, false))).toEqual([1, 1, 1]);
    expect(rowLengths(mediaLayout([1.7, 1 / 2, 2 / 3], 390, 900, false))).toEqual([1, 2]);
    expect(rowLengths(mediaLayout([0.5, 0.6, 0.7], 560, 900, false))).toEqual([3]);
    expect(rowLengths(mediaLayout([0.7, 0.7, 0.7], 250, 900, false))).toEqual([2, 1]);
  });

  test("prefers pairs for four and avoids avoidable singleton rows for larger groups", () => {
    expect(rowLengths(mediaLayout(squares(4), 560, 900, false))).toEqual([2, 2]);
    expect(rowLengths(mediaLayout(squares(5), 560, 900, false))).toEqual([3, 2]);
    expect(rowLengths(mediaLayout(squares(6), 560, 900, false))).toEqual([3, 3]);
    expect(rowLengths(mediaLayout(squares(7), 560, 900, false))).toEqual([3, 2, 2]);
    expect(rowLengths(mediaLayout(squares(9), 560, 900, false))).toEqual([3, 3, 3]);
    expect(rowLengths(mediaLayout([1, 1, 1, 2, 1.5, 1.5], 360, 900, false))).toEqual([2, 2, 2]);
  });

  test("folds at ten, counts from the ninth item and uses a full-width button when alone", () => {
    const ratios = [...squares(8), 1.5, 1.1, 1.2, 1.3];
    const nine = mediaLayout(ratios.slice(0, 9), 560, 900, false);
    expect(nine.tiles.at(-1)?.hidden).toBeUndefined();
    expect(mediaLayout(ratios.slice(0, 10), 560, 900, false).tiles.at(-1)?.hidden).toBe(2);
    const folded = mediaLayout(ratios, 560, 900, false);
    expect(folded.tiles).toEqual([...nine.tiles.slice(0, 8), { ...nine.tiles[8], hidden: 4 }]);
    const expanded = mediaLayout(ratios, 560, 900, true);
    expect(expanded.tiles).toHaveLength(12);
    expect(expanded.tiles.every((tile) => tile.hidden === undefined)).toBe(true);
    const narrow = mediaLayout(ratios, 64, 900, false);
    const preceding = narrow.tiles[7];
    expect(narrow.tiles.at(-1)).toEqual({ x: 0, y: preceding.y + preceding.height + 4, width: 64, height: 44, hidden: 4 });
  });

  test("reflows placeholders when actual ratios arrive and returns no geometry without space", () => {
    expect(rowLengths(mediaLayout([1, 1], 288, 900, false))).toEqual([2]);
    expect(rowLengths(mediaLayout([widescreen, widescreen], 288, 900, false))).toEqual([1, 1]);
    expect(mediaLayout([], 560, 900, false)).toEqual({ width: 0, height: 0, tiles: [] });
    expect(mediaLayout([1, 1], 0, 900, false)).toEqual({ width: 0, height: 0, tiles: [] });
    expect(mediaLayout([1, 1], 560, 0, false)).toEqual({ width: 0, height: 0, tiles: [] });
  });

  test.each([2, 87, 288, 358, 560, 720])("keeps ordered, uncropped and separated tiles at %dpx", (width) => {
    const ratios = [0.51, 1.62, 2.99, 1.21, 0.83, 0.34, 0.93, 1, 1.33, 2, 1.17, 0.57];
    for (const viewportHeight of [80, 160, 390, 900]) {
      for (const count of [1, 2, 3, 4, 6, 9, 10, 12]) {
        for (const expanded of [true, false]) expectGeometry(ratios.slice(0, count), width, viewportHeight, expanded);
      }
    }
  });
});
