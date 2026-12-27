import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, realpath, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import { CONTROL_VERSION, HISTORY_SNAPSHOT_TTL_MS, controlResponseFitsRelayFrame } from '@pi-air/protocol/control';
import { ATTACHMENT_MESSAGE_TYPE, ATTACHMENT_METADATA_TYPE, PUBLISHED_FILE_TYPE } from '@pi-air/protocol/session';
import { readSessionHistory, verifySessionHistory } from '../dist/daemon/worktree-history.js';
import { TIMELINE_MARKER, TimelineRuntime } from '../dist/worker/timeline/runtime.js';

const user = (content) => ({ role: 'user', content, timestamp: 1 });
const assistant = (text) => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: 2 });
const identity = (path) => {
  const stat = lstatSync(path, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
};

async function fixture(t, build = (manager) => manager.appendMessage(user('message')), options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'air-worktree-history-')));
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
  if (options.main) {
    project.cwd = cwd;
    [project.dev, project.ino] = identity(cwd).split(':');
    delete slot.workspace;
  }
  const state = { owners: [{ publicKey: 'owner' }, { publicKey: 'second' }], aclRevision: 1, projects: [project], slots: [slot] };
  const ctx = {
    accepting: () => true, unavailableProjects: new Set(), store: { state },
    supervisor: { sessionsRoot },
  };
  const request = { type: 'read_session_history', control_version: CONTROL_VERSION, request_id: 'r', channel_id: 'c',
    slot_id: slot.slot_id, session_id: slot.session_id };
  const connection = new AbortController();
  const read = (overrides = {}, owner = 'owner', signal = connection.signal) => readSessionHistory(ctx, owner, { ...request, ...overrides }, signal);
  const verify = (checkpoint, overrides = {}, owner = 'owner', signal = connection.signal) => verifySessionHistory(ctx, owner,
    { ...request, type: 'verify_session_history', checkpoint, ...overrides }, signal);
  return { root, worktree, cwd, main, slot, ctx, state, request, manager, path, read, verify, connection };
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
  const nativeEvents = new TimelineRuntime(parseSessionEntries).recover(manager);
  const before = await readFile(path);
  const mtime = lstatSync(path, { bigint: true }).mtimeNs;
  await rm(worktree, { recursive: true });
  slot.workspace.removed = true;
  t.mock.method(SessionManager, 'open', () => assert.fail('只读历史不能走 SDK 文件打开流程'));
  const page = await read();
  assert.partialDeepStrictEqual(page, { slot_id: slot.slot_id, session_id: slot.session_id, leaf_id: manager.getLeafId(),
    head_seq: nativeEvents.length, start_seq: 1, end_seq: nativeEvents.length, events: nativeEvents, fragments: [] });
  assert.equal(page.checkpoint_match, undefined);
  assert.match(page.snapshot_id, /^[A-Za-z0-9_-]{24}$/);
  assert.deepEqual(page.events.map((event) => event.event_seq), nativeEvents.map((_, i) => i + 1));
  assert.equal(page.events.at(-1).kind, 'run_end');
  assert.ok(page.events.some((event) => event.payload?.custom_type === PUBLISHED_FILE_TYPE));
  assert.ok(page.events.some((event) => event.blocks?.[0]?.text?.includes('picture.png')));
  assert.doesNotMatch(JSON.stringify(page), /不可见的旁支|扩展私有内容|private-attachment|source_path|air-worktree-history-/);
  assert.deepEqual(await readFile(path), before);
  assert.equal(lstatSync(path, { bigint: true }).mtimeNs, mtime);
  assert.equal(existsSync(worktree), false);
});

test('完整控制帧预算内由锚点向后分页；多字节超长事件分片与原生事件逐字节一致', async (t) => {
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
    const page = await read({ ...(cursor ? { cursor } : { anchor_seq: 1 }), request_id: requestId, channel_id: 'c'.repeat(96) });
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
    cursor = page.fragment_cursor ?? page.later_cursor;
    assert.ok(!cursors.has(cursor));
    cursors.add(cursor);
    assert.ok(cursors.size < 20);
  } while (cursor);
  assert.ok(parts.length > 2);
  assert.deepEqual(events, new TimelineRuntime(parseSessionEntries).recover(manager));
});

