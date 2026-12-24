import { expect, test } from "vitest";
import type { TimelineEvent } from "@/lib/pi-deck/protocol-v2/schema";
import { workspaceSessionKey } from "./active-selection-keys";
import { BackgroundCompletionNotices, type BackgroundCompletionInput } from "./background-completion-notices";
import type { UnifiedSession } from "./unified-sessions";

const devices = [{ deviceId: "a" }, { deviceId: "b" }];
const ownerId = "owner";
const key = workspaceSessionKey("a", "slot", "native-a");

function row(working: boolean | undefined, { device = "a", endpoint = "slot", runtime = "runtime-a", session = "native-a", verified = true, discover = true } = {}): UnifiedSession {
  return {
    key: workspaceSessionKey(device, endpoint, verified ? session : undefined), deviceId: device, endpointId: endpoint,
    title: "Session", liveness: discover ? "online" : "stopped", working: working === true,
    canResume: false, completedUnseen: false, liveReady: false, hasLocalHistory: false,
    ...(verified ? { slotId: endpoint, sessionId: session, slot: { slot_id: endpoint, session_id: session, project_id: "project", state: discover ? "ready" : "stopped", runtime_instance_id: discover ? runtime : undefined } } : {}),
    ...(discover ? { endpoint: { endpoint_id: endpoint, runtime_instance_id: runtime, metadata: { name: "Session", working } } } : {}),
  };
}

function end(group: string, sequence: number, session = "native-a"): Extract<TimelineEvent, { kind: "run_end" }> {
  return { kind: "run_end", event_id: `end-${group}`, group_id: group, event_seq: sequence, session_id: session, leaf_id: null, timestamp: sequence, status: "complete" };
}

function observer() {
  const notices = new BackgroundCompletionNotices();
  const update = (sessions: readonly UnifiedSession[] = [], scope: Partial<BackgroundCompletionInput> = {}) => {
    notices.update({ ownerId, devices, sessions, ...scope });
    return notices.getSnapshot();
  };
  return { notices, update, snapshot: notices.getSnapshot };
}

test("only the same observed live runtime going from explicitly working to idle counts as discovery completion", () => {
  const { update } = observer();
  expect(update([row(false)]).completedSessionKeys.size).toBe(0);
  expect(update([row(true)]).completedSessionKeys.size).toBe(0);
  expect(update([row(undefined)]).completedSessionKeys.size).toBe(0);
  expect(update([]).completedSessionKeys.size).toBe(0);
  const completed = update([row(false)]);
  expect(completed.completedSessionKeys).toEqual(new Set([key]));
  expect(update([row(false)])).toBe(completed);
});

test("absence, stopped state and a new generation do not manufacture a completion from a working runtime", () => {
  const { update } = observer();
  update([row(true)]);
  expect(update([row(false, { discover: false })]).completedDeviceIds.size).toBe(0);
  expect(update([row(false, { runtime: "runtime-b" })]).completedDeviceIds.size).toBe(0);
});

test("the native reminder survives loss of discovery, same-native replacement, and a different session in the slot", () => {
  const { update } = observer();
  update([row(true)]);
  expect(update([row(false)]).completedSessionKeys).toEqual(new Set([key]));
  expect(update().completedSessionKeys).toEqual(new Set([key]));
  expect(update([row(false, { runtime: "runtime-b" })]).completedSessionKeys).toEqual(new Set([key]));
  expect(update([row(false, { runtime: "runtime-c", session: "native-b" })]).completedSessionKeys).toEqual(new Set([key]));
});

test("uses real run_end evidence for a live completion even if discovery never showed it working", () => {
  const { notices, update, snapshot } = observer();
  update([row(false)]);
  notices.noteReply(key, end("run", 2, "other-session"));
  expect(snapshot().completedSessionKeys.size).toBe(0);
  const actual = end("run", 2);
  notices.noteReply(key, actual);
  expect(snapshot().completedSessionKeys).toEqual(new Set([key]));
  expect(notices.matchingEnd(key, [end("old", 1)])).toBeUndefined();
  expect(notices.matchingEnd(key, [actual])).toBe(actual);
  notices.acknowledge(key, actual);
  notices.noteReply(key, actual);
  expect(snapshot().completedSessionKeys.size).toBe(0);
});

test("late idle after a live reply was seen is not a second reminder for the same turn", () => {
  const { notices, update } = observer();
  const ended = end("run", 2);
  update([row(true)]);
  notices.noteReply(key, ended);
  notices.acknowledge(key, ended);
  expect(update([row(false)]).completedSessionKeys.size).toBe(0);
  update([row(true)]);
  expect(update([row(false)]).completedSessionKeys).toEqual(new Set([key]));
});

test("a background completion observed without list_slots binds only to the same discovery generation", () => {
  const { notices, update, snapshot } = observer();
  const provisionalKey = workspaceSessionKey("a", "slot");
  update([row(true, { verified: false })]);
  expect(update([row(false, { verified: false })]).completedSessionKeys).toEqual(new Set([provisionalKey]));
  expect(update([row(false, { runtime: "other-runtime", verified: false })]).completedSessionKeys.size).toBe(0);
  expect(update([row(false, { runtime: "other-runtime", session: "native-b" })]).completedDeviceIds).toEqual(new Set(["a"]));
  expect(notices.matchingEnd(workspaceSessionKey("a", "slot", "native-b"), [end("other", 2, "native-b")])).toBeUndefined();
  expect(update([row(false)]).completedSessionKeys).toEqual(new Set([key]));
  const verifiedEnd = end("run", 2);
  expect(notices.matchingEnd(key, [verifiedEnd])).toBe(verifiedEnd);
  notices.acknowledge(key, verifiedEnd);
  expect(snapshot().completedDeviceIds.size).toBe(0);
});

