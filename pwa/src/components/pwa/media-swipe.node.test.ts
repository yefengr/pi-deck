import { expect, test } from "vitest";
import { beginMediaSwipe, finishMediaSwipe, moveMediaSwipe } from "./media-swipe";

const point = (x: number, y = 200, time = 0, pointerId = 1) => ({ x, y, time, pointerId });
const start = () => beginMediaSwipe(point(180), "touch", true, 390)!;

test("paging leaves both viewport edges, mouse and secondary touches alone", () => {
  expect(beginMediaSwipe(point(18), "touch", true, 390)).toBeNull();
  expect(beginMediaSwipe(point(374), "touch", true, 390)).toBeNull();
  expect(beginMediaSwipe(point(180), "mouse", true, 390)).toBeNull();
  expect(beginMediaSwipe(point(180), "touch", false, 390)).toBeNull();
  expect(finishMediaSwipe(start(), point(65, 200, 160, 2))).toEqual({ tracked: false });
});

test("direction locks once: vertical pull and diagonals never become a page", () => {
  for (const first of [point(170, 235, 30), point(165, 220, 30)]) {
    const vertical = moveMediaSwipe(start(), first);
    expect(finishMediaSwipe(vertical, point(60, 240, 160))).toEqual({ tracked: false });
  }
  const horizontal = moveMediaSwipe(start(), point(140, 205, 30));
  expect(finishMediaSwipe(horizontal, point(78, 225, 150))).toEqual({ tracked: true, step: 1 });
  expect(finishMediaSwipe(horizontal, point(270, 205, 150))).toEqual({ tracked: true, step: undefined });
});

test("a short drag suppresses click, while distance or a flick can turn the page", () => {
  expect(finishMediaSwipe(start(), point(183, 201, 120))).toEqual({ tracked: false });
  expect(finishMediaSwipe(start(), point(203, 201, 120))).toEqual({ tracked: true, step: undefined });
  expect(finishMediaSwipe(start(), point(220, 201, 40))).toEqual({ tracked: true, step: -1 });
  expect(finishMediaSwipe(start(), point(97, 201, 180))).toEqual({ tracked: true, step: 1 });
});
