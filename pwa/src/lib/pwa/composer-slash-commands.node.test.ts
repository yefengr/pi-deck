import { MAX_COMPACT_INSTRUCTIONS_CHARS } from "@pi-deck/protocol/session";
import { expect, test } from "vitest";
import { parseCompactCommand, slashCommandPrefix } from "./composer-slash-commands";

test("reads one whole slash token without treating trailing text as an editable prefix", () => {
  expect(slashCommandPrefix("/")).toBe("");
  expect(slashCommandPrefix("/sKiLl:复查")).toBe("sKiLl:复查");
  for (const draft of ["", "hello /", "/skill:one rest", "/skill\n", "/one/two", "/\x7f"]) {
    expect(slashCommandPrefix(draft)).toBeNull();
  }
});

test("reserves only the exact lowercase /compact name with a whitespace delimiter", () => {
  for (const text of ["/compactish", "/COMPACT", "/compact:more", "hello /compact", "/new"]) expect(parseCompactCommand(text)).toBeNull();
  expect(parseCompactCommand("/compact")).toEqual({});
  expect(parseCompactCommand("/compact\t \n")).toEqual({});
  expect(parseCompactCommand("/compact\n  Keep logs\tand IDs\nLeave notes  ")).toEqual({ instructions: "Keep logs\tand IDs\nLeave notes" });
});

test("checks trimmed compact instructions using the shared UTF-16 and control-character limits", () => {
  const limit = "🙂".repeat(MAX_COMPACT_INSTRUCTIONS_CHARS / 2);
  expect(parseCompactCommand(`/compact ${limit}  `)).toEqual({ instructions: limit });
  expect(parseCompactCommand(`/compact ${limit}!`)).toBe("invalid");
  expect(parseCompactCommand("/compact before\x00after")).toBe("invalid");
  expect(parseCompactCommand("/compact before\x85after")).toBe("invalid");
});
