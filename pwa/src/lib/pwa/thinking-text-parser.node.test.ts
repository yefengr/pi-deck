import { expect, test } from "vitest";
import { ThinkingTextParser } from "./thinking-text-parser";

function baseline(text: string) {
  if (/[\ud800-\udbff]/u.test(text.at(-1) ?? "") || (text.endsWith("*") && !text.endsWith("**"))) text = text.slice(0, -1);
  return text.split(/[\r\n\u2028\u2029]/).map(line => line.replace(/\*{2,}|`/g, "").trim().replace(/\s+/g, " ")).find(Boolean);
}

test.each([
  "**First**\nbody\n**Last**", "**Title**  x\n**Next**", "**   **\n**Valid**", "\n \t\n  检查　 工具\t分组 \r\n正文",
  "**Unfinished", "An inline **bold** word.", "\t **Indent** \t\r\nrest", "\u00a0**not indented**",
  "**检查**：接着说明", "**检查** 接着说明", "\n\t\n\u00a0**检查\t　内容**\t 接着说明", "width * 2 and `x`",
  "*\t*", "** \t**", "***", "**未闭合\n正文**", "**完整**\n正文***", "**\t\r\u2028正文*\t*",
  "**Across\rline**\n**Later**", "**Across\u2028line**\nrest", "**A**\r**B**", "**A**\u2029**B**",
  "** \r **\n**Next**", "**A\r**B**", "***Bad***\n**Good**", "**Title**\r\n", "\n \t\r\n", "😀\tfoo\nbar",
])("matches the first readable line at every UTF-16 boundary: %j", text => {
  const parser = new ThinkingTextParser();
  const epoch = {};
  for (let length = 0; length <= text.length; length++) {
    const shown = text.slice(0, length);
    expect(parser.read(shown, epoch, true)).toBe(baseline(shown));
  }
});

test("shows unfinished bold text immediately and ignores subsequent lines even after they close", () => {
  const parser = new ThinkingTextParser();
  const epoch = {};
  for (const text of ["**检查", "**检查*", "**检查**"]) expect(parser.read(text, epoch, true)).toBe("检查");
  const prefix = "**检查**：说明\n";
  expect(parser.read(prefix, epoch, true)).toBe("检查：说明");
  expect(parser.read(prefix + "**后续未闭合".repeat(1000), epoch, true)).toBe("检查：说明");
  expect(parser.scannedCharacters).toBe(prefix.length);
});

test.each([
  { prefix: "x".repeat(240), suffix: "x".repeat(3760), summary: "x".repeat(240), budget: 240 },
  { prefix: "\n \t\nReasoning.\n", suffix: "More reasoning.\n".repeat(400), summary: "Reasoning.", budget: 15 },
  { prefix: "**First**\n", suffix: `${"x".repeat(4000)}\n**Last**`, summary: "First", budget: 10 },
])("scans only newly displayed characters until the summary is complete ($budget)", ({ prefix, suffix, summary, budget }) => {
  const parser = new ThinkingTextParser();
  const epoch = {};
  const text = prefix + suffix;
  for (let length = 0; length <= text.length; length += 17) {
    parser.read(text.slice(0, length), epoch, true);
    parser.read(text.slice(0, length), epoch, true);
  }
  expect(parser.read(text, epoch, true)).toBe(summary);
  expect(parser.scannedCharacters).toBe(budget);
});

test("stops when the next character cannot fit, even if it repeats the current suffix", () => {
  const parser = new ThinkingTextParser();
  const text = `${"x".repeat(237)}😀😀y`;
  expect(parser.read(text)).toBe(`${"x".repeat(237)}😀`);
  expect(parser.scannedCharacters).toBe(text.length - 1);
});

test("matches the summary oracle for deterministic mixed-boundary inputs", () => {
  const alphabet = ["*", "`", "A", "中", " ", "\t", "\n", "\r", "\u2028", "\u2029", "\u00a0", "\ufeff", "\ud83d", "\ude00"];
  let seed = 17;
  for (let sample = 0; sample < 1200; sample++) {
    const parser = new ThinkingTextParser();
    const epoch = {};
    let text = sample % 2 === 0 ? "**Title" : "";
    for (let index = 0; index < 48; index++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      text += alphabet[seed % alphabet.length]!;
      expect(parser.read(text, epoch, true)).toBe(baseline(text));
    }
    expect(parser.scannedCharacters).toBeLessThanOrEqual(text.length);
  }
});

test("formal takeover rebuilds once even without a trusted streaming epoch", () => {
  const parser = new ThinkingTextParser();
  const prefix = "**First**\n";
  const text = `${prefix}body\n**Latest**`;
  parser.read(text, undefined, true);
  expect(parser.read(text, undefined, false)).toBe("First");
  expect(parser.scannedCharacters).toBe(prefix.length * 2);
  parser.read(text, undefined, false);
  expect(parser.scannedCharacters).toBe(prefix.length * 2);
});

test("rebuilds on replacement, length rollback and loss of trusted epoch", () => {
  const parser = new ThinkingTextParser();
  const epoch = {};
  for (const [text, token] of [["**Old**", epoch], ["**New**", {}], ["**Longer**", epoch], ["x", epoch], ["**Other**", undefined], ["**First**", undefined]] as const) {
    expect(parser.read(text, token, true)).toBe(baseline(text));
  }
  const before = parser.scannedCharacters;
  parser.read("**First**", undefined, true);
  expect(parser.scannedCharacters).toBe(before);
});
