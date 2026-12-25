import { MAX_DISPLAY_NAME_BYTES } from "@pi-deck/protocol/outer";
import { MAX_COMPACT_INSTRUCTIONS_CHARS } from "@pi-deck/protocol/session";
import { expect, test } from "vitest";
import { matchCommands, parseCompactCommand, parseSessionNameCommand, parseSessionReloadCommand, slashCommandPrefix } from "./composer-slash-commands";

test("matches all visible names before descriptions, keeps source order within each rank and treats queries literally", () => {
  const builtins = [{ name: "name", source: "builtin", description: "重命名" }] as const;
  const commands = [
    { name: "skill:operate-pdf", source: "skill", description: "预览 CSS" },
    { name: "skill:pdf-reader", source: "skill", description: "name" },
    { name: "PDF", source: "prompt", description: "读取" },
    { name: "pdf-test", source: "extension", description: "测试 [.*] PDF" },
  ] as const;
  const names = (prefix: string) => matchCommands(prefix, builtins, commands).map(row => row.command.name);
  expect(names("")).toEqual(["name", ...commands.map(entry => entry.name)]);
  expect(names("Na")).toEqual(["name"]);
  expect(names("pdf")).toEqual(["PDF", "skill:pdf-reader", "pdf-test", "skill:operate-pdf"]);
  expect(names("skill:")).toEqual(["skill:operate-pdf", "skill:pdf-reader"]);
  expect(names("SKILL:pdf")).toEqual(["skill:pdf-reader", "skill:operate-pdf"]);
  expect(names("skill:测试")).toEqual([]);
  expect(names("预")).toEqual(["skill:operate-pdf"]);
  expect(names("[.*]")).toEqual(["pdf-test"]);
  expect(names("xyz")).toEqual([]);
  expect(matchCommands("css", builtins, commands)[0]).toMatchObject({ label: "operate-pdf", hit: { field: "description", start: 3, end: 6 } });
});

test("reads one whole slash token without treating trailing text as an editable prefix", () => {
  expect(slashCommandPrefix("/")).toBe("");
  expect(slashCommandPrefix("/sKiLl:复查")).toBe("sKiLl:复查");
  for (const draft of ["", "hello /", "/skill:one rest", "/skill\n", "/one/two", "/\x7f"]) {
    expect(slashCommandPrefix(draft)).toBeNull();
  }
});

test('provider arguments follow the normal end of command completion', () => {
  for (const input of ['/provider ', '/provider group', '/provider list']) expect(slashCommandPrefix(input)).toBeNull();
});

test("reserves only the exact lowercase /compact name with a whitespace delimiter", () => {
  for (const text of ["/compactish", "/COMPACT", "/compact:more", "hello /compact", "/new"]) expect(parseCompactCommand(text)).toBeNull();
  expect(parseCompactCommand("/compact")).toEqual({});
  expect(parseCompactCommand("/compact\t \n")).toEqual({});
  expect(parseCompactCommand("/compact\n  Keep logs\tand IDs\nLeave notes  ")).toEqual({ instructions: "Keep logs\tand IDs\nLeave notes" });
});

test("reserves standalone /reload and rejects arguments without matching other command names", () => {
  for (const text of ["/reload-other", "/reloader", "/reload:more", "/RELOAD", "look at /reload"]) expect(parseSessionReloadCommand(text)).toBeNull();
  for (const text of ["/reload", "  /reload \t\n"]) expect(parseSessionReloadCommand(text)).toBe("reload");
  for (const text of ["/reload extra", "/reload\textra", "/reload\nextra"]) expect(parseSessionReloadCommand(text)).toBe("usage");
});

test("checks trimmed compact instructions using the shared UTF-16 and control-character limits", () => {
  const limit = "🙂".repeat(MAX_COMPACT_INSTRUCTIONS_CHARS / 2);
  expect(parseCompactCommand(`/compact ${limit}  `)).toEqual({ instructions: limit });
  expect(parseCompactCommand(`/compact ${limit}!`)).toBe("invalid");
  expect(parseCompactCommand("/compact before\x00after")).toBe("invalid");
  expect(parseCompactCommand("/compact before\x85after")).toBe("invalid");
});

test("matches Pi TUI's exact /name token or a literal space followed by arguments", () => {
  for (const text of ["/names", "/NAME", "/name:more", "/name\tother", "/name\nother", " /name", "hello /name"]) {
    expect(parseSessionNameCommand(text)).toBeNull();
  }
  expect(parseSessionNameCommand("/name")).toBe("usage");
  expect(parseSessionNameCommand("/name \t\n")).toBe("usage");
  expect(parseSessionNameCommand("/name   Roadmap  复盘  ")).toEqual({ name: "Roadmap  复盘" });
});

test("validates /name using the shared display-name byte and character limits", () => {
  const limit = "好".repeat(Math.floor(MAX_DISPLAY_NAME_BYTES / 3)) + "a".repeat(MAX_DISPLAY_NAME_BYTES % 3);
  expect(parseSessionNameCommand(`/name ${limit}`)).toEqual({ name: limit });
  for (const invalid of [`${limit}a`, "bad\x00name", "bad\nname", "/private/path", "bad\\name"]) {
    expect(parseSessionNameCommand(`/name ${invalid}`)).toBe("invalid");
  }
});
