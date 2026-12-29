import { expect, test } from "vitest";
import { MAX_WINDOW_DECODE_BYTES } from "../session/schema.js";
import {
  controlRequestSchema,
  controlResponseFitsRelayFrame,
  controlResponseSchema,
  decodeControlRequest,
  decodeControlResponse,
  encodeControlRequest,
  encodeControlResponse,
  gitBranchSchema,
  CONTROL_HISTORY_FRAGMENT_BYTES,
  CONTROL_VERSION,
  MAX_CONTROL_PAGE_ITEMS,
  sessionHistoryPageSchema,
  slotSummarySchema,
  worktreeCreateSchema,
  worktreePageSchema,
  worktreeSummarySchema,
  type ControlRequest,
  type ControlResponse,
  type SessionHistoryPage,
  type WorktreeSummary,
} from "./index.js";

const project_id = "10000000-0000-4000-8000-000000000001";
const slot_id = "20000000-0000-4000-8000-000000000002";
const session_id = "30000000-0000-4000-8000-000000000003";
const source_session_id = "40000000-0000-4000-8000-000000000004";
const worktree_id = "a".repeat(64);
const head = "b".repeat(40);
const setup_hook_blob_id = "c".repeat(64);
const branch = "feat/写入-1";
const name = "tree-1";
const cursor = "page:1";
const request = { control_version: CONTROL_VERSION, request_id: "r", channel_id: "c" } as const;
const reply = { control_version: CONTROL_VERSION, in_reply_to: "r", target_channel_id: "c", status: "ok" } as const;
const summary: WorktreeSummary = { worktree_id, name, head, branch, status: "idle", session_count: 0, locked: false };
const create = { mode: "new-branch", name, branch, base_ref: "HEAD", setup_hook_blob_id } as const;
const remove = { ...request, type: "remove_worktree", project_id, worktree_id, head, branch, confirmed: true } as const;
const scope = { session_id, leaf_id: "leaf" };
const event = { ...scope, event_id: "first", event_seq: 1, timestamp: 1, group_id: "g", kind: "run_end", status: "complete" } as const;
const checkpoint = { event_id: event.event_id, event_seq: 1 };
const fragment = { event_id: "second", index: 0, data_base64: btoa("x".repeat(32 * 1024)), final: false };
const snapshot = { slot_id, session_id, snapshot_id: "snapshot", head_seq: 2 };
const history: SessionHistoryPage = { ...scope, ...snapshot, start_seq: 1, end_seq: 1, events: [event], fragments: [], later_cursor: cursor };
const split = { ...scope, ...snapshot, start_seq: 2, end_seq: 2, events: [], fragments: [fragment], earlier_cursor: cursor, fragment_cursor: "part:1" };
const verify = { ...request, type: "verify_session_history", slot_id, session_id, checkpoint } as const;

