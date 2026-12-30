import { PUBLISHED_FILE_TYPE } from "@pi-air/protocol/session";
import { expect, test } from "vitest";
import type { TimelineEvent } from "../pi-air/protocol-v2/schema";
import { bookmark, locateReading } from "./timeline-reading";

const base = { session_id: "session", leaf_id: "leaf", group_id: "turn", timestamp: 1 };

function photo(eventId: string, seq: number): TimelineEvent {
  return {
    ...base, event_id: eventId, event_seq: seq, kind: "custom", truncated: false,
    payload: { custom_type: PUBLISHED_FILE_TYPE, data: { file_name: `${eventId}.png`, mime_type: "image/png", byte_length: 1, tool_call_id: "publish" } },
  };
}

test("书签记录成员自身的原事件键，历史窗口不根据同轮图片猜测组首件", () => {
  const first = photo("photo-1", 1);
  const second = photo("photo-2", 2);
  const reply: TimelineEvent = { ...base, event_id: "reply", event_seq: 3, kind: "assistant", status: "complete", blocks: [{ type: "text", text: "正文" }] };
  // 书签只从锚点读取定位字段，不读取 DOM。
  const rowElement = {} as HTMLDivElement;
  const saved = bookmark({ following: false, anchor: {
    list: rowElement, rowElement, element: rowElement,
    rowLocator: { attribute: "data-viewport-row", key: second.event_id, blockIndex: null },
    offsetTop: -15, rowOffsetTop: -510, scrollTop: 900, preserveScrollTopFallback: false,
  } }, [first, second, reply], ["another-turn"], false);

  expect(saved).toEqual({
    following: false, row: "photo-2", block: null, offsetTop: -15, rowOffsetTop: -510,
    anchorEvent: { eventId: "photo-2", eventSeq: 2 }, boundary: { eventId: "reply", eventSeq: 3 }, unread: ["another-turn"],
  });
  expect(locateReading(saved!, [first, second, reply])).toEqual(saved);
  expect(locateReading(saved!, [second, reply])).toEqual(saved);
  expect(locateReading(saved!, [first, { ...second, event_id: "other-photo" }, reply])).toBeNull();
});
