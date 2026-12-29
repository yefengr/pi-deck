import { expect, test } from "vitest";
import { localizeFeedback, safeFeedbackCatalog } from "@/lib/pwa/feedback-messages";
import { en } from "./messages/en";
import { zh } from "./messages/zh";

function leaves(value: unknown, path: string[] = []): Array<[string, unknown]> {
  if (typeof value === "string" || typeof value === "function") return [[path.join("."), value]];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => leaves(child, [...path, key]));
}

test("the Chinese dictionary covers every English entry with non-empty text of the same kind", () => {
  const english = new Map(leaves(en));
  const chinese = new Map(leaves(zh));
  expect([...chinese.keys()].sort()).toEqual([...english.keys()].sort());
  for (const [key, value] of chinese) {
    expect(typeof value, key).toBe(typeof english.get(key));
    if (typeof value === "string") expect(value.trim(), key).not.toBe("");
  }
});

test("the model chip describes the shared model and thinking settings in both languages", () => {
  expect(en.commands.modelSettings).toBe("Model and thinking");
  expect(zh.commands.modelSettings).toBe("模型与思考");
  expect(en.commands.modelChipLabel("Example model", "high")).toBe("Model and thinking settings, current Example model, thinking level high");
  expect(zh.commands.modelChipLabel("示例模型", "high")).toBe("模型与思考设置，当前 示例模型，思考级别 high");
  expect(en.commands.modelChipLabel("Example model", null)).toBe("Model and thinking settings, current Example model");
  expect(zh.commands.modelChipLabel("示例模型", null)).toBe("模型与思考设置，当前 示例模型");
});

test("registered conversation terms stay English in both interface languages", () => {
  expect(en.timeline.thinkingTrace).toBe("Thinking");
  expect(en.timeline.thinking).toBe("Thinking…");
  expect(en.timeline.working).toBe("Working…");
  for (const key of ["thinking", "thinkingTrace", "working"] as const) {
    expect(zh.timeline[key], key).toBe(en.timeline[key]);
  }
  expect([en.tools.actionRead, en.tools.actionCommand, en.tools.actionSearch, en.tools.actionEdit, en.tools.actionWrite]).toEqual(["Read", "Run", "Search", "Edit", "Write"]);
  for (const key of ["actionRead", "actionCommand", "actionSearch", "actionEdit", "actionWrite"] as const) {
    expect(zh.tools[key], key).toBe(en.tools[key]);
  }
  // 分类摘要是整句，随界面语言。
  expect(zh.tools.groupRead(2)).toBe("读取 2 个文件");
});

test("notification status counts use the local language and singular or plural forms", () => {
  expect(en.settings.notificationActive(1)).toBe("Active on 1 computer.");
  expect(en.settings.notificationActive(2)).toBe("Active on 2 computers.");
  expect(en.settings.notificationPending(1)).toBe("1 computer is waiting to sync.");
  expect(en.settings.notificationPending(2)).toBe("2 computers are waiting to sync.");
  expect(zh.settings.notificationActive(2)).toBe("已在 2 台电脑启用。");
  expect(zh.settings.notificationPending(2)).toBe("2 台电脑待同步。");
});

test("every safe feedback message has a Chinese translation", () => {
  for (const message of safeFeedbackCatalog()) {
    expect(localizeFeedback(message, "zh-CN"), message).not.toBe(message);
    expect(localizeFeedback(message, "en")).toBe(message);
  }
});
