import { commandNameSchema, MAX_TEXT_CHARS, type JsonValue } from "@pi-deck/protocol/session";
import { userContentBlocks } from "./attachment_content.js";

const SKILL_PREFIX = '<skill name="';
const LOCATION_ATTRIBUTE = '" location="';
const SDK_REFERENCE_PREFIX = '">\nReferences are relative to ';
const SDK_REFERENCE_END = ".\n\n";
const SDK_SKILL_CLOSE = "\n</skill>";
const SDK_ARGS_SEPARATOR = "\n\n";
const NEUTRAL_SKILL = "[Skill]";

function expandedSkillDisplay(text: string): string | undefined {
  if (!text.startsWith(SKILL_PREFIX)) return undefined;
  const nameEnd = text.indexOf(LOCATION_ATTRIBUTE, SKILL_PREFIX.length);
  if (nameEnd < 0) return undefined;
  const locationStart = nameEnd + LOCATION_ATTRIBUTE.length;
  const referencePrefix = text.indexOf(SDK_REFERENCE_PREFIX, locationStart);
  if (referencePrefix < 0) return undefined;
  const name = text.slice(SKILL_PREFIX.length, nameEnd);
  const command = `skill:${name}`;
  if (!/^[a-z0-9-]+$/.test(name) || !commandNameSchema.safeParse(command).success) return NEUTRAL_SKILL;
  const display = `/${command}`;

  // 当前锁定的 SDK 不转义属性或正文。用整个包络的唯一闭合判断边界，不把伪闭合后的正文当成参数。
  const referencePath = referencePrefix + SDK_REFERENCE_PREFIX.length;
  const referenceEnd = text.indexOf(SDK_REFERENCE_END, referencePath);
  const close = text.indexOf(SDK_SKILL_CLOSE);
  if (referencePrefix === locationStart || referenceEnd <= referencePath
    || close < referenceEnd + SDK_REFERENCE_END.length || close !== text.lastIndexOf(SDK_SKILL_CLOSE)) return display;
  const tail = close + SDK_SKILL_CLOSE.length;
  if (!text.startsWith(SDK_ARGS_SEPARATOR, tail)) return display;
  const args = text.slice(tail + SDK_ARGS_SEPARATOR.length);
  if (!args || args !== args.trim() || display.length + 1 + args.length > MAX_TEXT_CHARS) return display;
  return `${display} ${args}`;
}

export function displayUserBlocks(content: unknown): JsonValue[] {
  const blocks = userContentBlocks(content);
  const first = blocks[0];
  if (!first || typeof first !== "object" || Array.isArray(first) || first.type !== "text" || typeof first.text !== "string") return blocks;
  const display = expandedSkillDisplay(first.text);
  if (display !== undefined) blocks[0] = { type: "text", text: display };
  return blocks;
}
