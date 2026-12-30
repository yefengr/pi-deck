const READABLE_BLOCK_SELECTOR = "p, li, pre, blockquote, h1, h2, h3, h4, h5, h6, table, figure, .pwa-stream-text";
/** 只识别显式声明的顶层语义行，不让视觉 class 或包装标签决定阅读位置。 */
const ROW_ATTRIBUTE = "data-viewport-row";
const CONTENT_ROW_SELECTOR = `[${ROW_ATTRIBUTE}]`;
const GROUP_ATTRIBUTE = "data-media-members";
const MEDIA_KEY_ATTRIBUTE = "data-media-key";
const DELIVERY_SELECTOR = `[data-publication-id], [${GROUP_ATTRIBUTE}]`;
const EXCLUDED_SELECTOR = "[hidden], [aria-hidden='true']";

export type RowLocator = {
  attribute: "data-viewport-row";
  key: string;
  blockIndex: number | null;
};

export type TimelineViewportAnchor = {
  list: HTMLDivElement;
  element: HTMLElement;
  offsetTop: number;
  rowElement: HTMLElement;
  rowOffsetTop: number;
  rowLocator: RowLocator | null;
  scrollTop: number;
  preserveScrollTopFallback: boolean;
  beforeDeliveryMove?: { row: HTMLElement; key: string; offsetTop: number };
};

function isUsableElement(list: HTMLDivElement, element: HTMLElement): boolean {
  return element.isConnected && list.contains(element) && element.closest(EXCLUDED_SELECTOR) === null;
}

function isVisibleInList(list: HTMLDivElement, element: HTMLElement, listTop: number, listBottom: number, requireHeight = false): boolean {
  if (!isUsableElement(list, element)) return false;
  const rect = element.getBoundingClientRect();
  return (!requireHeight || rect.height > 0) && rect.bottom > listTop && rect.top < listBottom;
}

function rowLocator(row: HTMLElement, element: HTMLElement, mediaKey: string | null): RowLocator | null {
  const key = mediaKey ?? row.getAttribute(ROW_ATTRIBUTE);
  if (!key) return null;
  const blockIndex = mediaKey || element === row ? -1 : [...row.querySelectorAll<HTMLElement>(READABLE_BLOCK_SELECTOR)].indexOf(element);
  return { attribute: ROW_ATTRIBUTE, key, blockIndex: blockIndex < 0 ? null : blockIndex };
}

function groupContainsKey(row: HTMLElement, key: string): boolean {
  const raw = row.getAttribute(GROUP_ATTRIBUTE);
  if (raw === null) return false;
  try {
    const keys: unknown = JSON.parse(raw);
    return Array.isArray(keys) && keys.includes(key);
  } catch { return false; }
}

function findLocatedRow(list: HTMLDivElement, key: string, allowGroup: boolean): HTMLElement | null {
  const rows = [...list.children];
  const find = (matches: (row: HTMLElement) => boolean) => rows.find((row): row is HTMLElement => row instanceof HTMLElement
    && row.hasAttribute(ROW_ATTRIBUTE) && matches(row) && isUsableElement(list, row));
  return find(row => row.getAttribute(ROW_ATTRIBUTE) === key)
    ?? (allowGroup ? find(row => groupContainsKey(row, key)) : undefined) ?? null;
}

const hasBox = (rect: DOMRect) => rect.width > 0 || rect.height > 0;
const mediaMembers = (row: HTMLElement) => [...row.querySelectorAll<HTMLElement>(`[${MEDIA_KEY_ATTRIBUTE}]`)];

/**
 * 列表直接子元素都在文档流中自上而下排列，底边随位置单调递增；二分找到第一个底边进入视口的子元素，
 * 长会话中每次滚动不必从第一行逐行测量。没有布局盒的子元素（如 display: none）报告 0 尺寸、位置不可比较，
 * 取区间内其后最近的有盒子元素代替；其前的子元素仍由调用方从返回位置起按原条件逐个判断。
 */