test('游标只对同一 Owner、槽位及文件快照有效；叶子不变的原地修改也必须拒绝', async (t) => {
  const { path, read, state, slot } = await fixture(t, (session) => session.appendMessage(user('x'.repeat(80000))));
  const { fragment_cursor: cursor } = await read();
  assert.ok(cursor);
  await assert.rejects(read({ cursor: `${cursor}x` }), { code: 'invalid_cursor' });
  await assert.rejects(read({ cursor }, 'second'), { code: 'invalid_cursor' });
  const secondSlot = { ...slot, slot_id: randomUUID() };
  state.slots.push(secondSlot);
  await assert.rejects(read({ slot_id: secondSlot.slot_id, cursor }), { code: 'invalid_cursor' });
  await writeFile(path, (await readFile(path, 'utf8')).replace('xxxx', 'yyyy'));
  await assert.rejects(read({ cursor }), { code: 'invalid_cursor' });
});

test('只允许授权项目的已停止受管槽位，拒绝会话错配、活跃别名和越权', async (t) => {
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
  assert.equal((await read()).events.length, 1);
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
  const { read, state, slot, main } = await fixture(t);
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
  const changed = read();
  renameSync(main, `${main}-old`);
  mkdirSync(main);
  await assert.rejects(changed, { code: 'project_unavailable' });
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
  assert.partialDeepStrictEqual(await read(), { slot_id: slot.slot_id, session_id: slot.session_id, leaf_id: null,
    head_seq: 0, start_seq: 0, end_seq: 0, events: [], fragments: [] });
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(dirname(path)), false);
});

test('主工作区无 workspace 也可只读；异常停机必须持有同等原件证据', async (t) => {
  const { read, slot, path, manager, verify } = await fixture(t, undefined, { main: true });
  const before = await readFile(path);
  for (const state of ['stopped', 'failed', 'crashed']) {
    slot.state = state;
    const page = await read();
    assert.equal(page.events[0].blocks[0].text, 'message');
    assert.equal(page.leaf_id, manager.getLeafId());
    const checkpoint = { event_seq: 1, event_id: page.events[0].event_id };
    assert.equal((await verify(checkpoint)).head_seq, 1);
  }
  delete slot.fileIdentity;
  await assert.rejects(read(), { code: 'stale' });
  await rm(path);
  await assert.rejects(read(), { code: 'stale' });
  assert.match(before.toString(), /message/);
});

test('默认最新段、末条锚点和双向相邻区间连续，检查点核对不取决于叶子', async (t) => {
  const { read, manager } = await fixture(t, (session) => {
    for (let index = 1; index <= 100; index++) session.appendMessage(user(`message ${index}`));
  });
  const native = new TimelineRuntime(parseSessionEntries).recover(manager);
  const checkpoint = { event_seq: 10, event_id: native[9].event_id };
  const latest = await read({ checkpoint });
  assert.equal(latest.checkpoint_match, true);
  assert.deepEqual([latest.start_seq, latest.end_seq, latest.head_seq], [69, 100, 100]);
  assert.equal(latest.later_cursor, undefined);
  const earlier = await read({ cursor: latest.earlier_cursor });
  assert.equal(earlier.checkpoint_match, undefined);
  assert.deepEqual([earlier.start_seq, earlier.end_seq], [37, 68]);
  const later = await read({ cursor: earlier.later_cursor });
  assert.deepEqual(later.events, latest.events);
  assert.equal(later.snapshot_id, latest.snapshot_id);
  const anchor = await read({ anchor_seq: 40, checkpoint: { ...checkpoint, event_id: 'other' } });
  assert.deepEqual([anchor.start_seq, anchor.end_seq], [9, 40]);
  assert.equal(anchor.checkpoint_match, false);
  const beyond = await read({ anchor_seq: 1000, checkpoint: { event_seq: 101, event_id: 'missing' } });
  assert.equal(beyond.checkpoint_match, false);
  assert.deepEqual(beyond.events, latest.events);
  assert.equal((await read({ anchor_seq: 1 })).earlier_cursor, undefined);
});

for (const pin of [true, false]) test(`${pin ? '置顶' : '取消置顶'}不使原历史快照、游标或核验失效`, async (t) => {
  const { read, verify, state, slot } = await fixture(t, (session) => {
    for (let i = 0; i < 40; i++) session.appendMessage(user(`message ${i}`));
  });
  const pinned = { ...slot, pinnedAt: Date.now() };
  state.slots[0] = pin ? slot : pinned;
  const latest = await read();
  const cursor = latest.earlier_cursor;
  assert.ok(cursor);
  const checkpoint = { event_seq: latest.start_seq, event_id: latest.events[0].event_id };
  state.slots[0] = pin ? pinned : slot;
  const earlier = await read({ cursor });
  assert.equal(earlier.snapshot_id, latest.snapshot_id);
  assert.equal(earlier.end_seq + 1, latest.start_seq);
  assert.equal((await verify(checkpoint, { snapshot_id: latest.snapshot_id })).snapshot_id, latest.snapshot_id);
  state.slots[0] = { ...state.slots[0], sourceSessionId: randomUUID() };
  await assert.rejects(read({ cursor }), { code: 'invalid_cursor' });
});

