import { expect, test } from "vitest";
import { handoffScopeMatches, launchScopeMatches, type LaunchHandoff } from "./launch-handoff";
import type { TimelineScope } from "./timeline-runtime";
const scope: TimelineScope = { deviceId: "a", endpointId: "slot", runtimeInstanceId: "runtime", sessionId: "session", selfSenderRef: "owner", channelId: "channel", leafId: null };
const slot = { slot_id: "slot", project_id: "project", session_id: "session", runtime_instance_id: "runtime", state: "ready" as const };
const handoff: LaunchHandoff = { scope, draftKey: "draft" };
test("launch requires matching device, slot, session and runtime", () => {
  expect(launchScopeMatches(scope, "a", slot)).toBe(true);
  for (const field of ["deviceId", "endpointId", "sessionId", "runtimeInstanceId"] as const) expect(launchScopeMatches({ ...scope, [field]: "other" }, "a", slot)).toBe(false);
});
test("handoff pins sender and channel, but permits the normal leaf advance", () => {
  expect(handoffScopeMatches(handoff, { ...scope, leafId: "next" })).toBe(true);
  expect(handoffScopeMatches(handoff, { ...scope, selfSenderRef: "other" })).toBe(false);
  expect(handoffScopeMatches(handoff, { ...scope, channelId: "other" })).toBe(false);
});
test("handoff cannot transfer a batch to another live target", () => {
  for (const field of ["deviceId", "endpointId", "runtimeInstanceId", "sessionId"] as const) {
    expect(handoffScopeMatches(handoff, { ...scope, [field]: "other" })).toBe(false);
  }
});
