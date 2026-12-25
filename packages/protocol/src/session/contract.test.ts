import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  DecodeError,
  FILE_CHUNK_BYTES,
  FILE_MAX_BYTES,
  MAX_FRAGMENT_BYTES,
  MAX_HISTORY_CHUNK_BYTES,
  MAX_WINDOW_BYTES,
  PUBLISHED_FILE_TYPE,
  compactInstructionsSchema,
  decodeClientFrameV2,
  decodeServerFrameV2,
  encodeClientFrameTextV2,
  encodeClientFrameV2,
  encodeServerFrameTextV2,
  encodeServerFrameV2,
  parseTimelineEventV2,
  publishedFileFromEvent,
  validateFragmentSizeV2,
  validateHistoryChunkSizeV2,
  validateWindowSizeV2,
  type ClientFrame,
} from "./index.js";

type FixtureCase = {
  id: string;
  direction: "client" | "server" | "timeline" | "marker";
  valid: boolean;
  value: Record<string, unknown>;
  expected_code?: DecodeError["code"];
};
type FixtureManifest = { schema_version: 2; cases: FixtureCase[] };

const manifest = JSON.parse(
  readFileSync(new URL("../../../../docs/reference/protocol/fixtures/v2/manifest.json", import.meta.url), "utf8"),
) as FixtureManifest;

const version = { protocol_version: 2 as const };
const channel = { channel_id: "channel-1", session_id: "session-1", leaf_id: "generation-1" };
const session = { session_id: "session-1", leaf_id: "generation-1" };
const direct = { target_channel_id: "channel-1" };

function parseFixture(fixture: FixtureCase): unknown {
  if (fixture.direction === "client") return decodeClientFrameV2(fixture.value);
  if (fixture.direction === "server") return decodeServerFrameV2(fixture.value);
  if (fixture.direction === "timeline") return parseTimelineEventV2(fixture.value);
  return fixture.value;
}

