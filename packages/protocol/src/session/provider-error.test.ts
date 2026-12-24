import { expect, test } from "vitest";
import { decodeServerFrameV2 } from "./index.js";

const scope = { session_id: "session", leaf_id: null };
const error = { ...scope, kind: "provider_error", event_id: "failure", event_seq: 1, group_id: "group", timestamp: 1 };
const frame = (fields = {}) => ({ protocol_version: 2, type: "timeline_event", ...scope, event: { ...error, ...fields } });

const history = (fields = {}) => ({
  protocol_version: 2, type: "session_history_chunk", ...scope, target_channel_id: "view", in_reply_to: "sync",
  chunk_index: 0, final_chunk: true, eos: true, events: [{ ...error, ...fields }], fragments: [],
});

test("provider failures preserve identity even when no safe detail is available", () => {
  for (const fields of [{}, { description: "503: Service Unavailable", provider: "pm", model: "vendor/model-1", retry_count: 2 }]) {
    expect(decodeServerFrameV2(frame(fields))).toEqual(frame(fields));
    expect(decodeServerFrameV2(history(fields))).toEqual(history(fields));
  }
});

test("unfiltered messages and invalid diagnostics are not wire fields", () => {
  for (const fields of [{ event_seq: undefined }, { message: "old" }, { details: {} }, { description: "" }, { description: "a\nb" },
    { description: "a".repeat(513) }, { provider: "pm-line-secret" }, { provider: "https://example.invalid" },
    { model: "/local/model" }, { model: "vendor/../key" }, { retry_count: 0 }, { retry_count: 1.5 }]) {
    expect(() => decodeServerFrameV2(frame(fields))).toThrow();
    expect(() => decodeServerFrameV2(history(fields))).toThrow();
  }
});
