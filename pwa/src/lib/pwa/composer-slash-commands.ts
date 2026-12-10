import { compactInstructionsSchema, type WireCommand } from "@pi-deck/protocol/session";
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
