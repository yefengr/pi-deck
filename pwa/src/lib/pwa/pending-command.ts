import { commandNameSchema, commandSourceSchema, type WireCommand } from "@pi-deck/protocol/session";

/** 只随本次本地发送意图保留，不参与协议和历史。 */
export type LocalCommand = Pick<WireCommand, "name" | "source">;

export function matchesLocalCommand(text: string, command: LocalCommand | undefined): command is LocalCommand {
  if (!command || !commandNameSchema.safeParse(command.name).success || !commandSourceSchema.safeParse(command.source).success) return false;
  if (command.source === "skill" && (!command.name.startsWith("skill:") || command.name === "skill:")) return false;
  const invocation = `/${command.name}`;
  // Pi 以 ASCII 空格分隔调用及参数；不能把不同大小写、前缀或仅换行当成同一个调用。
  return text === invocation || text.startsWith(`${invocation} `);
}

export function captureLocalCommand(text: string, command?: LocalCommand): LocalCommand | undefined {
  if (matchesLocalCommand(text, command)) return { name: command.name, source: command.source };
}
