import { expect, test } from "vitest";
import { cacheTargetKey, historyProtectionKeys } from "./history-cache-protection";
import { NEW_SESSION_DRAFT_KEY, newSessionDraftKey } from "./new-session-draft";
import { sessionDraftKey } from "./session-draft-key";

const target = { deviceId: "computer", endpointId: "slot", sessionId: "session" };
const protect = (drafts: Record<string, string>) => historyProtectionKeys({ viewing: null, active: [], drafts, files: [], pending: [], launching: [], operations: () => [] });

test("stable and former live text protect the same history; provisional text protects its slot", () => {
  const provisional = JSON.stringify([target.deviceId, target.endpointId, "runtime", null]);
  const legacy = JSON.stringify([target.deviceId, target.endpointId, "old runtime", target.sessionId]);
  expect(protect({ [legacy]: "existing", [sessionDraftKey(target.deviceId, target.endpointId, target.sessionId)]: "stable" })).toEqual([cacheTargetKey(target)]);
  expect(protect({ [provisional]: "unbound" })).toEqual([cacheTargetKey({ ...target, sessionId: undefined })]);
});

test("separate new-session drafts do not pin an existing history and unreadable keys fail closed", () => {
  expect(protect({ [NEW_SESSION_DRAFT_KEY]: "new", [newSessionDraftKey("computer", "project", "tree")]: "separate" })).toEqual([]);
  expect(protect({ invalid: "unexpected" })).toEqual(["*"]);
});
