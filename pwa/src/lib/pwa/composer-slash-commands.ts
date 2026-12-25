import { compactInstructionsSchema, MAX_COMMAND_DESCRIPTION_CHARS, type WireCommand } from "@pi-deck/protocol/session";
import { normalizeSessionName } from "./session-name-action";

export const NO_SLASH_COMMANDS: readonly WireCommand[] = [];
const COMPACT_COMMAND = "/compact";
export const SESSION_NAME_COMMAND = "name";
export const SESSION_RELOAD_COMMAND = "reload";
const NAME_COMMAND = `/${SESSION_NAME_COMMAND}`;
const RELOAD_COMMAND = `/${SESSION_RELOAD_COMMAND}`;

export function parseSessionReloadCommand(text: string): "reload" | "usage" | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(RELOAD_COMMAND)) return null;
  const rest = trimmed.slice(RELOAD_COMMAND.length);
  return !rest ? "reload" : /^\s/.test(rest) ? "usage" : null;
}

export function parseSessionNameCommand(text: string): { name: string } | "usage" | "invalid" | null {
  if (text !== NAME_COMMAND && !text.startsWith(`${NAME_COMMAND} `)) return null;
  const value = text.slice(NAME_COMMAND.length).trim();
  if (!value) return "usage";
  const name = normalizeSessionName(value);
  return name === undefined ? "invalid" : { name };
}

const reservedCommands = new Set(["new", "compact", SESSION_NAME_COMMAND, SESSION_RELOAD_COMMAND]);
export type ComposerCommand = WireCommand | { name: "compact" | "name" | "reload"; source: "builtin"; description: string };
export type CommandMatch = {
  command: ComposerCommand;
  label: string;
  hit?: { field: "name" | "description"; start: number; end: number };
};

/** 只用于展示和搜索。草稿、复制与发送仍使用完整调用名。 */
export function commandLabel(command: ComposerCommand): string {
  return command.source === "skill" ? command.name.replace(/^skill:/, "") : command.name;
}

/** 命中下标相对于展示名称或原始说明，不包含调用前缀。 */
export function matchCommands(prefix: string, builtins: readonly ComposerCommand[], commands: readonly WireCommand[]): CommandMatch[] {
  const skillsOnly = prefix.toLowerCase().startsWith("skill:");
  const query = skillsOnly ? prefix.slice("skill:".length) : prefix;
  if (query.length > MAX_COMMAND_DESCRIPTION_CHARS) return [];
  const pattern = query ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu") : null;
  const rows: CommandMatch[] = [];
  for (const command of [...builtins, ...commands]) {
    if (command.source !== "builtin" && reservedCommands.has(command.name)) continue;
    if (skillsOnly && command.source !== "skill") continue;
    rows.push({ command, label: commandLabel(command) });
  }
  if (!pattern) return rows;
  const exact: CommandMatch[] = [], starts: CommandMatch[] = [], contains: CommandMatch[] = [];
  for (const row of rows) {
    const hit = pattern.exec(row.label);
    if (!hit) continue;
    const start = hit.index, end = start + hit[0].length;
    const group = start !== 0 ? contains : end === row.label.length ? exact : starts;
    group.push({ ...row, hit: { field: "name", start, end } });
  }
  if (exact.length || starts.length || contains.length) return [...exact, ...starts, ...contains];
  return rows.flatMap(row => {
    const hit = pattern.exec(row.command.description ?? "");
    if (!hit) return [];
    return [{ ...row, hit: { field: "description" as const, start: hit.index, end: hit.index + hit[0].length } }];
  });
}

/** 仅识别输入框整体是一个命令 token 的情况，不保留正文区间。 */
export function slashCommandPrefix(draft: string): string | null {
  if (!draft.startsWith("/")) return null;
  const prefix = draft.slice(1);
  return /[\/\s\x00-\x1f\x7f-\x9f]/.test(prefix) ? null : prefix;
}

export function parseCompactCommand(text: string): { instructions?: string } | "invalid" | null {
  if (!text.startsWith(COMPACT_COMMAND)) return null;
  const rest = text.slice(COMPACT_COMMAND.length);
  if (rest && !/^\s/.test(rest)) return null;
  const instructions = rest.trim();
  if (!instructions) return {};
  return compactInstructionsSchema.safeParse(instructions).success ? { instructions } : "invalid";
}
