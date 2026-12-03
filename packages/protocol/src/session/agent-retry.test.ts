import { describe, expect, test } from "vitest";
import { decodeClientFrameV2, decodeServerFrameV2, MAX_RETRY_WAIT_MS } from "./index.js";

const request = { protocol_version: 2, id: "request", channel_id: "channel", session_id: "session", leaf_id: null };
const directed = { protocol_version: 2, target_channel_id: "channel", session_id: "session", subscription_id: "subscription" };
const idle = { ...directed, type: "retry_state", revision: 0, status: "idle" };
const waiting = { ...idle, revision: 1, status: "waiting", retry_id: "retry", attempt: 1, max_attempts: 3, remaining_ms: 1_200, can_cancel: false };

describe("agent retry waiting protocol", () => {
  test("client requests are scoped; cancellation pins the subscription and exact wait", () => {
    const subscribe = { ...request, type: "retry_subscribe" };
    const cancel = { ...request, type: "retry_cancel", subscription_id: "subscription", retry_id: "retry" };
    for (const frame of [subscribe, cancel]) {
      expect(decodeClientFrameV2(frame)).toEqual(frame);
      expect(() => decodeServerFrameV2(frame)).toThrow();
      expect(() => decodeClientFrameV2({ ...frame, leaf_id: undefined })).toThrow();
      expect(() => decodeClientFrameV2({ ...frame, owner_id: "caller" })).toThrow();
    }
    expect(() => decodeClientFrameV2({ ...cancel, subscription_id: undefined })).toThrow();
    expect(() => decodeClientFrameV2({ ...cancel, retry_id: undefined })).toThrow();
  });

  test("idle and waiting snapshots are distinct, directed, and discard provider error data", () => {
    for (const frame of [idle, waiting]) {
      expect(decodeServerFrameV2(frame)).toEqual(frame);
      expect(() => decodeClientFrameV2(frame)).toThrow();
      expect(() => decodeServerFrameV2({ ...frame, target_channel_id: undefined })).toThrow();
      expect(() => decodeServerFrameV2({ ...frame, leaf_id: null })).toThrow();
      expect(() => decodeServerFrameV2({ ...frame, error: "provider details" })).toThrow();
    }
    expect(() => decodeServerFrameV2({ ...idle, retry_id: "retry" })).toThrow();
    expect(() => decodeServerFrameV2({ ...waiting, can_cancel: undefined })).toThrow();
    expect(decodeServerFrameV2({ ...waiting, can_cancel: true, remaining_ms: MAX_RETRY_WAIT_MS })).toHaveProperty("can_cancel", true);
    for (const fields of [{ attempt: 0 }, { attempt: 4 }, { max_attempts: 0 }, { revision: -1 }, { revision: 1.5 }, { remaining_ms: 0 }, { remaining_ms: MAX_RETRY_WAIT_MS + 1 }]) {
      expect(() => decodeServerFrameV2({ ...waiting, ...fields })).toThrow();
    }
  });

  test("accepted cancellation is a response, not a terminal snapshot", () => {
    for (const result of ["accepted", "not_waiting", "forbidden"]) {
      const frame = { ...directed, type: "retry_cancel_result", in_reply_to: "request", retry_id: "retry", result };
      expect(decodeServerFrameV2(frame)).toEqual(frame);
      expect(() => decodeServerFrameV2({ ...frame, in_reply_to: undefined })).toThrow();
      expect(() => decodeServerFrameV2({ ...frame, result: "cancelled" })).toThrow();
      expect(() => decodeClientFrameV2(frame)).toThrow();
    }
  });
});
