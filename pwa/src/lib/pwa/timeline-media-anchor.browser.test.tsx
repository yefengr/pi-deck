import { afterEach, expect, test } from "vitest";
import { fromStoredPosition, toStoredPosition, type StoredViewportPosition } from "./session-position-store";
import { captureTimelineViewportAnchor, restoreTimelineViewportAnchor } from "./timeline-viewport-anchor";

const firstKey = "photo-1";
const laterKey = 'photo:["后续"]';
const listHeight = 200;
const lists: HTMLDivElement[] = [];

afterEach(() => {
  for (const list of lists.splice(0)) list.remove();
});

function row(key: string, height: number): HTMLElement {
  const element = document.createElement("article");
  element.dataset.viewportRow = key;
  element.style.height = `${height}px`;
  return element;
}

function single(key: string, height: number): HTMLElement {
  const element = row(key, height);
  element.dataset.publicationId = `publication-${key}`;
  return element;
}

function group(height: number, members: string[]): HTMLElement {
  const element = row(members[0]!, height);
  element.dataset.mediaMembers = JSON.stringify(members);
  element.style.position = "relative";
  return element;
}

function tile(parent: HTMLElement, key: string, top: number, height: number): HTMLElement {
  const element = document.createElement("button");
  element.dataset.publicationId = `publication-${key}`;
  element.dataset.mediaKey = key;
  Object.assign(element.style, { position: "absolute", top: `${top}px`, height: `${height}px`, width: "100px" });
  parent.append(element);
  return element;
}

function mount(...content: HTMLElement[]): HTMLDivElement {
  const list = document.createElement("div");
  Object.assign(list.style, { height: `${listHeight}px`, overflowY: "scroll", overflowAnchor: "none" });
  list.append(row("earlier", 250), ...content, row("tail", 500));
  document.body.append(list);
  lists.push(list);
  return list;
}

const offset = (list: HTMLDivElement, element: HTMLElement) => element.getBoundingClientRect().top - list.getBoundingClientRect().top;

function savedAt(list: HTMLDivElement) {
  return toStoredPosition({ following: false, anchor: captureTimelineViewportAnchor(list)! })!;
}

function restoreSaved(list: HTMLDivElement, saved: StoredViewportPosition): boolean {
  const position = fromStoredPosition(list, saved);
  return !position.following && restoreTimelineViewportAnchor(list, position.anchor);
}

test("单卡跨过可见正文归组后，按成员映射保持被替换的正文行偏移", () => {
  const card = single(laterKey, 90);
  const reply = row("answer", 350);
  const list = mount(card, reply);
  list.scrollTop = 300;
  const before = offset(list, reply);
  const anchor = captureTimelineViewportAnchor(list)!;
  expect(anchor.rowElement).toBe(card);
  expect(anchor.beforeDeliveryMove?.row).toBe(reply);
  expect(before).toBe(40);

  const foldedGroup = group(150, [firstKey, laterKey]);
  tile(foldedGroup, firstKey, 0, 80);
  const newReply = row("answer", 350);
  reply.replaceWith(newReply, foldedGroup);
  card.remove();

  expect(restoreTimelineViewportAnchor(list, anchor)).toBe(true);
  expect(offset(list, newReply)).toBe(before);
  expect(list.scrollTop).toBe(210);
});

test("没有跨过正文时，单卡原始偏移由组内可见成员接续", () => {
  const card = single(laterKey, 100);
  const reply = row("answer", 350);
  const list = mount(card, reply);
  list.scrollTop = 270;
  const anchor = captureTimelineViewportAnchor(list)!;
  const saved = savedAt(list);
  expect(anchor.beforeDeliveryMove?.row).toBe(reply);

  const album = group(350, [firstKey, laterKey]);
  tile(album, firstKey, 0, 40);
  const photo = tile(album, laterKey, 60, 100);
  card.replaceWith(album);

  expect(restoreTimelineViewportAnchor(list, anchor)).toBe(true);
  expect(offset(list, photo)).toBe(-20);
  expect(list.scrollTop).toBe(330);
  list.scrollTop = 0;
  expect(restoreSaved(list, saved)).toBe(true);
  expect(offset(list, photo)).toBe(-20);
});

test("长组锚定视口里的成员，成员回排换节点后仍保持原可见偏移", () => {
  const album = group(1000, [firstKey, laterKey]);
  tile(album, firstKey, 0, 100);
  const photo = tile(album, laterKey, 510, 120);
  const list = mount(album);
  list.scrollTop = 780;
  const anchor = captureTimelineViewportAnchor(list)!;
  expect(anchor.rowElement).toBe(album);
  expect(anchor.element).toBe(photo);
  expect(anchor.rowLocator?.key).toBe(laterKey);
  expect(anchor.offsetTop).toBe(-20);

  photo.remove();
  const replacement = tile(album, laterKey, 660, 120);
  expect(restoreTimelineViewportAnchor(list, anchor)).toBe(true);
  expect(offset(list, replacement)).toBe(-20);
  expect(list.scrollTop).toBe(930);
});

test("长组的成员书签在全新列表拆组后仍定位该成员而不是首件", () => {
  const album = group(1000, [firstKey, laterKey]);
  tile(album, firstKey, 0, 100);
  tile(album, laterKey, 510, 120);
  const oldList = mount(album);
  oldList.scrollTop = 780;
  const anchor = captureTimelineViewportAnchor(oldList)!;
  const saved = savedAt(oldList);
  expect(saved).toEqual({ following: false, row: laterKey, block: null, rowOffsetTop: -530, offsetTop: -20 });
  const livePhoto = single(laterKey, 170);
  album.replaceWith(single(firstKey, 120), livePhoto);
  expect(restoreTimelineViewportAnchor(oldList, anchor)).toBe(true);
  expect(offset(oldList, livePhoto)).toBe(-20);
  oldList.remove();

  const photo = single(laterKey, 170);
  const list = mount(single(firstKey, 120), photo);
  expect(restoreSaved(list, saved)).toBe(true);
  expect(offset(list, photo)).toBe(-20);
  expect(list.scrollTop).toBe(390);
});

test("成员被折叠时按完整成员映射回退到仍可见的组", () => {
  const album = group(1000, [firstKey, laterKey]);
  tile(album, firstKey, 0, 100);
  tile(album, laterKey, 510, 120);
  const list = mount(album);
  list.scrollTop = 780;
  const anchor = captureTimelineViewportAnchor(list)!;
  const saved = savedAt(list);

  const collapsed = group(180, [firstKey, laterKey]);
  tile(collapsed, firstKey, 0, 100);
  album.replaceWith(collapsed);
  expect(restoreTimelineViewportAnchor(list, anchor)).toBe(true);
  expect(offset(list, collapsed)).toBe(0);
  list.scrollTop = 0;
  expect(restoreSaved(list, saved)).toBe(true);
  expect(offset(list, collapsed)).toBe(0);
});

test("缺失成员不会命中未声明的嵌套节点，并保留原有滚动回退", () => {
  const card = single(laterKey, 100);
  const list = mount(card);
  list.scrollTop = 270;
  const saved = savedAt(list);
  const anchor = captureTimelineViewportAnchor(list, true)!;

  const other = group(350, [firstKey]);
  const nested = tile(other, laterKey, 80, 100);
  nested.dataset.viewportRow = laterKey;
  card.replaceWith(other);
  list.scrollTop = 40;

  expect(restoreSaved(list, saved)).toBe(false);
  expect(list.scrollTop).toBe(40);
  expect(restoreTimelineViewportAnchor(list, anchor)).toBe(true);
  expect(list.scrollTop).toBe(270);
});
