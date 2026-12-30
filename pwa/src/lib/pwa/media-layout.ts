const MAX_WIDTH = 560;
const MAX_HEIGHT = 420;
const VIEWPORT_HEIGHT_FRACTION = 0.54;
const GAP = 4;
const TILE_MIN_EDGE = 88;
const SINGLE_MIN_WIDTH = 160;
const WIDE_RATIO = 3;
const TALL_RATIO = 1 / WIDE_RATIO;
const FOLD_AT = 10;
const FOLDED_THUMBNAILS = 8;
const EXPAND_ROW_HEIGHT = 44;

type Size = { width: number; height: number };
type Tile = Size & { x: number; y: number; hidden?: number };
type Layout = Size & { tiles: Tile[] };

function mediaBounds(width: number, viewportHeight: number): Size {
  return {
    width: Math.max(0, Math.min(width, MAX_WIDTH)),
    height: Math.max(0, Math.min(viewportHeight * VIEWPORT_HEIGHT_FRACTION, MAX_HEIGHT)),
  };
}

function fit(ratio: number, bounds: Size): Size {
  return {
    width: Math.min(bounds.width, bounds.height * ratio),
    height: Math.min(bounds.height, bounds.width / ratio),
  };
}

export function specialRatio(ratio: number): boolean {
  return ratio > WIDE_RATIO || ratio < TALL_RATIO;
}

export function singleMediaLayout(ratio: number, width: number, viewportHeight: number): Size & { compact: boolean } {
  const size = fit(ratio, mediaBounds(width, viewportHeight));
  return { ...size, compact: specialRatio(ratio) || size.width < SINGLE_MIN_WIDTH || size.height < TILE_MIN_EDGE };
}

function usable({ width, height }: Size): boolean {
  return width >= TILE_MIN_EDGE && height >= TILE_MIN_EDGE;
}

function equalHeightRow(ratios: readonly number[], bounds: Size): Tile[] | undefined {
  const available = bounds.width - (ratios.length - 1) * GAP;
  if (available <= 0) return;

  const height = Math.min(bounds.height, available / ratios.reduce((sum, ratio) => sum + ratio, 0));
  if (height < TILE_MIN_EDGE) return;

  let x = 0;
  const row = ratios.map((ratio) => {
    const width = height * ratio;
    const tile = { x, y: 0, width, height };
    x += width + GAP;
    return tile;
  });
  return row.every(usable) ? row : undefined;
}

function stackedRight(left: number, top: number, bottom: number, bounds: Size): Tile[] | undefined {
  if (bounds.width <= GAP || bounds.height <= GAP) return;

  // 右侧两件等宽；扣除纵向间距后，两件总高度与左侧等高。
  const stackHeightPerWidth = 1 / top + 1 / bottom;
  const rightWidth = Math.min(
    (bounds.width - GAP * (1 + left)) / (1 + left * stackHeightPerWidth),
    (bounds.height - GAP) / stackHeightPerWidth,
  );
  if (rightWidth < TILE_MIN_EDGE) return;

  const upperHeight = rightWidth / top;
  const lowerHeight = rightWidth / bottom;
  const height = upperHeight + GAP + lowerHeight;
  const leftWidth = height * left;
  const tiles = [
    { x: 0, y: 0, width: leftWidth, height },
    { x: leftWidth + GAP, y: 0, width: rightWidth, height: upperHeight },
    { x: leftWidth + GAP, y: upperHeight + GAP, width: rightWidth, height: lowerHeight },
  ];
  return tiles.every(usable) ? tiles : undefined;
}

function threeTiles([first, second, third]: readonly number[], bounds: Size): Tile[] | undefined {
  if (first < 1 && second > 1 && third > 1) return stackedRight(first, second, third, bounds);
  if (first < 1 && second < 1 && third < 1) return equalHeightRow([first, second, third], bounds);
  if (first <= 1) return;

  const top = fit(first, bounds);
  if (!usable(top)) return;

  const bottom = equalHeightRow([second, third], bounds);
  return bottom && [{ x: 0, y: 0, ...top }, ...bottom.map((tile) => ({ ...tile, y: top.height + GAP }))];
}

type RowPlan = {
  tiles: Tile[];
  singles: number;
  endsAlone: boolean;
  rows: number;
};

function betterRows(candidate: RowPlan, best: RowPlan): boolean {
  if (candidate.singles !== best.singles) return candidate.singles < best.singles;
  if (candidate.endsAlone !== best.endsAlone) return !candidate.endsAlone;
  if (candidate.rows !== best.rows) return candidate.rows < best.rows;
  return candidate.tiles.length > best.tiles.length;
}

function ordinaryRows(ratios: readonly number[], bounds: Size, hidden: number): Tile[] {
  const preferFillingLastRow = ratios.length > 4;
  const maxColumns = preferFillingLastRow ? 3 : 2;
  const plans: RowPlan[] = [];

  // 从末行向前比较可用行，避免贪心排三件后把最后一件挤成单行。
  for (let index = ratios.length - 1; index >= 0; index -= 1) {
    const remaining = ratios.length - index;
    const expandRow = remaining === 1 && hidden > 0;
    const size = expandRow
      ? { width: bounds.width, height: Math.min(EXPAND_ROW_HEIGHT, bounds.height) }
      : fit(ratios[index], bounds);
    const next = plans[index + 1];
    let best: RowPlan = {
      tiles: [{ x: 0, y: 0, ...size }],
      singles: 1 + (next?.singles ?? 0),
      endsAlone: next?.endsAlone ?? preferFillingLastRow,
      rows: 1 + (next?.rows ?? 0),
    };
    for (let columns = Math.min(maxColumns, remaining); columns >= 2; columns -= 1) {
      const suffix = plans[index + columns];
      const tiles = equalHeightRow(ratios.slice(index, index + columns), bounds);
      if (!tiles) continue;

      const candidate: RowPlan = {
        tiles,
        singles: suffix?.singles ?? 0,
        endsAlone: suffix?.endsAlone ?? false,
        rows: 1 + (suffix?.rows ?? 0),
      };
      if (betterRows(candidate, best)) best = candidate;
    }
    plans[index] = best;
  }

  const tiles: Tile[] = [];
  let y = 0;
  for (let index = 0; index < ratios.length;) {
    const row = plans[index].tiles;
    for (const tile of row) tiles.push({ ...tile, y });
    index += row.length;
    y += row[0].height + GAP;
  }
  return tiles;
}

export function mediaLayout(ratios: readonly number[], width: number, viewportHeight: number, expanded: boolean): Layout {
  const bounds = mediaBounds(width, viewportHeight);
  if (!ratios.length || !bounds.width || !bounds.height) return { width: 0, height: 0, tiles: [] };

  const hidden = !expanded && ratios.length >= FOLD_AT ? ratios.length - FOLDED_THUMBNAILS : 0;
  const visible = hidden ? ratios.slice(0, FOLDED_THUMBNAILS + 1) : ratios;
  const preferred = visible.length === 3 ? threeTiles(visible, bounds) : undefined;
  const tiles = preferred ?? ordinaryRows(visible, bounds, hidden);
  if (hidden) tiles[tiles.length - 1].hidden = hidden;

  const height = tiles.reduce((bottom, tile) => Math.max(bottom, tile.y + tile.height), 0);
  return { width: bounds.width, height, tiles };
}