test("worktree operations and history round trip only with the exact request fields", () => {
  const requests: ControlRequest[] = [
    { ...request, type: "list_worktrees", project_id, cursor },
    { ...request, type: "create_worktree", project_id, worktree: create },
    { ...request, type: "create_worktree", project_id, worktree: { mode: "existing-branch", name, branch } },
    { ...request, type: "create_worktree", project_id, worktree: { mode: "detached", name, base_ref: "decade1" } },
    remove,
    { ...remove, delete_branch: true },
    { ...request, type: "start_slot", project_id, worktree_id },
    { ...request, type: "read_session_history", slot_id, session_id, cursor },
    { ...request, type: "read_session_history", slot_id, session_id, anchor_seq: 1, checkpoint },
    verify, { ...verify, snapshot_id: "snapshot" },
  ];
  for (const frame of requests) {
    expect(decodeControlRequest(encodeControlRequest(frame))).toEqual(frame);
    expect(controlRequestSchema.safeParse({ ...frame, cwd: "/tmp/repo" }).success).toBe(false);
    const id = "session_id" in frame ? "session_id" : "project_id";
    expect(controlRequestSchema.safeParse({ ...frame, [id]: "not-uuid" }).success).toBe(false);
  }
  for (const frame of [
    { ...remove, confirmed: false }, { ...remove, confirmed: undefined }, { ...remove, head: "abc1234" },
    { ...remove, delete_branch: 1 }, { ...remove, branch: "-D" }, { ...remove, worktree_id: "../repo" },
    { ...request, type: "start_slot", project_id, worktree_id: "A".repeat(64) },
    { ...request, type: "list_worktrees", project_id, cursor: "bad/cursor" },
    { ...request, type: "read_session_history", slot_id, session_id, cursor: "a".repeat(97) },
    { ...request, type: "read_session_history", slot_id: "not-uuid", session_id },
    { ...request, type: "read_session_history", slot_id, session_id, anchor_seq: 0 },
    { ...request, type: "read_session_history", slot_id, session_id, anchor_seq: 2, cursor },
    { ...verify, checkpoint: undefined }, { ...verify, checkpoint: { event_id: "", event_seq: 1 } },
    { ...verify, checkpoint: { ...checkpoint, event_seq: 0 } }, { ...verify, cursor },
  ]) expect(controlRequestSchema.safeParse(frame).success).toBe(false);
});

test("creation modes are disjoint and names and Git object IDs are bounded", () => {
  for (const invalid of [
    { mode: "existing-branch" }, { mode: "detached", base_ref: head }, { mode: "new-branch", base_ref: undefined },
    { branch: "HEAD" }, { base_ref: "../../repo" }, { base_ref: "--help" }, { base_ref: "HEAD~1" },
    { setup_hook_blob_id: "setup.sh" }, { setup_hook_blob_id: head.slice(1) }, { setup_hook_blob_id: "g".repeat(64) },
    { path: "/tmp/tree" }, { setup_approved: true },
  ]) expect(worktreeCreateSchema.safeParse({ ...create, ...invalid }).success).toBe(false);
  for (const name of ["", "A", "a b", "a_b", "a--b", "-a", "a-", "a/b", "a".repeat(41)]) {
    expect(worktreeCreateSchema.safeParse({ ...create, name }).success).toBe(false);
    expect(worktreeSummarySchema.safeParse({ ...summary, name }).success).toBe(false);
  }
  for (const base_ref of ["HEAD", "abcdef", "x".repeat(40), "a".repeat(65)]) {
    expect(worktreeCreateSchema.safeParse({ mode: "detached", name, base_ref }).success).toBe(false);
  }
  expect(worktreeCreateSchema.parse({ ...create, name: "a".repeat(40), base_ref: "main", setup_hook_blob_id: head })).toBeDefined();
  expect(worktreeCreateSchema.parse({ mode: "detached", name, base_ref: "A".repeat(64) })).toBeDefined();
});

test("branch validation keeps relative Unicode Git refs and rejects paths, options and revisions", () => {
  for (const valid of ["main", branch, "v2.1-rc+3", "测".repeat(240), "\u{20000}".repeat(120)]) {
    expect(gitBranchSchema.parse(valid)).toBe(valid);
  }
  for (const invalid of [
    "", "HEAD", "@", "\ud800", "\u{20000}".repeat(121), "-d", "/private/repo", "C:/repo", "\\\\server\\repo", "x=/tmp/foo",
    "./repo", "../repo", "a/../b", "a//b", "a/", "a/.hidden", "a.lock/b", "a.lock", "a.", "a..b",
    "a b", "a\0b", "a\nb", "a\x7fb", "a@{1}", "a~1", "a^", "a:b", "a?", "a*", "a[b", "a\\b",
  ]) expect(gitBranchSchema.safeParse(invalid).success, invalid).toBe(false);
});