function expectCode(action: () => unknown, code: DecodeError["code"]): void {
  let thrown: unknown;
  try {
    action();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(DecodeError);
  expect((thrown as DecodeError).code).toBe(code);
}

describe("shared session protocol fixture contract", () => {
  test("accepts valid fixtures and rejects invalid fixtures without rewriting input", () => {
    expect(manifest.schema_version).toBe(2);
    const ids = manifest.cases.map((fixture) => fixture.id);
    expect(new Set(ids).size).toBe(ids.length);

    for (const fixture of manifest.cases.filter((candidate) => candidate.direction !== "marker")) {
      if (fixture.valid) {
        expect(() => parseFixture(fixture), fixture.id).not.toThrow();
      } else {
        expect(fixture.expected_code, `${fixture.id} must declare expected_code`).toBeDefined();
        expectCode(() => parseFixture(fixture), fixture.expected_code!);
      }
    }
  });

  test("keeps old pairing out of the v2 session domain", () => {
    expectCode(() => decodeClientFrameV2({ ...version, type: "pair_request", id: "P1", code: "ABCD2345", device_name: "Browser" }), "unsupported");
    expectCode(() => decodeServerFrameV2({ ...version, type: "pair_ok", in_reply_to: "P1", session_name: "Pi", session_started_at: 0, endpoint_id: "E1" }), "unsupported");
    expectCode(() => decodeClientFrameV2({ protocol_version: 1, type: "ping", id: "P1" }), "version");
    expectCode(() => decodeClientFrameV2({ ...version, type: "future_frame" }), "unsupported");
  });

  test("keeps session readiness on its original shape and reports version only on request", () => {
    const ready = { ...version, type: "session_ready", ...direct, ...session,
      in_reply_to: "hello", head_seq: 0, self_sender_ref: "owner" };
    expect(decodeServerFrameV2(ready)).toEqual(ready);
    expectCode(() => decodeServerFrameV2({ ...ready, extension_version: "1.2.3" }), "schema");

    const request = { ...version, type: "extension_info_request", id: "info-1", ...channel };
    expect(decodeClientFrameV2(request)).toEqual(request);
    const { version: _version, ...missingVersion } = { ...version, type: "extension_info", ...direct, in_reply_to: "info-1", version: "1.2.3" };
    expectCode(() => decodeServerFrameV2(missingVersion), "schema");
    const info = { ...version, type: "extension_info", ...direct, in_reply_to: "info-1", version: "1.2.3" };
    expect(decodeServerFrameV2(info)).toEqual(info);
    expect(decodeServerFrameV2({ ...info, version: "v".repeat(256) })).toHaveProperty("version", "v".repeat(256));
    for (const value of ["", null, 1, "v".repeat(257)]) {
      expectCode(() => decodeServerFrameV2({ ...info, version: value }), "schema");
    }
    expectCode(() => decodeServerFrameV2({ ...info, extra: true }), "schema");
    expectCode(() => decodeClientFrameV2(info), "direction");
    expectCode(() => decodeServerFrameV2(request), "direction");
  });

  test("requires session and nullable leaf identity on scoped client requests", () => {
    const frame = { ...version, type: "user_message", id: "U1", ...channel, leaf_id: null, client_request_id: "R1", text: "hello" };
    expect(decodeClientFrameV2(frame)).toMatchObject({ session_id: channel.session_id, leaf_id: null });
    const { session_id: _session, ...missingSession } = frame;
    const { leaf_id: _leaf, ...missingLeaf } = frame;
    expectCode(() => decodeClientFrameV2(missingSession), "schema");
    expectCode(() => decodeClientFrameV2(missingLeaf), "schema");
  });

  test("keeps delivery status queries read-only and strictly client-directed", () => {
    const query = { ...version, ...channel, type: "user_message_status_request", id: "query", client_request_id: "original" };
    expect(decodeClientFrameV2(query)).toEqual(query);
    expect(decodeClientFrameV2({ ...query, leaf_id: null })).toMatchObject({ leaf_id: null });
    expectCode(() => decodeServerFrameV2(query), "direction");
    for (const extra of [{ text: "body" }, { images: [] }, { attachment_ids: [] }, { sender_ref: "owner" }, { request_id: "legacy" }, { extra: true }]) {
      expectCode(() => decodeClientFrameV2({ ...query, ...extra }), "schema");
    }
    for (const field of ["id", "channel_id", "session_id", "leaf_id", "client_request_id"]) {
      const missing: Record<string, unknown> = { ...query };
      delete missing[field];
      expectCode(() => decodeClientFrameV2(missing), "schema");
    }
    expectCode(() => decodeClientFrameV2({ ...query, client_request_id: "" }), "schema");
    expectCode(() => decodeClientFrameV2({ ...query, protocol_version: 1 }), "version");
  });

  test("keeps each delivery status variant closed", () => {
    const base = { ...version, ...direct, ...session, type: "user_message_status", in_reply_to: "query", client_request_id: "original" };
    for (const details of [
      { status: "received" }, { status: "accepted" }, { status: "accepted", message_id: "m", group_id: "g" },
      { status: "committed", message_id: "m" }, { status: "handled" }, { status: "unknown_delivery" },
      { status: "cancelled" }, { status: "not_found" },
      ...["queue_full", "invalid_target", "unavailable"].map((code) => ({ status: "rejected", code, retryable: code === "queue_full" })),
    ]) {
      const reply = { ...base, ...details };
      expect(decodeServerFrameV2(reply)).toEqual(reply);
      expectCode(() => decodeClientFrameV2(reply), "direction");
      expectCode(() => decodeServerFrameV2({ ...reply, extra: true }), "schema");
    }
    for (const details of [
      { status: "rejected", code: "queue_full" }, { status: "rejected", retryable: true },
      { status: "rejected", code: "other", retryable: true },
      { status: "rejected", code: "queue_full", retryable: true, message_id: "m" },
      { status: "not_found", retryable: true }, { status: "cancelled", message_id: "m" },
      { status: "received", code: "queue_full" }, { status: "committed" },
      { status: "handled", message_id: "m" }, { status: "handled", group_id: "g" },
    ]) expectCode(() => decodeServerFrameV2({ ...base, ...details }), "schema");

    const handled = { ...base, type: "user_message_status" as const, status: "handled" as const };
    expect(decodeServerFrameV2(encodeServerFrameV2(handled))).toEqual(handled);
    for (const field of ["target_channel_id", "in_reply_to", "session_id", "leaf_id", "client_request_id"]) {
      const missing: Record<string, unknown> = { ...handled };
      delete missing[field];
      expectCode(() => decodeServerFrameV2(missing), "schema");
    }
  });

  test("requires separate boolean queue capabilities without inferring them", () => {
    const item = { id: "queued-1", text: "/sample", created_at: 0, sender_ref: "origin", attachment_count: 0 };
    const snapshot = {
      ...version, ...session, type: "queued_message_state" as const, snapshot_id: "1",
      chunk_index: 0, final: true, items: [],
    };
    const items = [
      { ...item, editable: true, insertable: false },
      { ...item, id: "queued-2", text: "plain text", editable: false, insertable: true },
    ];
    expect(decodeServerFrameV2(encodeServerFrameV2({ ...snapshot, items }))).toEqual({ ...snapshot, items });
    expect(decodeServerFrameV2(snapshot)).toEqual(snapshot);
    for (const invalid of [
      { ...item, editable: true }, { ...item, insertable: true },
      { ...items[0], insertable: 0 }, { ...items[0], insertable: "false" },
      { ...items[0], insertable: null }, { ...items[0], extra: true },
    ]) expectCode(() => decodeServerFrameV2({ ...snapshot, items: [invalid] }), "schema");
    expectCode(() => decodeClientFrameV2(snapshot), "direction");
    const steer = { ...version, ...channel, type: "queued_message_steer", id: "steer-1", target_id: item.id, group_id: "group" };
    expect(decodeClientFrameV2(steer)).toEqual(steer);
    const { group_id: _group, ...bare } = steer;
    expectCode(() => decodeClientFrameV2(bare), "schema");
    expectCode(() => decodeClientFrameV2({ ...version, ...channel, id: "clear", type: "queued_message_clear" }), "schema");
    const result = { ...version, ...direct, ...session, type: "queued_message_result", target_id: item.id, in_reply_to: steer.id, status: "accepted" };
    expect(decodeServerFrameV2(result)).toEqual(result);
    expectCode(() => decodeServerFrameV2({ ...result, attachments: {} }), "schema");
    expectCode(() => decodeServerFrameV2({ ...snapshot, items: [{ ...items[1], attachment_count: 1 }] }), "schema");
    expectCode(() => decodeServerFrameV2({ ...snapshot, snapshot_id: "01" }), "schema");
    expectCode(() => decodeClientFrameV2({ ...steer, insertable: true }), "schema");
  });

  test("requires original request locators and a target for queue results", () => {
    const base = { ...version, type: "protocol_error" as const, message: "Not inserted" };
    const ordinary = { ...base, code: "invalid_message" };
    for (const fields of [{}, direct, { in_reply_to: "steer-1" }, { ...direct, in_reply_to: "steer-1" }]) {
      const frame = { ...ordinary, ...fields };
      expect(decodeServerFrameV2(frame)).toEqual(frame);
    }
    const queued = { ...version, ...session, type: "queued_message_result" as const, status: "not_applied" as const, target_id: "queued-1" };
    const reply = { ...queued, ...direct, in_reply_to: "steer-1" };
    expect(decodeServerFrameV2(encodeServerFrameV2(reply))).toEqual(reply);
    expectCode(() => decodeClientFrameV2(reply), "direction");
    for (const invalid of [
      queued, { ...queued, ...direct }, { ...queued, in_reply_to: "steer-1" },
      { ...reply, target_channel_id: "" }, { ...reply, in_reply_to: "" },
      { ...reply, message: "" }, { ...reply, target_id: "" }, { ...base, ...direct, in_reply_to: "steer-1", code: "queued_insert_not_applied" },
    ]) expectCode(() => decodeServerFrameV2(invalid), "schema");
  });

  test("defaults session_sync limit to 80 and rejects values outside 1..160", () => {
    const frameWithoutLimit: Extract<ClientFrame, { type: "session_sync" }> = {
      ...version,
      type: "session_sync",
      id: "SYNC1",
      ...channel,
      before: null,
    };
    const decoded = decodeClientFrameV2(frameWithoutLimit);
    expect(decoded).toMatchObject({ type: "session_sync", limit: 80 });
    expectCode(() => decodeClientFrameV2({ ...decoded, limit: 0 }), "schema");
    expect(decodeClientFrameV2({ ...decoded, limit: 160 })).toMatchObject({ limit: 160 });
    expectCode(() => decodeClientFrameV2({ ...decoded, limit: 161 }), "schema");
  });
});

describe("command discovery and manual compaction", () => {
  const list = { ...version, ...channel, type: "list_commands" as const, id: "commands-1" };
  const reply = { ...version, ...direct, type: "commands_list" as const, in_reply_to: list.id, truncated: false, commands: [] };

  test("isolates a strict, directional command query and bounded plain-text descriptions", () => {
    expect(decodeClientFrameV2(encodeClientFrameV2(list))).toEqual(list);
    expect(decodeClientFrameV2({ ...list, leaf_id: null })).toHaveProperty("leaf_id", null);
    expect(decodeServerFrameV2(encodeServerFrameV2(reply))).toEqual(reply);
    expectCode(() => decodeServerFrameV2(list), "direction");
    expectCode(() => decodeClientFrameV2(reply), "direction");
    for (const field of ["id", "channel_id", "session_id", "leaf_id"]) {
      const missing: Record<string, unknown> = { ...list };
      delete missing[field];
      expectCode(() => decodeClientFrameV2(missing), "schema");
    }
    expectCode(() => decodeClientFrameV2({ ...list, extra: true }), "schema");
    for (const extra of [session, { truncated: undefined }, { truncated: 1 }, { in_reply_to: undefined }]) {
      expectCode(() => decodeServerFrameV2({ ...reply, ...extra }), "schema");
    }
    for (const source of ["skill", "prompt", "extension"]) {
      const valid = { ...reply, commands: [{ name: "z", source }] };
      expect(decodeServerFrameV2(valid)).toEqual(valid);
    }
    const description = "\t多行\n" + "🙂".repeat(510);
    const described = { ...reply, commands: [{ name: "skill:sample", source: "skill" as const, description }] };
    expect(decodeServerFrameV2(encodeServerFrameV2(described))).toEqual(described);
    for (const invalid of ["", " \t\n", description + "x", "a\rb", "a\u007f", "a\u0085", "a\ud800", "\udfffz", "a\u061c", "a\u200e", "a\u202e", "a\u2069"]) {
      expectCode(() => decodeServerFrameV2({ ...reply, commands: [{ name: "z", source: "skill", description: invalid }] }), "schema");
    }
    for (const extra of [{ source: "builtin" }, { path: "/fixture" }, { content: "fixture" }]) {
      expectCode(() => decodeServerFrameV2({ ...reply, commands: [{ name: "z", source: "skill", ...extra }] }), "schema");
    }
  });

  test("enforces UTF-16 name bounds and encodes the full multibyte catalog without a second cap", () => {
    const value = "🙂".repeat(64);
    expect(decodeServerFrameV2({ ...reply, commands: [{ name: value, source: "skill" }] })).toHaveProperty("commands.0.name", value);
    for (const name of ["", value + "a", "/skill:sample", "skill:/sample", "a b", "a\tb", "a\nb", "a\u00a0b", "a\uFEFFb", "a\x00b", "a\x1fb", "a\x7fb", "a\x9fb"]) {
      expectCode(() => decodeServerFrameV2({ ...reply, commands: [{ name, source: "prompt" }] }), "schema");
    }
    const commands = Array.from({ length: 256 }, (_, index) => ({ name: `${"命".repeat(125)}${index.toString().padStart(3, "0")}`, source: "prompt" as const, description: "例".repeat(1024) }));
    const full = { ...reply, truncated: true, commands };
    const encoded = encodeServerFrameV2(full);
    expect(encoded.byteLength).toBeGreaterThan(64 * 1024);
    expect(decodeServerFrameV2(encoded)).toEqual(full);
    expectCode(() => decodeServerFrameV2({ ...reply, commands: [...commands, { name: "extra", source: "prompt" }] }), "schema");
  });

  test("allows an omitted compaction focus, or bounded nonblank instructions with only Tab/LF controls", () => {
    const compact = { ...version, ...channel, type: "session_compact" as const, id: "compact-1" };
    expect(decodeClientFrameV2(encodeClientFrameV2(compact))).toEqual(compact);
    for (const instructions of ["a", " \t保留\n重点  ", "🙂".repeat(2048)]) {
      expect(compactInstructionsSchema.parse(instructions)).toBe(instructions);
      const custom = { ...compact, instructions };
      expect(decodeClientFrameV2(encodeClientFrameV2(custom))).toEqual(custom);
    }
    for (const instructions of ["", "\t\n \u00a0", null, 1, "🙂".repeat(2048) + " ", "\x00a", "a\x08", "a\x0b", "\ra", "a\x1f", "a\x7f", "a\x80", "a\x9f"]) {
      expectCode(() => decodeClientFrameV2({ ...compact, instructions }), "schema");
    }
    expectCode(() => decodeClientFrameV2({ ...compact, extra: true }), "schema");
  });
});

describe("shared session protocol sizes and encoding", () => {
  const event = {
    event_id: "event-1",
    event_seq: 1,
    ...session,
    timestamp: 0,
    group_id: "group-1",
    kind: "assistant" as const,
    blocks: [{ type: "text" as const, text: "done" }],
    status: "complete" as const,
  };
  const fragment = {
    ...version,
    type: "timeline_event_fragment" as const,
    ...session,
    event_id: "event-1",
    index: 0,
    data_base64: "aGk=",
    final: true,
  };
  const history = {
    ...version,
    type: "session_history_chunk" as const,
    ...direct,
    in_reply_to: "SYNC1",
    ...session,
    leaf_id: "head-1",
    chunk_index: 0,
    events: [event],
    fragments: [],
    final_chunk: true as const,
    eos: true as const,
  };

  test("validates fragment, history chunk and timeline window limits", () => {
    expect(MAX_FRAGMENT_BYTES).toBe(50 * 1024);
    expect(MAX_HISTORY_CHUNK_BYTES).toBe(512 * 1024);
    expect(MAX_WINDOW_BYTES).toBe(32 * 1024 * 1024);
    expect(validateFragmentSizeV2(fragment)).toBe(2);
    expect(validateHistoryChunkSizeV2(history)).toBeGreaterThan(0);
    expect(validateWindowSizeV2([event])).toBeGreaterThan(0);
  });

  test("rejects malformed UTF-8 before JSON or schema validation", () => {
    expectCode(() => decodeClientFrameV2(new Uint8Array([0xc3, 0x28])), "invalid");
  });

  test("keeps text and byte encoders equivalent after shared validation", () => {
    const client = { ...version, type: "ping" as const, id: "PING1", ...channel };
    const server = { ...version, type: "pong" as const, ...direct, in_reply_to: "PING1" };
    expect(new TextDecoder().decode(encodeClientFrameV2(client))).toBe(encodeClientFrameTextV2(client));
    expect(new TextDecoder().decode(encodeServerFrameV2(server))).toBe(encodeServerFrameTextV2(server));
    expect(decodeServerFrameV2(encodeServerFrameV2(server))).toEqual(server);
  });
});

describe("published file protocol contract", () => {
  const fileChannel = { channel_id: "channel-1", session_id: "session-1" };
  const fileReply = { ...direct, in_reply_to: "open-1", session_id: "session-1" };

  test("keeps file reads channel-scoped and chunks canonical", () => {
    const open = { ...version, type: "file_open" as const, id: "open-1", ...fileChannel, publication_id: "event-1" };
    const read = { ...version, type: "file_read" as const, id: "read-1", ...fileChannel, transfer_id: "transfer-1", offset: 0 };
    expect(decodeClientFrameV2(open)).toEqual(open);
    expect(decodeClientFrameV2(read)).toEqual(read);
    expectCode(() => decodeClientFrameV2({ ...open, leaf_id: "generation-1" }), "schema");
    expectCode(() => decodeServerFrameV2(open), "direction");

    const digest = "a".repeat(64);
    const final = { ...version, ...fileReply, type: "file_chunk" as const, transfer_id: "transfer-1", offset: 0, data_base64: "aGk=", final: true, total_bytes: 2, sha256: digest };
    expect(decodeServerFrameV2(final)).toEqual(final);
    expectCode(() => decodeServerFrameV2({ ...final, data_base64: "aGl=" }), "schema");
    expectCode(() => decodeServerFrameV2({ ...final, total_bytes: 3 }), "schema");

    const empty = { ...final, data_base64: "", total_bytes: 0 };
    expect(decodeServerFrameV2(empty)).toEqual(empty);
    expectCode(() => decodeServerFrameV2({ ...empty, offset: 2 }), "schema");
    expectCode(() => decodeClientFrameV2(final), "direction");

    expect(FILE_CHUNK_BYTES).toBe(64 * 1024);
    expect(FILE_MAX_BYTES).toBe(50 * 1024 * 1024);
  });

  test("keeps source_path out of the wire payload", () => {
    const published = {
      event_id: "event-1", session_id: "session-1", leaf_id: "generation-1", timestamp: 0,
      kind: "custom" as const,
      payload: { custom_type: PUBLISHED_FILE_TYPE, data: { file_name: "report.txt", mime_type: "text/plain", byte_length: 3, tool_call_id: "tool-1" } },
      truncated: false,
    };
    expect(publishedFileFromEvent(parseTimelineEventV2(published))).toMatchObject({ publication_id: "event-1", file_name: "report.txt" });
    const leaked = { ...published, payload: { ...published.payload, data: { ...published.payload.data, source_path: "/tmp/report.txt" } } };
    expect(publishedFileFromEvent(parseTimelineEventV2(leaked))).toBeNull();
  });
});