function firstChildReachingViewport(children: HTMLCollection, listTop: number): number {
  let low = 0;
  let high = children.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    let probe = middle;
    let rect = children[probe]!.getBoundingClientRect();
    while (!hasBox(rect) && probe + 1 < high) rect = children[++probe]!.getBoundingClientRect();
    if (!hasBox(rect)) { high = middle; continue; }
    if (rect.bottom <= listTop) low = probe + 1;
    else high = middle;
  }
  return low;
}

export function captureTimelineViewportAnchor(
  list: HTMLDivElement,
  preserveScrollTopFallback = false,
): TimelineViewportAnchor | null {
  const listTop = list.getBoundingClientRect().top;
  const listBottom = list.clientHeight > 0 ? listTop + list.clientHeight : Number.POSITIVE_INFINITY;
  const visible = (element: HTMLElement) => isVisibleInList(list, element, listTop, listBottom);
  // 先确定可见行，避免为了找正文跳过视口顶部的折叠工具或 Thinking。
  const children = list.children;
  let rowElement: HTMLElement | null = null;
  for (let index = firstChildReachingViewport(children, listTop); index < children.length && rowElement === null; index += 1) {
    const child = children[index];
    if (!(child instanceof HTMLElement)) continue;
    if (child.matches(CONTENT_ROW_SELECTOR) && visible(child)) rowElement = child;
    else {
      // 越过视口底边后不会再有可见行。
      const rect = child.getBoundingClientRect();
      if (hasBox(rect) && rect.top >= listBottom) break;
    }
  }
  if (!rowElement) return null;
  // 顶端只露出一部分交付时，记录紧随其后的可见行。只有交付实际跨过它才改用该行。
  let beforeDeliveryMove: TimelineViewportAnchor["beforeDeliveryMove"];
  if (rowElement.matches(DELIVERY_SELECTOR)) {
    for (let next = rowElement.nextElementSibling; next; next = next.nextElementSibling) {
      if (!(next instanceof HTMLElement)) continue;
      const rect = next.getBoundingClientRect();
      if (rect.top >= listBottom) break;
      const key = next.getAttribute(ROW_ATTRIBUTE);
      if (!key || next.matches(DELIVERY_SELECTOR) || !visible(next)) continue;
      beforeDeliveryMove = { row: next, key, offsetTop: rect.top - listTop };
      break;
    }
  }
  const group = rowElement.hasAttribute(GROUP_ATTRIBUTE);
  // 书签用可见成员的原事件键，不用首件替代屏外的成员；行偏移仍用于成员收起时回退。
  const element = (group
    ? mediaMembers(rowElement).find(member => isVisibleInList(list, member, listTop, listBottom, true))
    : [...rowElement.querySelectorAll<HTMLElement>(READABLE_BLOCK_SELECTOR)].find(visible)) ?? rowElement;
  const mediaKey = group && element !== rowElement ? element.getAttribute(MEDIA_KEY_ATTRIBUTE) : null;
  return {
    list,
    element,
    offsetTop: element.getBoundingClientRect().top - listTop,
    rowElement,
    rowOffsetTop: rowElement.getBoundingClientRect().top - listTop,
    rowLocator: rowLocator(rowElement, element, mediaKey),
    beforeDeliveryMove,
    scrollTop: list.scrollTop,
    preserveScrollTopFallback,
  };
}

/**
 * 只凭行标识与偏移构造锚点（页面重载后读回的阅读位置）：原 DOM 节点已不存在，
 * 用未挂载的占位节点代替，恢复时走行标识定位；该行尚未加载时恢复失败，由调用方保留到它出现。
 */
export function anchorFromLocator(list: HTMLDivElement, locator: RowLocator, rowOffsetTop: number, offsetTop: number): TimelineViewportAnchor {
  const detached = list.ownerDocument.createElement("div");
  return { list, element: detached, offsetTop, rowElement: detached, rowOffsetTop, rowLocator: locator, scrollTop: list.scrollTop, preserveScrollTopFallback: false };
}