test("binding an unverified discovery row does not overwrite an exact reply already received for that session", () => {
  const { notices, update, snapshot } = observer();
  const actual = end("run", 2);
  update([row(true, { verified: false })]);
  notices.noteReply(key, actual);
  update([row(false)]);
  expect(notices.matchingEnd(key, [actual])).toBe(actual);
  notices.acknowledge(key, actual);
  expect(snapshot().completedDeviceIds.size).toBe(0);
});

test("a fresh live end supersedes older evidence when a verified branch change resets the ordinal", () => {
  const { notices, update } = observer();
  update([row(false)]);
  notices.noteReply(key, end("old-branch", 50));
  const current = end("new-branch", 2);
  notices.noteReply(key, current);
  expect(notices.matchingEnd(key, [current])).toBe(current);
});

test("a discovery-only transition cannot use a known older end or a newer unfinished reply as proof of completion", () => {
  const { notices, update } = observer();
  const previous = end("prior", 2);
  const current = end("new", 4);
  const newReply: TimelineEvent = { ...current, kind: "assistant", status: "complete", event_id: "reply-new", event_seq: 3, blocks: [{ type: "text", text: "New output" }] };
  update([row(true)]);
  notices.matchingEnd(key, [previous]);
  update([row(false)]);
  expect(notices.matchingEnd(key, [previous])).toBeUndefined();
  expect(notices.matchingEnd(key, [previous, newReply])).toBeUndefined();
  expect(notices.matchingEnd(key, [previous, newReply, current])).toBe(current);
});

test("provider errors mark unfinished output but do not complete a turn or let discovery match an older end", () => {
  const { notices, update, snapshot } = observer();
  const previous = end("prior", 2);
  const failureEnd = { ...end("retry", 4), status: "error" } as const;
  const failedAttempt: TimelineEvent = {
    kind: "provider_error", group_id: "retry", event_id: "attempt-1", event_seq: 3, session_id: "native-a", leaf_id: null, timestamp: 3,
  };
  update([row(true)]);
  notices.noteReply(key, failedAttempt);
  expect(snapshot().completedSessionKeys.size).toBe(0);
  expect(update([row(false)]).completedSessionKeys).toEqual(new Set([key]));
  expect(notices.matchingEnd(key, [previous])).toBeUndefined();
  expect(notices.matchingEnd(key, [previous, failedAttempt])).toBeUndefined();
  expect(notices.matchingEnd(key, [previous, failedAttempt, failureEnd])).toBe(failureEnd);
});

test("an unobserved failed attempt on the current branch also prevents matching an older end", () => {
  const { notices, update } = observer();
  const previous = end("prior", 2);
  const failedAttempt: TimelineEvent = {
    kind: "provider_error", group_id: "retry", event_id: "attempt-1", event_seq: 3, session_id: "native-a", leaf_id: null, timestamp: 3,
  };
  update([row(true)]);
  update([row(false)]);
  expect(notices.matchingEnd(key, [previous, failedAttempt])).toBeUndefined();
});

test("only the latest formal end may match, and a delayed acknowledgement cannot clear a newer failure", () => {
  const { notices, update, snapshot } = observer();
  const earlier = end("earlier", 2);
  const failure = { ...end("failed", 4), status: "error" } as const;
  update();
  notices.noteReply(key, earlier);
  expect(notices.matchingEnd(key, [earlier])).toBe(earlier);
  // 单独另一条分支的结束不能覆盖原提醒；同一分支经历史补齐可推进，无需再收到实时回调。
  expect(notices.matchingEnd(key, [failure])).toBeUndefined();
  expect(notices.matchingEnd(key, [earlier, failure])).toBe(failure);
  notices.acknowledge(key, earlier);
  expect(snapshot().completedSessionKeys).toEqual(new Set([key]));
  expect(notices.matchingEnd(key, [earlier])).toBeUndefined();
  expect(notices.matchingEnd(key, [earlier, failure])).toBe(failure);
  notices.acknowledge(key, failure);
  expect(snapshot().completedDeviceIds.size).toBe(0);
});

test("device summary deduplicates native completions and clears only for seen, unpaired or changed owner", () => {
  const { notices, update, snapshot } = observer();
  const other = workspaceSessionKey("a", "other-slot", "native-b");
  const computerB = workspaceSessionKey("b", "slot", "native-a");
  const aEnd = end("one", 2);
  update();
  notices.noteReply(key, aEnd);
  notices.noteReply(other, end("two", 2, "native-b"));
  notices.noteReply(computerB, end("three", 2));
  expect(snapshot().completedDeviceIds).toEqual(new Set(["a", "b"]));
  notices.acknowledge(key, aEnd);
  expect(snapshot().completedDeviceIds).toEqual(new Set(["a", "b"]));
  expect(update([], { devices: [devices[0]!] }).completedDeviceIds).toEqual(new Set(["a"]));
  expect(update([], { ownerId: "new-owner" }).completedSessionKeys.size).toBe(0);
  expect(update([], { ownerId }).completedSessionKeys.size).toBe(0);
});
