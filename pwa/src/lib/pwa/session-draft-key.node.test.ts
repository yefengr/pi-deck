import { expect, test } from "vitest";
import { parseSessionDraftKey, sessionDraftKey } from "./session-draft-key";

test("the stable draft key matches the pre-existing stopped draft and isolates devices, slots and native sessions", () => {
  const key = sessionDraftKey("computer", "slot", "session");
  expect(key).toBe(JSON.stringify(["computer", "resume", "slot", "session"]));
  expect(new Set([key, sessionDraftKey("other", "slot", "session"), sessionDraftKey("computer", "another", "session"),
    sessionDraftKey("computer", "slot", "new session")]).size).toBe(4);
  expect(parseSessionDraftKey(key)).toEqual({ deviceId: "computer", endpointId: "slot", sessionId: "session", legacy: false });
});

test("only resolved legacy Worker drafts may migrate; temporary and independent new drafts remain separate", () => {
  expect(parseSessionDraftKey(JSON.stringify(["computer", "slot", "runtime", "session"]))).toMatchObject({ sessionId: "session", legacy: true });
  expect(parseSessionDraftKey(JSON.stringify(["computer", "slot", "runtime", null]))).toMatchObject({ sessionId: null, legacy: false });
  expect(parseSessionDraftKey(JSON.stringify(["computer", "new-worktree", "project", "tree"]))).toBeNull();
  expect(parseSessionDraftKey(JSON.stringify(["new-session"]))).toBeNull();
  expect(parseSessionDraftKey("unexpected")).toBeNull();
});
