import { compactInstructionsSchema, type WireCommand } from "@pi-deck/protocol/session";

export const NO_SLASH_COMMANDS: readonly WireCommand[] = [];
const COMPACT_COMMAND = "/compact";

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
