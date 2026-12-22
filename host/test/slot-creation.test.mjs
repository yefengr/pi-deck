import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PersistentIdentities } from '../dist/daemon/filesystem-identity.js';
import { prepareSlotCreationRead, readSlotCreationTime } from '../dist/daemon/slot-creation.js';
import { readRegisteredProjectDirectory } from '../dist/daemon/supervisor-paths.js';

const volumeUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const anotherVolume = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function world(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-deck-slot-creation-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionPath = join(root, 'native.jsonl');
  const session_id = 'session';
  const header = JSON.stringify({ type: 'session', id: session_id, timestamp: new Date(0).toISOString() });
  writeFileSync(sessionPath, header);
  const raw = statSync(sessionPath, { bigint: true });
  const slot = { sessionPath, session_id, state: 'stopped', fileIdentity: `${raw.dev}:${raw.ino}` };
  const persistentFileIdentity = { volumeUuid, ino: String(raw.ino), birthtimeNs: String(raw.birthtimeNs) };
  return { root, slot, header, persistentFileIdentity, oldIdentity: `${raw.dev + 1n}:${raw.ino}` };
}

test('无持久身份的项目和会话仅接受原始设备号与 inode，不查询卷', async (t) => {
  const { root, slot, oldIdentity } = world(t);
  const { dev, ino } = statSync(root, { bigint: true });
  const project = { cwd: root, dev: String(dev), ino: String(ino) };
  let lookups = 0;
  const identities = new PersistentIdentities(() => { lookups++; return volumeUuid; });
  assert.equal(readRegisteredProjectDirectory(project, identities).isCurrent(), true);
  assert.equal(readRegisteredProjectDirectory({ ...project, dev: String(dev + 1n) }, identities), undefined);
  const plan = prepareSlotCreationRead(slot, root, undefined, identities);
  assert.equal((await readSlotCreationTime(plan, () => true)).milliseconds, 0);
  assert.equal(prepareSlotCreationRead({ ...slot, fileIdentity: oldIdentity }, root, undefined, identities), undefined);
  assert.equal(prepareSlotCreationRead({ ...slot, fileIdentity: undefined }, root, undefined, identities), undefined);
  assert.equal(lookups, 0);
});

test('持久会话原件要求真实卷 UUID，确认后仍拒绝原路径发生替换或失去授权', async (t) => {
  const { root, slot, header, oldIdentity, persistentFileIdentity } = world(t);
  const drifted = { ...slot, fileIdentity: oldIdentity, persistentFileIdentity };
  const planFor = (uuid) => prepareSlotCreationRead(drifted, root, undefined, new PersistentIdentities(() => uuid));
  assert.equal(planFor(anotherVolume), undefined);
  assert.equal(planFor(undefined), undefined);
  // 即使 dev:ino 原值没漂移，已登记持久身份也必须查验真实卷。
  assert.equal(prepareSlotCreationRead({ ...slot, persistentFileIdentity }, root, undefined,
    new PersistentIdentities(() => anotherVolume)), undefined);
  const plan = planFor(volumeUuid);
  assert.equal(await readSlotCreationTime(plan, () => false), undefined);
  const created = await readSlotCreationTime(plan, () => true);
  assert.equal(created.milliseconds, 0);
  assert.equal(created.isCurrent(), true);
  renameSync(slot.sessionPath, `${slot.sessionPath}.original`);
  writeFileSync(slot.sessionPath, header);
  assert.equal(created.isCurrent(), false);
  assert.equal(await readSlotCreationTime(plan, () => true), undefined);
  assert.equal(planFor(volumeUuid), undefined);
});