test('只核验返回非空匹配历史的短期凭据；不得换快照或返回正文', async (t) => {
  const { verify, read, path, state, slot } = await fixture(t);
  const page = await read();
  const checkpoint = { event_seq: 1, event_id: page.events[0].event_id };
  const result = await verify(checkpoint, { snapshot_id: page.snapshot_id });
  assert.deepEqual(Object.keys(result).sort(), ['head_seq', 'session_id', 'slot_id', 'snapshot_id', 'valid_for_ms']);
  assert.equal(result.snapshot_id, page.snapshot_id);
  assert.ok(result.valid_for_ms > 0 && result.valid_for_ms <= HISTORY_SNAPSHOT_TTL_MS);
  await assert.rejects(verify({ ...checkpoint, event_id: 'wrong' }), { code: 'stale' });
  await assert.rejects(verify({ event_seq: 2, event_id: checkpoint.event_id }), { code: 'stale' });
  await assert.rejects(verify(checkpoint, { snapshot_id: 'unknown' }), { code: 'stale' });
  await assert.rejects(verify(checkpoint, { snapshot_id: page.snapshot_id }, 'second'), { code: 'stale' });
  await assert.rejects(verify(checkpoint, { snapshot_id: page.snapshot_id, channel_id: 'different' }), { code: 'stale' });
  state.aclRevision++;
  await assert.rejects(verify(checkpoint, { snapshot_id: page.snapshot_id }), { code: 'unauthorized' });
  slot.state = 'ready';
  await assert.rejects(verify(checkpoint), { code: 'slot_active' });
  slot.state = 'stopped';
  await rm(path);
  await assert.rejects(verify(checkpoint), { code: 'stale' });
});

test('可信空会话和无投影正文的原生文件都不能证明非空缓存可回读', async (t) => {
  for (const build of [() => {}, (session) => session.appendCustomEntry('private', { secret: true })]) {
    const { read, verify } = await fixture(t, build, { main: true });
    const page = await read();
    assert.equal(page.head_seq, 0);
    await assert.rejects(verify({ event_seq: 1, event_id: 'cached' }, { snapshot_id: page.snapshot_id }), { code: 'stale' });
  }
});

test('快照不跨通道和控制连接，硬过期后拒旧游标、原 snapshot_id 并允许重新定位', async (t) => {
  const { read, verify, connection } = await fixture(t, (session) => {
    for (let i = 0; i < 40; i++) session.appendMessage(user(`message ${i}`));
  });
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  const page = await read();
  const checkpoint = { event_seq: page.start_seq, event_id: page.events[0].event_id };
  await assert.rejects(read({ cursor: page.earlier_cursor, channel_id: 'other' }), { code: 'invalid_cursor' });
  const newConnection = new AbortController();
  await assert.rejects(read({ cursor: page.earlier_cursor }, 'owner', newConnection.signal), { code: 'invalid_cursor' });
  clock.mock.mockImplementation(() => now + HISTORY_SNAPSHOT_TTL_MS);
  await assert.rejects(read({ cursor: page.earlier_cursor }), { code: 'invalid_cursor' });
  await assert.rejects(verify(checkpoint, { snapshot_id: page.snapshot_id }), { code: 'stale' });
  const fresh = await read();
  assert.notEqual(fresh.snapshot_id, page.snapshot_id);
  connection.abort();
  await assert.rejects(read({ cursor: fresh.earlier_cursor }), { code: 'invalid_cursor' });
  const reconnected = await read({}, 'owner', newConnection.signal);
  assert.notEqual(reconnected.snapshot_id, fresh.snapshot_id);
});

