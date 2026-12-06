import { expect, test } from "vitest";
import { NEW_SESSION_DRAFT_KEY as shared, clearNewSessionDraft, legacyNewSessionTarget, recoverNewSessionDraft } from "./new-session-draft";
const a = JSON.stringify(["a", "new", "project-a"]);
const b = JSON.stringify(["b", "new", "project-b"]);

test("only exact nonempty legacy new-session keys are scanned", () => {
  for (const key of ['["a","new","p","extra"]', '["a","resume","p"]', '["a","new",null]', '["","new","p"]', 'broken']) expect(legacyNewSessionTarget(key)).toBeNull();
  expect(legacyNewSessionTarget(a)).toEqual({ deviceId: "a", projectId: "project-a" });
});
test("a sole legacy draft moves once, with original whitespace", () => {
  const next = recoverNewSessionDraft({ [a]: "  hello\n " }, {});
  expect(next.drafts).toEqual({ [shared]: "  hello\n " });
  expect(recoverNewSessionDraft(next.drafts, next.metadata).drafts).toBe(next.drafts);
});
test("multiple legacy drafts wait for a matching target and retain a durable source", () => {
  const drafts = { [a]: "one", [b]: "two" };
  expect(recoverNewSessionDraft(drafts, {}).drafts).toBe(drafts);
  expect(recoverNewSessionDraft(drafts, {}, { deviceId: "b", projectId: null }).drafts).toBe(drafts);
  const next = recoverNewSessionDraft(drafts, {}, { deviceId: "b", projectId: "project-b" });
  expect(next.drafts).toEqual({ ...drafts, [shared]: "two" });
  expect(next.metadata[shared]).toEqual({ sourceLegacyKey: b });
  expect(recoverNewSessionDraft(next.drafts, next.metadata, { deviceId: "a", projectId: "project-a" }).drafts).toBe(next.drafts);
  expect(clearNewSessionDraft(next.drafts, next.metadata)).toEqual({ drafts: { [a]: "one", [shared]: "" }, metadata: {} });
});
