import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { CONTROL_VERSION, controlResponseFitsRelayFrame } from '@pi-deck/protocol/control';
import { ATTACHMENT_MESSAGE_TYPE, ATTACHMENT_METADATA_TYPE, PUBLISHED_FILE_TYPE } from '@pi-deck/protocol/session';
import { DeckError } from '../dist/daemon/store-types.js';
import { isRegisteredProjectDirectory } from '../dist/daemon/supervisor-paths.js';
import { readSessionHistory } from '../dist/daemon/worktree-history.js';
import { TIMELINE_MARKER, TimelineRuntime } from '../dist/worker/timeline/runtime.js';

const user = (content) => ({ role: 'user', content, timestamp: 1 });
const assistant = (text) => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: 2 });
const identity = (path) => {
  const stat = lstatSync(path, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
};

async function fixture(t, build = (manager) => manager.appendMessage(user('message'))) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'deck-worktree-history-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionsRoot = join(root, 'sessions');
  const worktree = join(root, 'trees', 'example');
  const cwd = join(worktree, 'sub');
  const main = join(root, 'main');
  await Promise.all([mkdir(cwd, { recursive: true }), mkdir(main), mkdir(sessionsRoot)]);
  const manager = SessionManager.create(cwd, join(sessionsRoot, 'native'));
  build(manager, cwd);
  const path = manager.getSessionFile();
  const project = { project_id: randomUUID(), cwd: main, name: 'main' };
  [project.dev, project.ino] = identity(main).split(':');
  const stat = lstatSync(cwd, { bigint: true });
  const slot = {
    slot_id: randomUUID(), project_id: project.project_id, session_id: manager.getSessionId(), state: 'stopped',
    workspace: { kind: 'worktree', worktreeId: 'a'.repeat(64), root: worktree, cwd, dev: String(stat.dev),
      ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) },
    sessionPath: path, ...(existsSync(path) ? { fileIdentity: identity(path) } : {}),
  };
  const state = { owners: [{ publicKey: 'owner' }, { publicKey: 'second' }], aclRevision: 1, projects: [project], slots: [slot] };
  const ctx = {
    accepting: () => true, unavailableProjects: new Set(), store: { state },
    supervisor: { sessionsRoot, checkProject(id) {
      const current = state.projects.find((entry) => entry.project_id === id);
      if (!current || !isRegisteredProjectDirectory(current)) throw new DeckError('project_unavailable');
      return current;
    } },
  };
  const request = { type: 'read_session_history', control_version: CONTROL_VERSION, request_id: 'r', channel_id: 'c',
    slot_id: slot.slot_id, session_id: slot.session_id };
  const read = (overrides = {}, owner = 'owner') => readSessionHistory(ctx, owner, { ...request, ...overrides });
  return { root, worktree, cwd, main, slot, ctx, state, request, manager, path, read };
}

test('工作目录已删除仍只读投影原生当前分支、正式序号、附件和已确认发布', async (t) => {
  const { manager, path, slot, worktree, read } = await fixture(t, (session, cwd) => {
    const first = session.appendMessage(user('开始'));
    session.appendMessage(assistant('不可见的旁支'));
    session.branch(first);
    session.appendCompaction('压缩', first, 42);
    const binding = { version: 1, client_request_id: 'attach', sender_ref: 'owner' };
    session.appendCustomEntry(ATTACHMENT_METADATA_TYPE, { ...binding, text: '附件', attachments: [{
      attachment_id: '1', file_name: 'picture.png', mime_type: 'image/png', byte_length: 1, sha256: 'a'.repeat(64),
    }] });
    const id = session.appendCustomEntry(TIMELINE_MARKER, { version: 2, kind: 'user', group_id: 'g',
      origin: 'pwa', delivery: 'normal', sender_ref: 'owner' });
    session.appendMessage(user(join(cwd, 'private-attachment')));
    session.appendCustomEntry(ATTACHMENT_MESSAGE_TYPE, { ...binding, message_id: id });
    const sourcePath = join(cwd, 'result.txt');
    session.appendMessage({ ...assistant(''), stopReason: 'toolUse', content: [
      { type: 'toolCall', id: 'call', name: 'publish_file', arguments: { path: sourcePath } },
    ] });
    const publicationId = session.appendCustomEntry(PUBLISHED_FILE_TYPE, { source_path: sourcePath, file_name: 'result.txt',
      mime_type: 'text/plain', byte_length: 0, tool_call_id: 'call' });
    session.appendMessage({ role: 'toolResult', toolCallId: 'call', toolName: 'publish_file', isError: false,
      content: [], details: { publication_id: publicationId }, timestamp: 3 });
    session.appendCustomEntry('private', { secret: '扩展私有内容' });
    session.appendCustomEntry(TIMELINE_MARKER, { version: 2, kind: 'run_end', status: 'complete', group_id: 'g' });
  });
  const nativeEvents = new TimelineRuntime().recover(manager);
  const before = await readFile(path);
  const mtime = lstatSync(path, { bigint: true }).mtimeNs;
  await rm(worktree, { recursive: true });
  slot.workspace.removed = true;
  t.mock.method(SessionManager, 'open', () => assert.fail('只读历史不能走 SDK 文件打开流程'));
  const page = await read();
  assert.deepEqual(page, { session_id: slot.session_id, leaf_id: manager.getLeafId(), events: nativeEvents, fragments: [] });
  assert.deepEqual(page.events.map((event) => event.event_seq), nativeEvents.map((_, i) => i + 1));
  assert.equal(page.events.at(-1).kind, 'run_end');
  assert.ok(page.events.some((event) => event.payload?.custom_type === PUBLISHED_FILE_TYPE));
  assert.ok(page.events.some((event) => event.blocks?.[0]?.text?.includes('picture.png')));
  assert.doesNotMatch(JSON.stringify(page), /不可见的旁支|扩展私有内容|private-attachment|source_path|deck-worktree-history-/);
  assert.deepEqual(await readFile(path), before);
  assert.equal(lstatSync(path, { bigint: true }).mtimeNs, mtime);
  assert.equal(existsSync(worktree), false);
});

