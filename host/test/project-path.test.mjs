import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { Client, control, eventually, fixture, pair, session, sessionFrame } from './fixture.mjs';

test('项目登记遵守卷的大小写规则，真实 Worker 可恢复，原目录被替换后拒绝启动和恢复', { timeout: 35_000 }, async (t) => {
  const f = await fixture(t);
  const name = 'DeckProject';
  const project = join(f.scratch, name);
  const alias = join(f.scratch, name.toLowerCase());
  mkdirSync(project);
  const canonical = realpathSync.native(project);
  const { dev, ino, birthtimeNs } = statSync(canonical, { bigint: true });
  const acceptsAlias = existsSync(alias);
  if (!acceptsAlias) {
    await f.rejected('project_unavailable', 'project', 'add', alias);
    t.diagnostic('当前卷区分大小写，已检查不存在的小写拼法会被拒绝');
  } else {
    assert.equal(realpathSync.native(alias), canonical);
  }
  const registeredPath = acceptsAlias ? alias : project;
  const { project_id } = await f.cli('project', 'add', registeredPath);
  assert.deepEqual(await f.cli('project', 'add', project), { project_id, name });
  const [record] = f.state().projects;
  assert.equal(f.state().projects.length, 1);
  const { persistentIdentity, ...legacy } = record;
  assert.deepEqual(legacy, { project_id, name, cwd: canonical, dev: String(dev), ino: String(ino) });
  if (persistentIdentity !== undefined) {
    assert.deepEqual(persistentIdentity, {
      volumeUuid: persistentIdentity.volumeUuid, ino: String(ino), birthtimeNs: String(birthtimeNs),
    });
    assert.match(persistentIdentity.volumeUuid, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  }

  await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const owner = await Client.connect(f.server.port, 'owner');
  t.after(() => owner.close());
  const { generation } = await pair(f, owner);
  const command = (type, fields) => control(owner, f, generation, type, fields);
  const start = { project_id };
  const opened = await command('start_slot', start);
  assert.ok(opened.slot, opened.error);
  const { slot } = opened;
  const resume = { slot_id: slot.slot_id, session_id: slot.session_id };
  const storedSlot = () => f.state().slots.find((record) => record.slot_id === slot.slot_id);
  const stop = ({ slot_id, runtime_instance_id }) => command('stop_slot', { slot_id, runtime_instance_id });

  assert.equal((await session(owner, f, slot, sessionFrame(slot, 'session_hello'))).session_id, slot.session_id);
  await session(owner, f, slot, sessionFrame(slot, 'user_message', {
    text: 'project path regression', client_request_id: randomUUID(),
  }));
  const nativePath = storedSlot().sessionPath;
  const nativeContents = await eventually(() => {
    if (!existsSync(nativePath)) return false;
    const contents = readFileSync(nativePath, 'utf8');
    return contents.includes('local fixture') && contents;
  });
  const header = JSON.parse(nativeContents.split('\n')[0]);
  assert.equal(header.id, slot.session_id);
  assert.equal(header.cwd, canonical);
  assert.equal((await stop(slot)).state, 'stopped');

  const reopened = await command('resume_slot', resume);
  assert.ok(reopened.slot, reopened.error);
  assert.equal(reopened.slot.slot_id, slot.slot_id);
  assert.equal(reopened.slot.session_id, slot.session_id);
  assert.notEqual(reopened.slot.runtime_instance_id, slot.runtime_instance_id);
  assert.equal(storedSlot().sessionPath, nativePath);
  assert.equal((await session(owner, f, reopened.slot, sessionFrame(reopened.slot, 'session_hello'))).session_id, slot.session_id);
  assert.equal((await stop(reopened.slot)).state, 'stopped');

  // 保留旧目录，避免文件系统正好把旧 inode 复用给新目录。
  renameSync(project, join(f.scratch, 'old-project'));
  mkdirSync(project);
  const replacement = statSync(project, { bigint: true });
  assert.equal(realpathSync.native(registeredPath), canonical);
  assert.equal(replacement.dev, dev);
  assert.notEqual(replacement.ino, ino);
  await f.rejected('project_unavailable', 'project', 'add', registeredPath);
  assert.deepEqual(await command('start_slot', start), { error: 'project_unavailable' });
  assert.deepEqual(await command('resume_slot', resume), { error: 'project_unavailable' });
  assert.equal((await f.cli('status')).active_workers, 0);
});

test('旧测试登记不迁移，需先移除再重加', async (t) => {
  const f = await fixture(t);
  const alias = join(f.scratch, 'PROJECT');
  if (!existsSync(alias)) { t.skip('需要大小写不敏感的卷'); return; }
  const original = await f.cli('project', 'add', f.project);
  const state = f.state();
  state.projects[0].cwd = alias;
  writeFileSync(join(f.root, 'state.json'), JSON.stringify(state), { mode: 0o600 });
  await f.rejected('project_unavailable', 'project', 'add', f.project);
  assert.equal(f.state().projects[0].cwd, alias);
  await f.cli('project', 'remove', original.project_id);
  const registered = await f.cli('project', 'add', alias);
  assert.notEqual(registered.project_id, original.project_id);
  assert.equal(f.state().projects[0].cwd, realpathSync.native(f.project));
});
