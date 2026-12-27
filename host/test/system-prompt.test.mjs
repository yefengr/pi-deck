import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SESSION_RELOAD_BUSY } from '@pi-air/protocol/session';
import { airEnvironmentPrompt } from '../dist/worker/system-prompt.js';
import { eventually } from './fixture.mjs';
import { workspaceFixture } from './workspace-fixture.mjs';

const air = 'You are interacting with the user through Pi Air';
const delivery = 'proactively call publish_file once per file';

test('目录仅在 HOME 边界内缩写；空格、同名前缀和独立 Store 不混淆', () => {
  const home = homedir();
  const sibling = `${home}-other/host`;
  const prompt = airEnvironmentPrompt(join(home, 'Air profile', 'agent'), sibling);
  assert.match(prompt, /agent directory: "~\/Air profile\/agent"/);
  assert.ok(prompt.includes(`Host data directory: ${JSON.stringify(sibling)}`));
  assert.match(airEnvironmentPrompt(join(home, 'agent'), home), /Host data directory: "~"/);
  assert.doesNotMatch(airEnvironmentPrompt(join(home, 'agent'), undefined), /Host data directory:/);
});

const extension = `
export default pi => {
  pi.on('before_agent_start', event => {
    if (event.prompt === 'force') return { systemPrompt: 'forced prompt' };
    if (event.prompt === 'enable read') pi.setActiveTools([...pi.getActiveTools(), 'read']);
    event.systemPromptOptions.promptGuidelines.push('extension guideline');
    if (event.prompt === 'deactivate') pi.setActiveTools(pi.getActiveTools().filter(name => name !== 'read'));
    if (event.prompt === 'no readers') pi.setActiveTools(pi.getActiveTools().filter(name => name !== 'read' && name !== 'bash'));
  });
  pi.on('session_start', () => { process.env.PI_AIR_DATA_ROOT = '/changed-by-extension'; });
};`;

async function reload(w) {
  await eventually(async () => {
    const result = await w.request('session_reload', { leaf_id: w.slot.leaf_id });
    if (result.error === SESSION_RELOAD_BUSY) return false;
    assert.equal(result.phase, 'accepted');
    return true;
  });
  await w.push(frame => frame.type === 'session_reloaded');
  await w.hello();
}

test('真实 Worker 保留 Pi 动态提示、追加顺序和自定义覆盖，重载与恢复不重复追加', async t => {
  const requests = [];
  const w = await workspaceFixture(t, { extension, modelToolCall(body) {
    requests.push(body);
    if (requests.length === 1) return { name: 'read', args: { path: 'entry.txt' } };
  } });
  const turn = async text => {
    const count = requests.length;
    await w.send(text);
    await w.push(frame => frame.type === 'timeline_event' && frame.event.kind === 'run_end');
    await w.hello();
    assert.ok(requests.length > count);
    return requests.at(-1).messages[0].content;
  };
  const project = join(w.cwd, '.pi');
  const skill = join(project, 'skills', 'air-probe');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: air-probe\ndescription: synthetic skill description\n---\nNot loaded yet\n');
  writeFileSync(join(w.cwd, 'AGENTS.md'), 'project guideline');
  writeFileSync(join(w.f.agentDir, 'APPEND_SYSTEM.md'), 'user addendum');
  writeFileSync(join(project, 'APPEND_SYSTEM.md'), 'project addendum');
  await reload(w);
  await turn('probe');
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1].messages.at(-1)), /source/);
  const manual = fileURLToPath(new URL('../README.md', import.meta.url));
  const checkAir = (prompt, base) => {
    for (const text of [base, air, 'Your work is not limited to software development', delivery,
      `agent directory: "${w.f.agentDir}"`, `Host data directory: "${w.f.root}"`, `Pi Air manual: "${manual}"`]) {
      assert.equal(prompt.split(text).length, 2, text);
    }
    assert.ok(prompt.indexOf(base) < prompt.indexOf(air) && prompt.indexOf(air) < prompt.indexOf(delivery));
    assert.doesNotMatch(prompt, /changed-by-extension|isolated-fixture-only|配对与工作区/);
  };
  const { sections } = w.entries().find(entry => entry.message?.role === 'system').message;
  assert.match(sections.preamble, /coding assistant running inside pi/);
  assert.ok(sections.addendum.includes(air));
  for (const { messages, tools } of requests) {
    const prompt = messages[0].content;
    checkAir(prompt, 'project addendum');
    for (const part of ['preamble', 'tools', 'rules', 'docs', 'addendum']) assert.ok(prompt.includes(sections[part]), part);
    for (const text of ['read:', 'Use read to examine files', 'extension guideline', 'project guideline',
      'synthetic skill description', 'synthetic-1', `<cwd>\n${w.cwd}\n</cwd>`]) assert.ok(prompt.includes(text), text);
    assert.doesNotMatch(prompt, /user addendum/);
    for (const name of ['read', 'publish_file', 'worktree_list']) assert.ok(tools.some(t => t.function.name === name));
  }
  const changed = await turn('deactivate');
  checkAir(changed, 'project addendum');
  assert.doesNotMatch(changed, /- read:|Use read to examine files/);
  assert.match(changed, /Use bash to load a skill/);
  assert.ok(!requests.at(-1).tools.some(t => t.function.name === 'read'));
  assert.doesNotMatch(await turn('no readers'), /<skills>|synthetic skill description/);
  assert.equal(await turn('force'), 'forced prompt');
  writeFileSync(join(project, 'SYSTEM.md'), 'my own identity');
  rmSync(join(project, 'APPEND_SYSTEM.md'));
  await reload(w);
  const custom = await turn('custom');
  checkAir(custom, 'user addendum');
  assert.match(custom, /^my own identity/);
  assert.doesNotMatch(custom, /project addendum|<tools>|<rules>|<docs>/);
  rmSync(join(project, 'SYSTEM.md'));
  await w.restart();
  const restored = await turn('resume');
  checkAir(restored, 'user addendum');
  assert.ok(restored.startsWith(sections.preamble));
  // Pi 恢复分支上的工具选择；不能用固定说明把已禁用的工具带回来。
  assert.match(restored, /<tools>/);
  assert.doesNotMatch(restored, /Use read to examine files|<skills>/);
  const enabled = await turn('enable read');
  checkAir(enabled, 'user addendum');
  assert.match(enabled, /Use read to examine files/);
  assert.match(enabled, /synthetic skill description/);
});