test('完整控制帧预算内从最旧向后分页；多字节超长事件分片与原生事件逐字节一致', async (t) => {
  const { manager, read, request } = await fixture(t, (session) => {
    session.appendMessage(user('前'));
    session.appendMessage(assistant('跨片𠮷'.repeat(15000)));
    for (let i = 0; i < 35; i++) session.appendMessage(user(`后 ${i}`));
  });
  const events = [];
  const parts = [];
  const cursors = new Set();
  let cursor;
  do {
    const requestId = 'r'.repeat(cursors.size % 2 === 0 ? 96 : 1);
    const page = await read({ cursor, request_id: requestId, channel_id: 'c'.repeat(96) });
    assert.ok(controlResponseFitsRelayFrame({ type: 'read_session_history_result', control_version: CONTROL_VERSION,
      in_reply_to: requestId, target_channel_id: 'c'.repeat(96), status: 'ok', result: page }));
    assert.equal(page.session_id, request.session_id);
    assert.equal(page.leaf_id, manager.getLeafId());
    events.push(...page.events);
    for (const part of page.fragments) {
      assert.equal(part.index, parts.length);
      parts.push(Buffer.from(part.data_base64, 'base64'));
      if (part.final) {
        const event = JSON.parse(Buffer.concat(parts).toString());
        assert.equal(event.event_id, part.event_id);
        events.push(event);
      }
    }
    cursor = page.next_cursor;
    assert.ok(!cursors.has(cursor));
    cursors.add(cursor);
    assert.ok(cursors.size < 20);
  } while (cursor);
  assert.ok(parts.length > 2);
  assert.deepEqual(events, new TimelineRuntime().recover(manager));
});

test('游标只对同一 Owner、槽位及文件快照有效；叶子不变的原地修改也必须拒绝', async (t) => {
  const { path, read, state, slot } = await fixture(t, (session) => session.appendMessage(user('x'.repeat(80000))));
  const { next_cursor: cursor } = await read();
  assert.ok(cursor);
  await assert.rejects(read({ cursor: `${cursor}x` }), { code: 'invalid_cursor' });
  await assert.rejects(read({ cursor }, 'second'), { code: 'invalid_cursor' });
  const secondSlot = { ...slot, slot_id: randomUUID() };
  state.slots.push(secondSlot);
  await assert.rejects(read({ slot_id: secondSlot.slot_id, cursor }), { code: 'invalid_cursor' });
  await writeFile(path, (await readFile(path, 'utf8')).replace('xxxx', 'yyyy'));
  await assert.rejects(read({ cursor }), { code: 'invalid_cursor' });
});