test("worktree results, setup preflight, history and failures use strict control envelopes", () => {
  const replies: Extract<ControlResponse, { status: "ok" }>[] = [
    { ...reply, type: "list_worktrees_result", result: { items: [summary], setup_hook_blob_id, next_cursor: cursor } },
    { ...reply, type: "create_worktree_result", result: summary },
    { ...reply, type: "remove_worktree_result", result: { worktree_id, branch_status: "failed" } },
    { ...reply, type: "read_session_history_result", result: { ...history, checkpoint_match: false } },
    { ...reply, type: "verify_session_history_result", result: { ...snapshot, valid_for_ms: 5000 } },
  ];
  for (const response of replies) {
    expect(decodeControlResponse(encodeControlResponse(response))).toEqual(response);
    expect(controlResponseSchema.safeParse({ ...response, result: { ...response.result, path: "/tmp/repo" } }).success).toBe(false);
    expect(controlResponseSchema.safeParse({ ...response, error: { code: "stale" } }).success).toBe(false);
    const error = { ...reply, type: response.type, status: "error", error: { code: "worktree_unavailable" } } as const;
    expect(decodeControlResponse(encodeControlResponse(error))).toEqual(error);
    expect(controlResponseSchema.safeParse({ ...error, result: response.result }).success).toBe(false);
  }
  for (const code of ["worktree_dirty", "worktree_locked", "worktree_unsafe", "worktree_setup_required",
    "worktree_setup_failed", "worktree_unavailable", "worktree_conflict"]) {
    expect(controlResponseSchema.safeParse({ ...reply, type: "create_worktree_result", status: "error", error: { code } }).success).toBe(true);
  }
  for (const invalid of [
    { setup_hook_blob_id: "true" }, { next_cursor: "/etc" }, { items: Array(MAX_CONTROL_PAGE_ITEMS + 1).fill(summary) },
  ]) expect(worktreePageSchema.safeParse({ items: [summary], ...invalid }).success).toBe(false);
  for (const invalid of [
    { status: "merged" }, { session_count: -1 }, { session_count: 0.5 }, { locked: 1 }, { branch: "HEAD" },
    { worktree_id: "a".repeat(63) }, { head: "abc1234" }, { head: "g".repeat(40) }, { cwd: "tree" },
  ]) expect(worktreeSummarySchema.safeParse({ ...summary, ...invalid }).success).toBe(false);
});

test("slot summaries distinguish unavailability from confirmed removal and link distinct sessions", () => {
  const workspace = { kind: "worktree", name, worktree_id, available: false, removed: true, branch_status: "preserved" };
  const slot = { slot_id, project_id, session_id, state: "stopped", source_session_id, workspace };
  expect(slotSummarySchema.parse(slot)).toEqual(slot);
  expect(slotSummarySchema.parse({ ...slot, workspace: { kind: "worktree", name, available: false, busy: true, cleanup_error: true } })).toBeDefined();
  for (const invalid of [
    { source_session_id: "../session" }, { source_session_id: session_id }, { workspace: { ...workspace, available: true } },
    { workspace: { ...workspace, removed: false } }, { workspace: { ...workspace, worktree_id: name } },
    { workspace: { ...workspace, path: "/tmp/tree" } },
  ]) expect(slotSummarySchema.safeParse({ ...slot, ...invalid }).success).toBe(false);
});

