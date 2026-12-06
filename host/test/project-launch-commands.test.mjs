import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';

// SDK 导入也只看到隔离目录，避免测试接触真实 HOME 或 agentDir。
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'pi-deck-launch-commands-')));
const previous = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
process.env.HOME = join(sandbox, 'home');
process.env.PI_CODING_AGENT_DIR = join(sandbox, 'agent');
mkdirSync(process.env.HOME);
mkdirSync(process.env.PI_CODING_AGENT_DIR);
after(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(sandbox, { recursive: true, force: true });
});
const { SettingsManager } = await import('@earendil-works/pi-coding-agent');
const { LaunchDirectory } = await import('../dist/daemon/project-launch-files.js');
const { scanLaunchCommands } = await import('../dist/daemon/project-launch-commands.js');

function world(t) {
  const root = mkdtempSync(join(sandbox, 'case-'));
  const paths = { project: join(root, 'project'), agent: join(root, 'agent'), home: join(root, 'home') };
  for (const path of Object.values(paths)) mkdirSync(path);
  const directories = Object.fromEntries(Object.entries(paths).map(([key, path]) => [key, LaunchDirectory.open(path)]));
  t.after(() => { for (const directory of Object.values(directories)) directory.close(); });
  function put(scope, path, text = 'private prompt text /private/fixture/secret') {
    const target = join(paths[scope], path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
    return target;
  }
  function skill(scope, path, name, extra = '') {
    return put(scope, path, `---\n${name === undefined ? '' : `name: ${JSON.stringify(name)}\n`}description: private description /private/fixture\n${extra}---\nprivate skill body`);
  }
  function scan(global = {}, project = {}) {
    const settings = SettingsManager.fromStorage({
      withLock(scope, callback) { callback(JSON.stringify(scope === 'global' ? global : project)); },
    }, { projectTrusted: true });
    const result = scanLaunchCommands({ ...directories, settings });
    for (const directory of Object.values(directories)) directory.check();
    return result;
  }
  return { paths, directories, put, skill, scan };
}

const command = (name, source = 'skill') => ({ name: source === 'skill' ? `skill:${name}` : name, source });

test('只发现授权的默认目录，遵守两种 Skill 模式、停止递归与安全投影', (t) => {
  const f = world(t);
  f.skill('project', '.pi/skills/root.md', 'pi-root');
  f.skill('project', '.pi/skills/deep/ignored.md', 'pi-nested-file');
  f.skill('project', '.pi/skills/declared/SKILL.md', 'declared');
  f.skill('project', '.pi/skills/declared/child/SKILL.md', 'stopped');
  f.skill('project', '.agents/skills/root.md', 'agents-root');
  f.skill('project', '.agents/skills/deep/child.md', 'agents-child');
  f.skill('agent', 'skills/fallback/SKILL.md', undefined);
  f.skill('home', '.agents/skills/home/SKILL.md', 'home');
  f.skill('project', '.pi/skills/.hidden/SKILL.md', 'hidden');
  f.skill('project', '.pi/skills/node_modules/SKILL.md', 'dependency');
  f.put('project', '.pi/prompts/z-template.md');
  f.put('agent', 'prompts/A-template.md');
  f.put('project', '.pi/prompts/nested/ignored.md');
  f.put('project', '.agents/prompts/not-default.md');
  f.put('home', '.agents/prompts/not-default.md');
  f.put('project', '.pi/prompts/new.md');
  f.put('project', '.pi/prompts/compact.md');
  f.put('project', '.pi/prompts/invalid name.md');
  f.put('project', '.pi/prompts/.hidden.md');
  f.skill('project', '.pi/skills/invalid/SKILL.md', 'invalid/name');
  f.skill('project', '.pi/skills/long/SKILL.md', 'x'.repeat(123));
  f.put('project', '.pi/skills/no-description/SKILL.md', '---\nname: missing\n---\ntext');
  f.put('project', '.pi/prompts/bad-yaml.md', '---\nbroken: [\n---\ntext');
  const result = f.scan();
  assert.deepEqual(result, { commands: [
    ...['agents-child', 'declared', 'fallback', 'home', 'pi-root'].map((name) => command(name)),
    command('A-template', 'prompt'), command('z-template', 'prompt'),
  ], truncated: false });
  const wire = JSON.stringify(result);
  for (const value of [f.paths.project, f.paths.agent, f.paths.home, 'private', 'description', 'body']) assert.equal(wire.includes(value), false);
});

test('Skill 先于模板去重，禁用展示仍遮蔽同名模板', (t) => {
  const f = world(t);
  f.skill('project', '.pi/skills/shared/SKILL.md', 'shared');
  f.skill('project', '.agents/skills/shared/SKILL.md', 'shared');
  f.skill('agent', 'skills/shared/SKILL.md', 'shared');
  f.put('project', '.pi/prompts/skill:shared.md');
  f.put('project', '.pi/prompts/shared.md');
  f.put('agent', 'prompts/shared.md');
  assert.deepEqual(f.scan().commands, [command('shared'), command('shared', 'prompt')]);
  assert.deepEqual(f.scan({ enableSkillCommands: false }).commands, [command('shared', 'prompt')]);
});

test('覆写匹配相对路径、basename、绝对路径及 SKILL 父目录，最终减号优先', (t) => {
  const f = world(t);
  for (const name of ['alpha', 'beta', 'gamma', 'delta']) f.skill('project', `.pi/skills/${name}/SKILL.md`, name);
  f.skill('project', '.agents/skills/other/SKILL.md', 'other');
  f.put('project', '.pi/prompts/blocked.md');
  f.put('project', '.pi/prompts/visible.md');
  f.put('agent', 'prompts/blocked.md');
  const project = {
    skills: ['!alpha', '!skills/beta', `!${join(f.paths.project, '.pi/skills/gamma')}`, '+skills/beta', '-skills/beta', '!skills/other'],
    prompts: ['!blocked.md'],
  };
  assert.deepEqual(f.scan({ prompts: ['!blocked.md'] }, project), {
    commands: [command('delta'), command('visible', 'prompt')], truncated: false,
  });
  assert.deepEqual(f.scan({ prompts: ['!**'] }, { skills: ['!**', '+skills/alpha'], prompts: ['!**'] }).commands, [command('alpha')]);
});

test('每层 ignore 支持锚定、glob、目录及有序否定，提示词也尊重 ignore', (t) => {
  const f = world(t);
  f.put('project', '.agents/skills/.gitignore', '/anchored/\nblocked*/\n*.md\n!keep.md\n!SKILL.md\n');
  f.put('project', '.agents/skills/.ignore', '!reinclude.md\n');
  f.put('project', '.agents/skills/.fdignore', 'reinclude.md\n');
  for (const name of ['anchored', 'blocked-dir', 'safe']) f.skill('project', `.agents/skills/${name}/SKILL.md`, name);
  f.skill('project', '.agents/skills/nested/anchored/SKILL.md', 'nested-anchored');
  f.skill('project', '.agents/skills/nested/keep.md', 'keep');
  f.skill('project', '.agents/skills/nested/drop.md', 'drop');
  f.skill('project', '.agents/skills/nested/reinclude.md', 'reinclude');
  f.put('project', '.agents/skills/nested/.gitignore', 'local*/\n');
  f.skill('project', '.agents/skills/nested/local-block/SKILL.md', 'local-block');
  f.put('project', '.pi/prompts/.gitignore', '*.md\n!visible.md\n');
  f.put('project', '.pi/prompts/visible.md');
  f.put('project', '.pi/prompts/hidden.md');
  assert.deepEqual(f.scan(), {
    commands: ['keep', 'nested-anchored', 'safe'].map((name) => command(name)).concat(command('visible', 'prompt')), truncated: false,
  });
});

test('授权内显式文件及目录可扫描，外部路径不读且不执行包或命令', (t) => {
  const f = world(t);
  f.skill('project', '.pi/extra/SKILL.md', 'explicit');
  f.put('project', '.pi/custom/custom.md');
  f.put('agent', 'extra/global.md');
  f.put('home', 'outside.md');
  const result = f.scan({ prompts: ['extra/global.md', join(f.paths.home, 'outside.md'), 'npm:unsafe', '$(touch marker)'], packages: ['npm:unsafe'] }, {
    skills: ['extra'], prompts: ['custom'],
  });
  assert.deepEqual(result.commands, [command('explicit'), command('custom', 'prompt'), command('global', 'prompt')]);
  assert.equal(result.truncated, true);
});

test('拒绝中间和末级符号链接、硬链接与超大文件，不泄露正文路径', (t) => {
  const f = world(t);
  const outside = f.skill('home', 'outside/SKILL.md', 'outside');
  mkdirSync(join(f.paths.project, '.pi/skills'), { recursive: true });
  mkdirSync(join(f.paths.project, '.pi/prompts'), { recursive: true });
  symlinkSync(join(f.paths.home, 'outside'), join(f.paths.project, '.pi/skills/linked'));
  symlinkSync(outside, join(f.paths.project, '.pi/prompts/linked.md'));
  linkSync(outside, join(f.paths.project, '.pi/prompts/hard.md'));
  f.put('project', '.pi/prompts/oversized.md', 'x'.repeat(128 * 1024 + 1));
  f.put('project', '.pi/prompts/safe.md');
  assert.deepEqual(f.scan(), { commands: [command('safe', 'prompt')], truncated: true });
  mkdirSync(join(f.paths.agent, 'real'), { recursive: true });
  symlinkSync(join(f.paths.agent, 'real'), join(f.paths.agent, 'skills'));
  assert.equal(f.scan().commands.some(({ name }) => name.includes('outside')), false);
});

test('深度上限与单文件边界生效，输出不在静态阶段截到 256', (t) => {
  const f = world(t);
  f.skill('project', `.pi/skills/${Array(8).fill('d').join('/')}/SKILL.md`, 'depth-eight');
  f.skill('project', `.pi/skills/${Array(9).fill('e').join('/')}/SKILL.md`, 'depth-nine');
  for (let index = 0; index < 300; index++) f.put('agent', `prompts/c${String(index).padStart(3, '0')}.md`);
  f.put('agent', 'prompts/size-boundary.md', 'x'.repeat(128 * 1024));
  const result = f.scan();
  assert.equal(result.commands.length, 302);
  assert.equal(result.commands[0].name, 'skill:depth-eight');
  assert.equal(result.commands.some(({ name }) => name === 'skill:depth-nine'), false);
  assert.equal(result.truncated, true);
});

test('总条目预算为 4096，触限明确报告截断', (t) => {
  const f = world(t);
  for (let index = 0; index < 4100; index++) f.put('project', `.pi/prompts/c${String(index).padStart(4, '0')}.md`);
  const result = f.scan();
  assert.equal(result.commands.length, 4096);
  assert.equal(result.truncated, true);
});

test('不存在的可选目录不构成截断', (t) => {
  const f = world(t);
  assert.deepEqual(scanLaunchCommands({ project: f.directories.project, settings: SettingsManager.inMemory() }), { commands: [], truncated: false });
});
