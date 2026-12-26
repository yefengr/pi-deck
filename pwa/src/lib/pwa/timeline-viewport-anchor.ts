const READABLE_BLOCK_SELECTOR = "p, li, pre, blockquote, h1, h2, h3, h4, h5, h6, table, figure, .pwa-stream-text";
/** 只识别显式声明的顶层语义行，不让视觉 class 或包装标签决定阅读位置。 */
const CONTENT_ROW_SELECTOR = "[data-viewport-row]";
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
  beforeDeliveryMove?: { row: HTMLElement; offsetTop: number };
};

function isUsableElement(list: HTMLDivElement, element: HTMLElement): boolean {
  return element.isConnected && list.contains(element) && element.closest(EXCLUDED_SELECTOR) === null;
}

function isVisibleInList(list: HTMLDivElement, element: HTMLElement, listTop: number, listBottom: number): boolean {
  if (!isUsableElement(list, element)) return false;
  const rect = element.getBoundingClientRect();
  return rect.bottom > listTop && rect.top < listBottom;
}

function rowLocator(row: HTMLElement, element: HTMLElement): RowLocator | null {
  const attribute = "data-viewport-row";
  const key = row.getAttribute(attribute);
  if (!key) return null;
  const blocks = [...row.querySelectorAll<HTMLElement>(READABLE_BLOCK_SELECTOR)];
  const blockIndex = element === row ? -1 : blocks.indexOf(element);
  return { attribute, key, blockIndex: blockIndex < 0 ? null : blockIndex };
}

function findLocatedRow(list: HTMLDivElement, locator: RowLocator): HTMLElement | null {
  return [...list.children].find((element): element is HTMLElement => element instanceof HTMLElement
    && element.getAttribute(locator.attribute) === locator.key && isUsableElement(list, element)) ?? null;
}

const hasBox = (rect: DOMRect) => rect.width > 0 || rect.height > 0;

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
  // 顶端只露出一部分交付卡时，记录紧随其后的可见行。只有卡片实际跨过它才改用该行。
  let beforeDeliveryMove: TimelineViewportAnchor["beforeDeliveryMove"];
  if (rowElement.hasAttribute("data-publication-id")) {
    for (let next = rowElement.nextElementSibling; next; next = next.nextElementSibling) {
      if (!(next instanceof HTMLElement)) continue;
      const rect = next.getBoundingClientRect();
      if (rect.top >= listBottom) break;
      if (!next.matches(CONTENT_ROW_SELECTOR) || next.hasAttribute("data-publication-id") || !visible(next)) continue;
      beforeDeliveryMove = { row: next, offsetTop: rect.top - listTop };
      break;
    }
  }
  const element = [...rowElement.querySelectorAll<HTMLElement>(READABLE_BLOCK_SELECTOR)].find(visible) ?? rowElement;
  return {
    list,
    element,
    offsetTop: element.getBoundingClientRect().top - listTop,
    rowElement,
    rowOffsetTop: rowElement.getBoundingClientRect().top - listTop,
    rowLocator: rowLocator(rowElement, element),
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

/** 定位前先测量，避免为了判断是否恢复旧位置而把滚动条写到旧行再写回来。 */
export function timelineAnchorDelta(list: HTMLDivElement, anchor: TimelineViewportAnchor): number | null {
  if (anchor.list !== list) return null;

  const sameRow = anchor.rowElement.parentElement === list && isUsableElement(list, anchor.rowElement)
    && anchor.rowElement.getAttribute("data-viewport-row") === anchor.rowLocator?.key;
  const adjacent = anchor.beforeDeliveryMove;
  if (sameRow && adjacent && isUsableElement(list, adjacent.row)
    && (anchor.rowElement.compareDocumentPosition(adjacent.row) & Node.DOCUMENT_POSITION_PRECEDING)) {
    return adjacent.row.getBoundingClientRect().top - list.getBoundingClientRect().top - adjacent.offsetTop;
  }
  let target: HTMLElement | null = sameRow && anchor.rowElement.contains(anchor.element)
    && isUsableElement(list, anchor.element) ? anchor.element : null;
  let targetOffset = anchor.offsetTop;
  if (!target) {
    const row = sameRow
      ? anchor.rowElement
      : anchor.rowLocator
        ? findLocatedRow(list, anchor.rowLocator)
        : null;
    if (row) {
      const blocks = [...row.querySelectorAll<HTMLElement>(READABLE_BLOCK_SELECTOR)];
      const locatedBlock = anchor.rowLocator?.blockIndex === null || anchor.rowLocator?.blockIndex === undefined
        ? null
        : blocks[anchor.rowLocator.blockIndex] ?? null;
      target = locatedBlock && isUsableElement(list, locatedBlock) ? locatedBlock : row;
      targetOffset = target === row ? anchor.rowOffsetTop : anchor.offsetTop;
    }
  }

  if (!target) return anchor.preserveScrollTopFallback ? anchor.scrollTop - list.scrollTop : null;
  return target.getBoundingClientRect().top - list.getBoundingClientRect().top - targetOffset;
}

export function restoreTimelineViewportAnchor(list: HTMLDivElement, anchor: TimelineViewportAnchor): boolean {
  const delta = timelineAnchorDelta(list, anchor);
  if (delta === null) return false;
  if (Math.abs(delta) > 0.5) list.scrollTop += delta;
  return true;
}
