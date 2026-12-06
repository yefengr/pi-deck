import { parseFrontmatter, type SettingsManager } from '@earendil-works/pi-coding-agent';
import { launchWireCommandSchema, type LaunchWireCommand } from '@pi-deck/protocol/control';
import { basename, dirname, isAbsolute, join, matchesGlob, relative, resolve, sep } from 'node:path';
import type { LaunchDirectory } from './project-launch-files.js';

type Source = 'skill' | 'prompt';
type IgnoreRule = { pattern: RegExp; negated: boolean };
type ResourceRoot = { directory: LaunchDirectory; base: string; source: Source; rootFiles: boolean; patterns: string[] };

const MAX_DEPTH = 8;
const MAX_ENTRIES = 4096;
const MAX_FILE_BYTES = 128 * 1024;
const IGNORE_FILES = ['.gitignore', '.ignore', '.fdignore'];
const HIDDEN_COMMANDS = new Set(['new', 'compact']);

// gitignore 的通配只跨显式的 **；不采用 glob 的花括号或 extglob 扩展。
function ignoreRegex(pattern: string): RegExp {
  let result = '';
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!;
    if (char === '\\' && index + 1 < pattern.length) {
      result += pattern[++index]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    } else if (char === '*') {
      if (pattern[index + 1] === '*' && (index === 0 || pattern[index - 1] === '/') &&
          (index + 2 === pattern.length || pattern[index + 2] === '/')) {
        index++;
        if (pattern[index + 1] === '/') { result += '(?:[^/]+/)*'; index++; }
        else result += '.*';
      } else result += '[^/]*';
    } else if (char === '?') result += '[^/]';
    else if (char === '[') {
      const end = pattern.indexOf(']', index + 1);
      if (end === -1) result += '\\[';
      else {
        let contents = pattern.slice(index + 1, end);
        if (contents.startsWith('!')) contents = `^${contents.slice(1)}`;
        else if (contents.startsWith('^')) contents = `\\${contents}`;
        result += `[${contents}]`;
        index = end;
      }
    } else result += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${result}$`);
}

function appendIgnoreRules(text: string, prefix: string, rules: IgnoreRule[]): void {
  for (const line of text.split(/\r?\n/)) {
    let pattern = line.replace(/(?<!\\)\s+$/, '');
    if (!pattern || pattern.startsWith('#')) continue;
    const negated = pattern.startsWith('!');
    if (negated) pattern = pattern.slice(1);
    if (pattern.startsWith('\\!')) pattern = pattern.slice(1);
    const anchored = pattern.startsWith('/');
    if (anchored) pattern = pattern.slice(1);
    if (!pattern) continue;
    // SDK 把当前层前缀加到规则上；带斜杠的规则相对于扫描根匹配。
    const directoryOnly = pattern.endsWith('/');
    if (directoryOnly) pattern = pattern.slice(0, -1);
    const scoped = `${prefix}${pattern}`;
    const anyLevel = !prefix && !anchored && !pattern.includes('/');
    const expression = ignoreRegex(scoped).source.slice(1, -1);
    rules.push({ pattern: new RegExp(`^(?:${anyLevel ? '(?:[^/]+/)*' : ''})${expression}${directoryOnly ? '/' : '/?$'}`), negated });
  }
}

function ignored(path: string, rules: IgnoreRule[]): boolean {
  let result = false;
  for (const rule of rules) if (rule.pattern.test(path)) result = !rule.negated;
  return result;
}

function enabled(path: string, patterns: string[], base: string): boolean {
  const paths = [relative(base, path), basename(path), path];
  const exact = [paths[0]!, path];
  if (basename(path) === 'SKILL.md') {
    paths.push(relative(base, dirname(path)), basename(dirname(path)), dirname(path));
    exact.push(relative(base, dirname(path)), dirname(path));
  }
  const normalize = (pattern: string) => pattern.replaceAll('\\', '/');
  const matches = (pattern: string) => paths.some((candidate) => matchesGlob(candidate, normalize(pattern)));
  const matchesExact = (pattern: string) => exact.includes(normalize(pattern).replace(/^\.\//, ''));
  if (patterns.some((pattern) => pattern.startsWith('-') && matchesExact(pattern.slice(1)))) return false;
  if (patterns.some((pattern) => pattern.startsWith('+') && matchesExact(pattern.slice(1)))) return true;
  return !patterns.some((pattern) => pattern.startsWith('!') && matches(pattern.slice(1)));
}

export function scanLaunchCommands(options: {
  project: LaunchDirectory;
  agent?: LaunchDirectory;
  home?: LaunchDirectory;
  settings: SettingsManager;
}): { commands: LaunchWireCommand[]; truncated: boolean } {
  let truncated = false;
  let entries = 0;
  let candidates = 0;
  const owned: LaunchDirectory[] = [];
  const roots: ResourceRoot[] = [];
  const resolved: Record<Source, Set<string>> = { skill: new Set(), prompt: new Set() };
  const visited = new Set<string>();
  const global = options.settings.getGlobalSettings();
  const project = options.settings.getProjectSettings();
  const patterns = (settings: typeof global, source: Source) =>
    (source === 'skill' ? settings.skills : settings.prompts) ?? [];

  function read(directory: LaunchDirectory, name: string): string | undefined {
    try { return directory.read(name, MAX_FILE_BYTES); }
    catch { truncated = true; return undefined; }
  }

  function child(directory: LaunchDirectory, name: string): LaunchDirectory | undefined {
    try { return directory.directory(name); }
    catch { truncated = true; return undefined; }
  }

  function descend(directory: LaunchDirectory | undefined, names: string[]): LaunchDirectory | undefined {
    for (const name of names) {
      if (!directory) return undefined;
      directory = child(directory, name);
      if (directory) owned.push(directory);
    }
    return directory;
  }

  function list(directory: LaunchDirectory): string[] {
    if (entries >= MAX_ENTRIES) { truncated = true; return []; }
    try {
      const result = directory.entries(MAX_ENTRIES - entries);
      entries += result.names.length;
      truncated ||= result.truncated;
      return result.names;
    } catch { truncated = true; return []; }
  }

  function add(directory: LaunchDirectory, name: string, root: ResourceRoot): void {
    if (candidates >= MAX_ENTRIES) { truncated = true; return; }
    candidates++;
    const path = join(directory.path, name);
    if (!enabled(path, root.patterns, root.base)) return;
    const key = `${root.source}:${path}`;
    if (visited.has(key)) return;
    visited.add(key);
    const text = read(directory, name);
    if (text === undefined) return;
    try {
      const { frontmatter } = parseFrontmatter<Record<string, unknown>>(text);
      if (root.source === 'skill' && (typeof frontmatter.description !== 'string' || !frontmatter.description.trim())) return;
      const skillName = typeof frontmatter.name === 'string' && frontmatter.name ? frontmatter.name : basename(directory.path);
      const command = root.source === 'skill' ? `skill:${skillName}` : basename(name, '.md');
      if (!launchWireCommandSchema.safeParse({ name: command, source: root.source }).success || HIDDEN_COMMANDS.has(command)) return;
      resolved[root.source].add(command);
    } catch { /* 无法解析的文本与 SDK 一样跳过，不把正文或错误送到线上。 */ }
  }

  function scan(root: ResourceRoot, directory = root.directory, depth = 0, inheritedRules: IgnoreRule[] = []): void {
    const rules = [...inheritedRules];
    const names = list(directory);
    const prefix = relative(root.directory.path, directory.path);
    for (const name of IGNORE_FILES) {
      const text = read(directory, name);
      if (text !== undefined) {
        try { appendIgnoreRules(text, prefix ? `${prefix}/` : '', rules); }
        catch { truncated = true; return; }
      }
    }
    const relativeName = (name: string) => prefix ? `${prefix}/${name}` : name;
    if (root.source === 'prompt') {
      for (const name of names) {
        if (!name.startsWith('.') && name.endsWith('.md') && !ignored(relativeName(name), rules)) add(directory, name, root);
      }
      return;
    }
    if (names.includes('SKILL.md') && !ignored(relativeName('SKILL.md'), rules)) {
      add(directory, 'SKILL.md', root);
      return;
    }
    for (const name of names) {
      if (name.startsWith('.') || name === 'node_modules') continue;
      const path = relativeName(name);
      if (ignored(path, rules) && ignored(`${path}/`, rules)) continue;
      if (depth >= MAX_DEPTH) {
        if ((root.rootFiles ? depth === 0 : depth > 0) && name.endsWith('.md') && !ignored(path, rules)) add(directory, name, root);
        else truncated = true;
        continue;
      }
      const subdirectory = child(directory, name);
      if (subdirectory) {
        try {
          if (ignored(`${path}/`, rules)) continue;
          scan(root, subdirectory, depth + 1, rules);
        } finally { subdirectory.close(); }
      } else if ((root.rootFiles ? depth === 0 : depth > 0) && name.endsWith('.md') && !ignored(path, rules)) {
        add(directory, name, root);
      }
    }
  }

  function defaults(base: LaunchDirectory | undefined, parts: string[], source: Source, settings: typeof global, rootFiles = true): void {
    if (!base) return;
    const directory = descend(base, parts);
    if (directory) roots.push({ directory, base: dirname(directory.path), source, rootFiles, patterns: patterns(settings, source) });
  }

  function explicit(base: string | undefined, settings: typeof global, authorized: LaunchDirectory[]): void {
    if (!base) return;
    for (const source of ['skill', 'prompt'] as const) {
      for (const input of patterns(settings, source)) {
        if (/^[!+\-]/.test(input)) continue;
        if (entries >= MAX_ENTRIES) { truncated = true; return; }
        entries++;
        if (!input.trim() || /^(?:[a-z][a-z\d+.-]*:|~(?!\/))|[$`|]/i.test(input)) { truncated = true; continue; }
        const value = input.startsWith('~/') && options.home ? join(options.home.path, input.slice(2)) : input;
        const path = resolve(base, value);
        const anchor = authorized.find((directory) => {
          const within = relative(directory.path, path);
          return !isAbsolute(within) && within !== '..' && !within.startsWith(`..${sep}`);
        });
        if (!anchor) { truncated = true; continue; }
        const within = relative(anchor.path, path);
        const parts = within ? within.split(sep) : [];
        if (parts.length > MAX_DEPTH) { truncated = true; continue; }
        const name = parts.pop();
        const parent = descend(anchor, parts);
        if (!parent) continue;
        const directory = name ? child(parent, name) : parent;
        if (directory) {
          if (name) owned.push(directory);
          scan({ directory, base, source, rootFiles: true, patterns: patterns(settings, source) });
        } else if (name?.endsWith('.md')) {
          add(parent, name, { directory: parent, base, source, rootFiles: true, patterns: patterns(settings, source) });
        } else truncated = true;
      }
    }
  }

  try {
    defaults(options.project, ['.pi', 'skills'], 'skill', project);
    defaults(options.project, ['.agents', 'skills'], 'skill', project, false);
    defaults(options.project, ['.pi', 'prompts'], 'prompt', project);
    defaults(options.agent, ['skills'], 'skill', global);
    defaults(options.home, ['.agents', 'skills'], 'skill', global, false);
    defaults(options.agent, ['prompts'], 'prompt', global);
    // 显式资源在 SDK 中先登记；Skill 的派发优先于同名模板，开关只控制可见性。
    explicit(join(options.project.path, '.pi'), project, [options.project]);
    const homeAgents = options.home ? descend(options.home, ['.agents']) : undefined;
    explicit(options.agent?.path, global, [options.agent, homeAgents].filter((directory): directory is LaunchDirectory => !!directory));
    for (const root of roots) scan(root);
    const showSkills = options.settings.getEnableSkillCommands();
    const commands = (['skill', 'prompt'] as const).flatMap((source) => [...resolved[source]]
      .filter((name) => source === 'skill' ? showSkills : !resolved.skill.has(name))
      .map((name) => ({ name, source })))
      .sort((left, right) => left.source === right.source ? (left.name < right.name ? -1 : left.name > right.name ? 1 : 0) : left.source === 'skill' ? -1 : 1);
    return { commands, truncated };
  } finally {
    for (const directory of owned.reverse()) directory.close();
  }
}