test('单条 300 KiB 分片连续读取十次仅投影一次，命中不再读取源文件', async (t) => {
  const { read, path, verify } = await fixture(t, (session) => session.appendMessage(user('x'.repeat(300 * 1024))));
  const handle = await open(path, 'r');
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  let reads = 0, bytes = 0, projections = 0;
  const originalRead = prototype.read;
  t.mock.method(prototype, 'read', async function (...args) {
    const result = await originalRead.apply(this, args);
    reads++;
    bytes += result.bytesRead;
    return result;
  });
  const recover = TimelineRuntime.prototype.recover;
  t.mock.method(TimelineRuntime.prototype, 'recover', function (...args) { projections++; return recover.apply(this, args); });
  const began = performance.now();
  const beforeMemory = process.memoryUsage().heapUsed;
  let page = await read();
  const initialReads = reads, initialBytes = bytes;
  const firstMs = performance.now() - began;
  assert.equal(page.fragments[0].index, 0);
  const checkpoint = { event_seq: 1, event_id: page.fragments[0].event_id };
  const parts = [Buffer.from(page.fragments[0].data_base64, 'base64')];
  let pages = 1;
  while (page.fragment_cursor) {
    page = await read({ cursor: page.fragment_cursor });
    pages++;
    parts.push(Buffer.from(page.fragments[0].data_base64, 'base64'));
  }
  assert.equal(pages, 10);
  assert.equal(JSON.parse(Buffer.concat(parts).toString()).blocks[0].text.length, 300 * 1024);
  assert.equal((await verify(checkpoint, { snapshot_id: page.snapshot_id })).head_seq, 1);
  assert.equal(projections, 1);
  assert.equal(reads, initialReads);
  assert.equal(bytes, initialBytes);
  t.diagnostic(JSON.stringify({ pages, projections, source_bytes: initialBytes, source_reads: initialReads,
    first_ms: Math.round(firstMs), total_ms: Math.round(performance.now() - began), heap_delta_bytes: process.memoryUsage().heapUsed - beforeMemory }));
});

test('构建及命中均拒绝撤权、恢复运行、租约和断线；不交付迟到正文或核验凭据', async (t) => {
  const { read, verify, slot, connection } = await fixture(t);
  const page = await read();
  const checkpoint = { event_seq: 1, event_id: page.events[0].event_id };
  const pending = verify(checkpoint, { snapshot_id: page.snapshot_id });
  slot.workspaceLease = { action: 'remove', operationId: randomUUID(), workspace: slot.workspace };
  await assert.rejects(pending, { code: 'slot_unknown' });
  delete slot.workspaceLease;
  const pendingRead = read();
  connection.abort();
  await assert.rejects(pendingRead, { code: 'stale' });
});

test('首次构建限制源文件大小，超预算在投影前拒绝', async (t) => {
  const { read, path } = await fixture(t);
  await truncate(path, 64 * 1024 * 1024 + 1);
  t.mock.method(TimelineRuntime.prototype, 'recover', () => assert.fail('超预算文件不得投影'));
  await assert.rejects(read(), { code: 'capacity' });
});

test('独立核验会构建整段快照，解析失败、投影期间撤权或原件变动均拒绝', async (t) => {
  for (const change of ['corrupt', 'revoked', 'modified']) {
    const { verify, manager, path, state } = await fixture(t);
    const event = new TimelineRuntime(parseSessionEntries).recover(manager)[0];
    const checkpoint = { event_seq: 1, event_id: event.event_id };
    if (change === 'corrupt') {
      await writeFile(path, `${await readFile(path, 'utf8')}\n{`);
      await assert.rejects(verify(checkpoint), { code: 'stale' });
      continue;
    }
    const recover = TimelineRuntime.prototype.recover;
    const mock = t.mock.method(TimelineRuntime.prototype, 'recover', function (...args) {
      const events = recover.apply(this, args);
      if (change === 'revoked') state.owners.length = 0;
      else writeFileSync(path, 'changed');
      return events;
    });
    await assert.rejects(verify(checkpoint), { code: change === 'revoked' ? 'unauthorized' : 'stale' });
    mock.mock.restore();
  }
});

test('分片帧装得下但拼回的事件不可解码，不能作为可回读证明', async (t) => {
  const { verify, manager, read } = await fixture(t, (session) => {
    session.appendMessage(user('first'));
    session.appendMessage(user('checkpoint'));
  });
  const events = new TimelineRuntime(parseSessionEntries).recover(manager);
  const checkpoint = { event_seq: 2, event_id: events[1].event_id };
  // 模拟原生投影保留了不符合线上事件约束的字段。只有完整拼回时业务端才能发现。
  t.mock.method(TimelineRuntime.prototype, 'recover', () => [
    { ...events[0], blocks: [{ type: 'text', text: 'x'.repeat(1024 * 1024 + 1) }] }, events[1],
  ]);
  await assert.rejects(verify(checkpoint), { code: 'stale' });
  await assert.rejects(read(), { code: 'stale' });
});

test('核验不能以末条检查点匹配掩盖前段超出重组预算', async (t) => {
  const { verify, manager } = await fixture(t, (session) => {
    session.appendMessage({ ...assistant(''), content: Array.from({ length: 33 }, () => ({ type: 'text', text: 'x'.repeat(1024 * 1024) })) });
    session.appendMessage(user('small checkpoint'));
  });
  const event = new TimelineRuntime(parseSessionEntries).recover(manager).at(-1);
  await assert.rejects(verify({ event_seq: event.event_seq, event_id: event.event_id }), { code: 'capacity' });
});