test("history binds complete sequenced events to a single ordered session and validates fragments", () => {
  expect(sessionHistoryPageSchema.parse({ ...snapshot, leaf_id: null, head_seq: 0, start_seq: 0, end_seq: 0, events: [], fragments: [] })).toBeDefined();
  const final = { ...fragment, index: 1, data_base64: "e30=", final: true };
  expect(sessionHistoryPageSchema.parse(split)).toBeDefined();
  expect(sessionHistoryPageSchema.parse({ ...split, fragment_cursor: undefined, fragments: [final] })).toBeDefined();
  for (const invalid of [
    { fragment_cursor: undefined }, { fragments: [final] }, { fragments: [fragment, final] }, { earlier_cursor: undefined },
    { fragments: [{ ...fragment, index: MAX_WINDOW_DECODE_BYTES / CONTROL_HISTORY_FRAGMENT_BYTES }] },
    { fragments: [{ ...fragment, data_base64: "AB==" }] }, { fragments: [{ ...fragment, data_base64: btoa("x".repeat(CONTROL_HISTORY_FRAGMENT_BYTES + 1)) }] },
  ]) expect(sessionHistoryPageSchema.safeParse({ ...split, ...invalid }).success).toBe(false);
  for (const invalid of [
    { events: [{ ...event, event_seq: undefined }] }, { events: [{ ...event, event_seq: 0 }] },
    { events: [{ ...event, session_id: source_session_id }] }, { events: [{ ...event, leaf_id: null }] },
    { events: [{ ...event, event_id: "later", event_seq: 2 }, event] }, { events: [event, { ...event, event_seq: 2 }] },
    { fragments: [{ ...fragment, event_id: event.event_id }] }, { fragments: [fragment, fragment] },
    { fragments: [final, { ...final, index: 2 }] }, { fragments: [fragment, { ...final, index: 3 }] },
    { events: [] }, { later_cursor: undefined }, { earlier_cursor: cursor }, { fragment_cursor: cursor },
    { start_seq: 0 }, { end_seq: 2 }, { head_seq: 0 }, { snapshot_id: undefined }, { slot_id: undefined },
    { end_seq: 3, head_seq: 3, later_cursor: undefined, events: [event, { ...event, event_seq: 3, event_id: "third" }] },
    { fragments: [{ ...fragment, session_id }] }, { next_cursor: "?" }, { leaf_id: undefined },
  ]) expect(sessionHistoryPageSchema.safeParse({ ...history, ...invalid }).success).toBe(false);
});

test("full worktree pages with maximum branch and object IDs fit the control frame", () => {
  const items = Array.from({ length: MAX_CONTROL_PAGE_ITEMS }, (_, i): WorktreeSummary => ({
    worktree_id: i.toString(16).padStart(64, "a"), name: String(i).padStart(40, "t"),
    head: "b".repeat(64), branch: "树".repeat(240), session_count: Number.MAX_SAFE_INTEGER,
    status: "unavailable", locked: false,
  }));
  expect(controlResponseFitsRelayFrame({
    ...reply, type: "list_worktrees_result", in_reply_to: "r".repeat(96), target_channel_id: "c".repeat(96),
    result: { items, setup_hook_blob_id, next_cursor: "n".repeat(96) },
  })).toBe(true);
});

test("verification is a short-lived receipt, never a history payload", () => {
  const result = { ...snapshot, valid_for_ms: 5000 };
  for (const invalid of [{ events: [] }, { fragments: [] }, { details: {} }, { leaf_id: "leaf" }, { path: "p" },
    { head_seq: 0 }, { valid_for_ms: 0 }, { valid_for_ms: 60_001 }, { snapshot_id: "" }]) {
    expect(controlResponseSchema.safeParse({ ...reply, type: "verify_session_history_result", result: { ...result, ...invalid } }).success).toBe(false);
  }
});

test("history fragments fit the full Control route, not just the decoded page", () => {
  const page = { ...reply, type: "read_session_history_result", in_reply_to: "r".repeat(96), target_channel_id: "c".repeat(96) } as const;
  expect(controlResponseFitsRelayFrame({ ...page, result: split })).toBe(true);
  const tooLarge: ControlResponse = { ...page, result: { ...history, events: [{ ...event, kind: "assistant", blocks: [{ type: "text", text: "x".repeat(48 * 1024) }] }] } };
  expect(decodeControlResponse(encodeControlResponse(tooLarge))).toEqual(tooLarge);
  expect(controlResponseFitsRelayFrame(tooLarge)).toBe(false);
});
