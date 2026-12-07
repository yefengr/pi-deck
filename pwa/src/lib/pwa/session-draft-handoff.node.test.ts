import { expect, test } from "vitest";
import { handoffDraftText, migrateProvisionalDraft, type SessionDraftHandoff } from "./session-draft-handoff";

const handoff: SessionDraftHandoff = { sourceKey: "source", text: "unsent", version: 4, attachments: { target: "source-files", revision: 0 } };

test("successful text handoff removes only the source copy and leaves unrelated drafts intact", () => {
  const original = { source: "unsent", other: "keep" };
  expect(handoffDraftText(original, handoff, "target", 4)).toEqual({ target: "unsent", other: "keep" });
  expect(original).toEqual({ source: "unsent", other: "keep" });
});

test.each([
  [{ source: "changed" }, "target", 4],
  [{ source: "unsent" }, "target", 5],
  [{ source: "unsent", target: "new input" }, "target", 4],
  [{ source: "unsent", target: " " }, "target", 4],
  [{ source: "unsent" }, "source", 4],
] as const)("conflicting source or target never consumes text (%j, %s, %s)", (drafts, target, version) => {
  expect(handoffDraftText(drafts, handoff, target, version)).toBeNull();
});

test("the destination can be empty and still have been edited after its baseline", () => {
  const original = { source: "unsent", target: "" };
  expect(handoffDraftText(original, handoff, "target", 4, { current: 2, expected: 1 })).toBeNull();
  expect(handoffDraftText(original, handoff, "target", 4, { current: 2, expected: 2 })).toEqual({ target: "unsent" });
});

test("duplicate handoff cannot resurrect the original text", () => {
  const first = handoffDraftText({ source: "unsent" }, handoff, "target", 4)!;
  expect(handoffDraftText({ ...first, target: "new editing" }, handoff, "target", 4)).toBeNull();
});

test("first ready moves the edited provisional draft and keeps both drafts addressable", () => {
  const original = { provisional: "unsent", other: "keep" };
  expect(migrateProvisionalDraft(original, "session", "provisional", 1)).toEqual({ session: "unsent", other: "keep" });
  expect(original).toEqual({ provisional: "unsent", other: "keep" });
});

test("existing session text stays in front and provisional input follows after a blank line", () => {
  expect(migrateProvisionalDraft({ provisional: "tail", session: "head" }, "session", "provisional", 2)).toEqual({ session: "head\n\ntail" });
  expect(migrateProvisionalDraft({ provisional: "same", session: "same" }, "session", "provisional", 2)).toEqual({ session: "same" });
});

test.each([
  [{}, 1],
  [{ provisional: "" }, 1],
  [{ provisional: "unsent" }, 0],
] as const)("provisional drafts without a browser edit or text never move (%j, %s)", (drafts, version) => {
  expect(migrateProvisionalDraft(drafts, "session", "provisional", version)).toBeNull();
});

test("migration never targets its own key", () => {
  expect(migrateProvisionalDraft({ provisional: "unsent" }, "provisional", "provisional", 1)).toBeNull();
});

test("repeated migration cannot duplicate the moved text", () => {
  const first = migrateProvisionalDraft({ provisional: "unsent" }, "session", "provisional", 1)!;
  expect(migrateProvisionalDraft(first, "session", "provisional", 1)).toBeNull();
});
