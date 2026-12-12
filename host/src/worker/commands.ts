import type { AgentSession } from '@earendil-works/pi-coding-agent';
import { commandNameSchema, MAX_COMMANDS, type ServerFrame, type WireCommand } from '@pi-deck/protocol/session';

const BUILTIN_COMMANDS = new Set(['new', 'compact', 'name', 'reload']);
const DISPLAY_SOURCES = ['skill', 'prompt', 'extension'] as const;

type CommandList = Pick<Extract<ServerFrame, { type: 'commands_list' }>, 'commands' | 'truncated'>;

export function getExtensionCommand(session: AgentSession, input: string) {
  if (!input.startsWith('/')) return undefined;
  // 当前锁定的 SDK 只用第一个 ASCII 空格分隔命令名，不修剪或折叠空白。
  const space = input.indexOf(' ');
  return session.extensionRunner.getCommand(input.slice(1, space === -1 ? undefined : space));
}

export function isSessionReloadCommand(text: string): boolean {
  return /^\/reload(?:$|\s)/.test(text);
}

export function listCommands(session: AgentSession): CommandList {
  const resolved = new Map<string, WireCommand['source']>();
  // 先按 SDK 派发顺序确定胜者；隐藏的命令仍会执行，不能让下层模板替代展示。
  for (const { invocationName } of session.extensionRunner.getRegisteredCommands()) resolved.set(invocationName, 'extension');
  for (const { name } of session.resourceLoader.getSkills().skills) {
    const command = `skill:${name}`;
    if (!resolved.has(command)) resolved.set(command, 'skill');
  }
  for (const { name } of session.promptTemplates) if (!resolved.has(name)) resolved.set(name, 'prompt');

  const showSkills = session.settingsManager.getEnableSkillCommands();
  const groups: Record<WireCommand['source'], WireCommand[]> = { skill: [], prompt: [], extension: [] };
  for (const [name, source] of resolved) {
    if (source === 'skill' && !showSkills) continue;
    if (BUILTIN_COMMANDS.has(name) || !commandNameSchema.safeParse(name).success) continue;
    groups[source].push({ name, source });
  }
  const visible = DISPLAY_SOURCES.flatMap((source) => groups[source].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  return { commands: visible.slice(0, MAX_COMMANDS), truncated: visible.length > MAX_COMMANDS };
}