test('只允许授权项目的已停止工作树槽位，拒绝会话错配、活跃别名和越权', async (t) => {
  const { slot, state, ctx, read } = await fixture(t);
  await assert.rejects(read({}, 'other'), { code: 'unauthorized' });
  await assert.rejects(read({ session_id: randomUUID() }), { code: 'stale' });
  await assert.rejects(read({ slot_id: randomUUID() }), { code: 'not_found' });
  for (const status of ['ready', 'starting', 'running', 'stopping', 'unknown']) {
    slot.state = status;
    await assert.rejects(read(), { code: status === 'unknown' ? 'slot_unknown' : 'slot_active' });
  }
  slot.state = 'stopped';
  slot.workspace.kind = 'main';
  await assert.rejects(read(), { code: 'not_found' });
  slot.workspace.kind = 'worktree';
  state.slots.push({ ...slot, slot_id: randomUUID(), state: 'running' });
  await assert.rejects(read(), { code: 'slot_active' });
  state.slots.pop();
  ctx.unavailableProjects.add(slot.project_id);
  await assert.rejects(read(), { code: 'project_unavailable' });
  ctx.unavailableProjects.clear();
  state.projects.length = 0;
  await assert.rejects(read(), { code: 'project_unavailable' });
});

test('同一工作树的另一实例运行中，仍可回查已停止会话，不能串入其他会话', async (t) => {
  const { read, state, slot, cwd, ctx } = await fixture(t);
  const other = SessionManager.create(cwd, join(ctx.supervisor.sessionsRoot, 'other'));
  other.appendMessage(user('other'));
  state.slots.push({ ...slot, slot_id: randomUUID(), session_id: other.getSessionId(), state: 'running',
    sessionPath: other.getSessionFile(), fileIdentity: identity(other.getSessionFile()) });
  const page = await read();
  assert.equal(page.events.length, 1);
  assert.equal(page.events[0].blocks[0].text, 'message');
  await assert.rejects(read({ session_id: other.getSessionId() }), { code: 'stale' });
});

test('异步读取后重新核对 Owner、槽位及项目目录身份', async (t) => {
  const { read, state, slot, ctx } = await fixture(t);
  const revoked = read();
  const owner = state.owners.shift();
  await assert.rejects(revoked, { code: 'unauthorized' });
  state.owners.push(owner);
  const reauthorized = read();
  state.aclRevision++;
  await assert.rejects(reauthorized, { code: 'unauthorized' });
  const started = read();
  slot.state = 'starting';
  await assert.rejects(started, { code: 'slot_active' });
  slot.state = 'stopped';
  let checks = 0;
  const checkProject = ctx.supervisor.checkProject;
  ctx.supervisor.checkProject = (id) => {
    if (++checks === 2) state.projects[0].ino = '0';
    return checkProject(id);
  };
  await assert.rejects(read(), { code: 'project_unavailable' });
  assert.equal(checks, 2);
});

test('拒绝符号链接、受控目录外文件、同路径替换、无原件身份及目录别名', async (t) => {
  const { root, slot, path, read } = await fixture(t);
  const bytes = await readFile(path);
  const moved = join(root, 'original.jsonl');
  await rename(path, moved);
  await assert.rejects(read(), { code: 'stale' });
  slot.sessionPath = moved;
  await assert.rejects(read(), { code: 'stale' });
  slot.sessionPath = path;
  await symlink(moved, path);
  await assert.rejects(read(), { code: 'stale' });
  await rm(path);
  await writeFile(path, bytes);
  await assert.rejects(read(), { code: 'stale' });
  delete slot.fileIdentity;
  await assert.rejects(read(), { code: 'stale' });
  slot.fileIdentity = identity(path);
  const directory = dirname(path);
  await rename(directory, `${directory}-original`);
  await symlink(`${directory}-original`, directory);
  await assert.rejects(read(), { code: 'stale' });
});

test('会话头错配、重复会话头、父链环和残缺 JSONL 都不返回部分正文或修改原件', async (t) => {
  const { read, path } = await fixture(t);
  const [header, entry] = (await readFile(path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  for (const rows of [[{ ...header, id: randomUUID() }, entry], [{ ...header, cwd: '/' }, entry], [{ ...header, version: 99 }, entry],
    [header, entry, header], [header, { ...entry, parentId: entry.id }], [header, entry, entry]]) {
    const text = rows.map((row) => JSON.stringify(row)).join('\n');
    await writeFile(path, text);
    await assert.rejects(read(), { code: 'stale' });
    assert.equal(await readFile(path, 'utf8'), text);
  }
  await writeFile(path, `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n{`);
  await assert.rejects(read(), { code: 'stale' });
});

test('Pi 延迟落盘的空会话返回空历史，不创建目录或原生文件', async (t) => {
  const { read, path, slot } = await fixture(t, () => {});
  assert.equal(existsSync(path), false);
  assert.deepEqual(await read(), { session_id: slot.session_id, leaf_id: null, events: [], fragments: [] });
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(dirname(path)), false);
});