function isCurrentRow(list: HTMLDivElement, row: HTMLElement, key: string, allowGroup = false): boolean {
  return row.parentElement === list && isUsableElement(list, row) && (row.getAttribute(ROW_ATTRIBUTE) === key
    || (allowGroup && row.hasAttribute(ROW_ATTRIBUTE) && groupContainsKey(row, key)));
}

function mediaAnchorDelta(list: HTMLDivElement, target: HTMLElement, offset: number): number {
  const rect = target.getBoundingClientRect();
  // 收起长组或拆成更矮的单件时，不能沿用会让目标整个滑出视口的偏移。
  const visibleOffset = offset <= -rect.height || (list.clientHeight > 0 && offset >= list.clientHeight) ? 0 : offset;
  return rect.top - list.getBoundingClientRect().top - visibleOffset;
}

/** 定位前先测量，避免为了判断是否恢复旧位置而把滚动条写到旧行再写回来。 */
export function timelineAnchorDelta(list: HTMLDivElement, anchor: TimelineViewportAnchor): number | null {
  if (anchor.list !== list) return null;

  const locator = anchor.rowLocator;
  const sameRow = locator !== null && isCurrentRow(list, anchor.rowElement, locator.key, true);
  const row = sameRow ? anchor.rowElement : locator && findLocatedRow(list, locator.key, true);
  if (!row || !locator) return anchor.preserveScrollTopFallback ? anchor.scrollTop - list.scrollTop : null;

  const adjacent = anchor.beforeDeliveryMove;
  if (adjacent) {
    const text = isCurrentRow(list, adjacent.row, adjacent.key) ? adjacent.row : findLocatedRow(list, adjacent.key, false);
    if (text && (row.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_PRECEDING)) {
      return text.getBoundingClientRect().top - list.getBoundingClientRect().top - adjacent.offsetTop;
    }
  }
  const sameElement = sameRow && row.contains(anchor.element) && isUsableElement(list, anchor.element);
  if (row.hasAttribute(GROUP_ATTRIBUTE)) {
    if (sameElement && anchor.element === row) return mediaAnchorDelta(list, row, anchor.rowOffsetTop);
    const matches = (tile: HTMLElement) => tile.getAttribute(MEDIA_KEY_ATTRIBUTE) === locator.key
      && isUsableElement(list, tile) && tile.getBoundingClientRect().height > 0;
    const member = sameElement && matches(anchor.element) ? anchor.element : mediaMembers(row).find(matches);
    return mediaAnchorDelta(list, member ?? row, member ? anchor.offsetTop : anchor.rowOffsetTop);
  }
  // 从组内成员拆回单件时，同一个原事件键重新变成顶层行。
  if (locator.blockIndex === null && row.hasAttribute("data-publication-id")
    && (anchor.offsetTop !== anchor.rowOffsetTop || anchor.rowElement.hasAttribute(GROUP_ATTRIBUTE))) {
    return mediaAnchorDelta(list, row, anchor.offsetTop);
  }
  if (sameElement) return anchor.element.getBoundingClientRect().top - list.getBoundingClientRect().top - anchor.offsetTop;
  const block = locator.blockIndex === null ? null : row.querySelectorAll<HTMLElement>(READABLE_BLOCK_SELECTOR)[locator.blockIndex];
  const target = block && isUsableElement(list, block) ? block : row;
  return target.getBoundingClientRect().top - list.getBoundingClientRect().top - (target === row ? anchor.rowOffsetTop : anchor.offsetTop);
}

export function restoreTimelineViewportAnchor(list: HTMLDivElement, anchor: TimelineViewportAnchor): boolean {
  const delta = timelineAnchorDelta(list, anchor);
  if (delta === null) return false;
  if (Math.abs(delta) > 0.5) list.scrollTop += delta;
  return true;
}
