import type { AgentSession } from '@earendil-works/pi-coding-agent';
import { launchWireCommandSchema, MAX_LAUNCH_COMMANDS, type LaunchWireCommand } from '@pi-deck/protocol/control';
import { commandNameSchema, MAX_COMMANDS, type WireCommand } from '@pi-deck/protocol/session';
import { commandDescription } from './command-description.js';
import type { Sdk } from './runtime.js';

const BUILTIN_COMMANDS = new Set(['new', 'compact', 'name', 'reload']);

// 两个入口使用相同的可替换工厂，是否启用、重名后缀均交给 SDK 解析。
export function mcpCommandFactory(sdk: Sdk) {
  return { name: 'mcp', factory: sdk.createMcpExtension(), builtin: true, replaceable: true } as const;
}

export function getExtensionCommand(session: AgentSession, input: string) {
  if (!input.startsWith('/')) return undefined;
  // 当前锁定的 SDK 只用第一个 ASCII 空格分隔命令名，不修剪或折叠空白。
  const space = input.indexOf(' ');
  return session.extensionRunner.getCommand(input.slice(1, space === -1 ? undefined : space));
}

/** 可手打隐藏技能，不以可见目录或截断结果作为调用依据。 */
export function skillInvocation(session: AgentSession, text: string): string | undefined {
  if (!text.startsWith('/skill:') || getExtensionCommand(session, text)) return;
  const token = text.split(' ', 1)[0]!;
  const name = token.slice('/skill:'.length);
  return session.resourceLoader.getSkills().skills.some((skill) => skill.name === name) ? token : undefined;
}

export function isSessionReloadCommand(text: string): boolean {
  return /^\/reload(?:$|\s)/.test(text);
}

function byName(left: WireCommand, right: WireCommand): number {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

function catalog(session: AgentSession, launch: boolean) {
  const taken = new Set(BUILTIN_COMMANDS);
  const showSkills = session.settingsManager.getEnableSkillCommands();
  const skills: LaunchWireCommand[] = [];
  const prompts: LaunchWireCommand[] = [];
  const extensions: WireCommand[] = [];
  const nameSchema = launch ? launchWireCommandSchema.shape.name : commandNameSchema;
  // 先按 SDK 派发顺序占名，再判断入口和可见性；隐藏项也不能让同名模板冒充。
  function claim(name: string): boolean {
    if (taken.has(name)) return false;
    taken.add(name);
    return nameSchema.safeParse(name).success;
  }
  for (const { invocationName: name, description } of session.extensionRunner.getRegisteredCommands()) {
    if (claim(name) && !launch) extensions.push({ name, source: 'extension', ...describe(description) });
  }
  for (const skill of session.resourceLoader.getSkills().skills) {
    const name = `skill:${skill.name}`;
    if (claim(name) && showSkills) skills.push({ name, source: 'skill', ...describe(skill.description) });
  }
  for (const { name, description, content } of session.promptTemplates) {
    if (claim(name)) prompts.push({ name, source: 'prompt', ...describe(description, content) });
  }
  return { resources: [...skills.sort(byName), ...prompts.sort(byName)], extensions: extensions.sort(byName) };
}

function describe(value: unknown, templateBody?: string) {
  const description = commandDescription(value, templateBody);
  return description === undefined ? {} : { description };
}

export function listCommands(session: AgentSession) {
  const { resources, extensions } = catalog(session, false);
  const visible = [...resources, ...extensions];
  return { commands: visible.slice(0, MAX_COMMANDS), truncated: visible.length > MAX_COMMANDS };
}

export function staticCommands(session: AgentSession) {
  const { resources } = catalog(session, true);
  return { commands: resources.slice(0, MAX_LAUNCH_COMMANDS), truncated: resources.length > MAX_LAUNCH_COMMANDS };
}
