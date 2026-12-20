import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync,
  symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CURRENT_SESSION_VERSION, SessionManager } from '@earendil-works/pi-coding-agent';
import { checkRestartFile } from '../dist/daemon/restart-file.js';

const STALE = { code: 'stale' };
const timestamp = new Date().toISOString();
const user = { role: 'user', content: 'first prompt', timestamp: 1 };
const assistant = { role: 'assistant', content: [{ type: 'text', text: 'reply' }], timestamp: 2 };
const row = (type, fields = {}) => ({ type, id: 'entry', parentId: null, timestamp, ...fields });
const message = (value = user) => row('message', { message: value });
const lines = (...entries) => `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;

function identity(path) {
  const { dev, ino } = lstatSync(path, { bigint: true });
  return `${dev}:${ino}`;
}

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'deck-restart-file-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'project');
  const sessionPath = join(root, 'session.jsonl');
  mkdirSync(cwd);
  const [dev, ino] = identity(cwd).split(':');
  const project = { project_id: randomUUID(), name: 'project', cwd, dev, ino };
  const sessionId = randomUUID();
  const header = { type: 'session', id: sessionId, cwd, version: CURRENT_SESSION_VERSION, timestamp };
  const plan = () => ({ operation: 'resume_slot', slotId: randomUUID(), project, sessionId, sessionPath,
    fileIdentity: identity(sessionPath) });
  return { root, cwd, project, sessionPath, header, plan };
}

test('空文件、只有原生头、名称/模型/草稿和非对话角色都不恢复', async (t) => {
  const { sessionPath, header, plan } = fixture(t);
  const settings = lines(header,
    row('session_info', { id: 'name', name: 'saved name' }),
    row('model_change', { id: 'model', parentId: 'name', provider: 'test', modelId: 'model' }),
    row('custom', { id: 'draft', parentId: 'model', customType: 'draft', data: { role: 'user', text: 'draft' } }),
    row('message', { parentId: 'draft', message: { role: 'system', content: 'instructions', timestamp: 1 } }));
  for (const input of ['', lines(header), settings]) {
    writeFileSync(sessionPath, input);
    await assert.rejects(checkRestartFile(plan()), STALE);
    assert.equal(readFileSync(sessionPath, 'utf8'), input);
  }
});

test('首条原生用户消息已持久化就可恢复，不用 SDK open、不写原件', async (t) => {
  const { root, cwd, project } = fixture(t);
  const manager = SessionManager.create(cwd, join(root, 'sessions'));
  manager.appendMessage(user);
  const sessionPath = manager.getSessionFile();
  const plan = { operation: 'resume_slot', slotId: randomUUID(), project, sessionId: manager.getSessionId(),
    sessionPath, fileIdentity: identity(sessionPath) };
  const stat = lstatSync(sessionPath, { bigint: true });
  const before = readFileSync(sessionPath);
  t.mock.method(SessionManager, 'open', () => assert.fail('不得用 SDK open 探测原件'));
  const verify = await checkRestartFile(plan);
  assert.equal(verify(), undefined);
  assert.deepEqual(readFileSync(sessionPath), before);
  assert.equal(lstatSync(sessionPath, { bigint: true }).mtimeNs, stat.mtimeNs);
  assert.equal(lstatSync(sessionPath, { bigint: true }).ctimeNs, stat.ctimeNs);
});

test('跨读取块的大消息及独立末条都按完整原生行核验，工作树 cwd 优先', async (t) => {
  const { root, sessionPath, header, plan } = fixture(t);
  const workspace = { cwd: join(root, 'worktree') };
  mkdirSync(workspace.cwd);
  writeFileSync(sessionPath, lines({ ...header, cwd: workspace.cwd }, message({ ...assistant,
    content: [{ type: 'text', text: '跨块🙂'.repeat(100_000) }] }),
  row('custom', { id: 'tail', parentId: 'entry', customType: 'test', data: '末条🙂'.repeat(100_000) })));
  const start = plan();
  await assert.rejects(checkRestartFile(start), STALE);
  assert.doesNotThrow(await checkRestartFile({ ...start, workspace }));
});

test('拒绝没有完整消息、尾行损坏和缺少原生结束换行', async (t) => {
  const { sessionPath, header, plan } = fixture(t);
  for (const input of [
    lines(header, row('message', { message: { role: 'user' } })),
    `${lines(header)}{"type":"message","message":{"role":"assistant"`,
    `${lines(header, message())}{"type":"message"`,
    `${lines(header, message())}{"type":"message"\n`,
    `${lines(header, message())}${JSON.stringify(row('custom', { id: 'tail', parentId: 'entry', customType: 'test' }))}`,
  ]) {
    writeFileSync(sessionPath, input);
    await assert.rejects(checkRestartFile(plan()), STALE);
    assert.equal(readFileSync(sessionPath, 'utf8'), input);
  }
});

test('缺少路径/身份、登记路径别名、会话头和文件身份不符都拒绝', async (t) => {
  const { root, sessionPath, header, plan } = fixture(t);
  writeFileSync(sessionPath, lines(header, message()));
  const saved = plan();
  const alias = join(root, 'alias.jsonl');
  const directoryAlias = join(root, 'alias-dir');
  symlinkSync(sessionPath, alias);
  symlinkSync(root, directoryAlias);
  const original = lstatSync(sessionPath, { bigint: true });
  for (const overrides of [
    { sessionPath: undefined }, { fileIdentity: undefined }, { sessionPath: join(root, 'missing') },
    { fileIdentity: '0:0' }, { sessionPath: alias }, { sessionPath: join(directoryAlias, 'session.jsonl') },
    { sessionId: randomUUID() }, { project: { ...saved.project, cwd: root } },
    { seedFileIdentity: { ino: String(original.ino), birthtimeNs: String(original.birthtimeNs + 1n) } },
  ]) await assert.rejects(checkRestartFile({ ...saved, ...overrides }), STALE);

  renameSync(sessionPath, `${sessionPath}.original`);
  writeFileSync(sessionPath, lines(header, message()));
  await assert.rejects(checkRestartFile(saved), STALE);
});

test('同步复查拦截同 inode 原地变更、截断、替换和移除', async (t) => {
  const { sessionPath, header, plan } = fixture(t);
  const input = lines(header, message());
  writeFileSync(sessionPath, input);
  const saved = plan();
  let verify = await checkRestartFile(saved);
  // 内容等长，inode 未变；仍应通过文件版本而非只用 dev:ino 判断。
  writeFileSync(sessionPath, input.replace('first prompt', 'other prompt'));
  utimesSync(sessionPath, 1, 1);
  assert.equal(identity(sessionPath), saved.fileIdentity);
  assert.throws(verify, STALE);

  verify = await checkRestartFile(saved);
  appendFileSync(sessionPath, lines(row('custom', { id: 'tail', parentId: 'entry', customType: 'later' })));
  truncateSync(sessionPath, input.length - 1);
  assert.throws(verify, STALE);

  writeFileSync(sessionPath, input);
  verify = await checkRestartFile(saved);
  renameSync(sessionPath, `${sessionPath}.original`);
  assert.throws(verify, STALE);
  writeFileSync(sessionPath, input);
  assert.throws(verify, STALE);
});
