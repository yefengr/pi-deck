import { expect, test } from "vitest";
import { handoffScopeMatches, launchDraftCanRollback, launchScopeMatches, type LaunchHandoff } from "./launch-handoff";
import type { TimelineScope } from "./timeline-runtime";
const scope: TimelineScope = { deviceId: "a", endpointId: "slot", runtimeInstanceId: "runtime", sessionId: "session", selfSenderRef: "owner", channelId: "channel", leafId: null };
const slot = { slot_id: "slot", project_id: "project", session_id: "session", runtime_instance_id: "runtime", state: "ready" as const };
const handoff: LaunchHandoff = { scope, draftKey: "draft", draftRevision: 2 };
test("launch requires matching device, slot, session and runtime", () => {
  expect(launchScopeMatches(scope, "a", slot)).toBe(true);
  for (const field of ["deviceId", "endpointId", "sessionId", "runtimeInstanceId"] as const) expect(launchScopeMatches({ ...scope, [field]: "other" }, "a", slot)).toBe(false);
});
test("handoff pins sender and channel, but permits the normal leaf advance", () => {
  expect(handoffScopeMatches(handoff, { ...scope, leafId: "next" })).toBe(true);
  expect(handoffScopeMatches(handoff, { ...scope, selfSenderRef: "other" })).toBe(false);
  expect(handoffScopeMatches(handoff, { ...scope, channelId: "other" })).toBe(false);
});
test("rollback only owns its exact text revision", () => {
  expect(launchDraftCanRollback(handoff, "original", { draft: "original" }, 2)).toBe(true);
  expect(launchDraftCanRollback(handoff, "original", { draft: "original" }, 3)).toBe(false);
  expect(launchDraftCanRollback(handoff, "original", { draft: "other" }, 2)).toBe(false);
});
