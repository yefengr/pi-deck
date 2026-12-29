import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { CONTROL_VERSION, decodeControlEvent, decodeControlResponse } from '@pi-air/protocol/control';
import { executeControl } from '../dist/daemon/control.js';
import { Store } from '../dist/daemon/store.js';
import { Client, control, eventually, fixture, pair } from './fixture.mjs';

test('置顶持久化且跨 Owner 共享，不唤醒 Worker，不会写到换过的会话', async t => {
  const f = await fixture(t, { relay: false });
  const { project_id } = await f.cli('project', 'add', f.project);
  const first = Buffer.alloc(32, 1).toString('base64');
  const second = Buffer.alloc(32, 2).toString('base64');
  const makeSlot = () => ({ project_id, slot_id: randomUUID(), session_id: randomUUID(), state: 'stopped' });
  const a = makeSlot(), b = makeSlot(), unknown = { ...makeSlot(), state: 'unknown' };
  const ctx = { store: Store.open(f.root), accepting: () => true, unavailableProjects: new Set() };
  t.after(() => ctx.store.close());
  ctx.store.update(draft => {
    draft.owners.push(...[first, second].map(publicKey => ({ publicKey, permissions: {} })));
    draft.aclRevision++;
    draft.slots.push(a, b, unknown);
  });
  const set = (owner, { slot_id, session_id }, pinned) => executeControl(ctx, owner, {
    type: 'set_session_pin', control_version: CONTROL_VERSION, channel_id: 'page', request_id: randomUUID(), slot_id, session_id, pinned,
  });
  const before = Date.now();
  const pinned = await set(first, a, true);
  assert.equal(pinned.status, 'ok');
  assert.ok(pinned.result.pinned_at >= before);
  assert.equal((await set(second, a, true)).result.pinned_at, pinned.result.pinned_at);
  assert.ok((await set(second, b, true)).result.pinned_at > pinned.result.pinned_at);
  ctx.store.close();
  ctx.store = Store.open(f.root);
  const saved = () => ctx.store.state.slots.find(s => s.slot_id === a.slot_id);
  assert.equal(saved().pinnedAt, pinned.result.pinned_at);
  assert.equal(saved().state, 'stopped');
  assert.equal((await set(first, { ...a, session_id: randomUUID() }, false)).error.code, 'stale');
  assert.equal((await set(first, makeSlot(), true)).error.code, 'not_found');
  assert.equal((await set(first, unknown, true)).error.code, 'slot_unknown');
  ctx.store.update(draft => { draft.owners.shift(); draft.aclRevision++; });
  assert.equal((await set(first, a, false)).error.code, 'unauthorized');
  assert.equal(saved().pinnedAt, pinned.result.pinned_at);
  assert.deepEqual((await set(second, a, false)).result, { slot_id: a.slot_id, session_id: a.session_id });
  assert.equal('pinnedAt' in saved(), false);
  assert.equal((await set(second, a, false)).status, 'ok');
  assert.equal(ctx.store.state.operations.length, 0);
});

test('清单失效按 Owner 广播一次，覆盖同一人的多页，重复操作和撤权不通知', async t => {
  const f = await fixture(t);
  const { project_id } = await f.cli('project', 'add', f.project);
  const target = { slot_id: randomUUID(), session_id: randomUUID() };
  const store = Store.open(f.root);
  try { store.update(draft => draft.slots.push({ ...target, project_id, state: 'stopped' })); }
  finally { store.close(); }
  await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const connect = async who => {
    const client = await Client.connect(f.server.port, 'owner', who);
    t.after(() => client.close());
    return client;
  };
  const writer = await connect();
  const { generation } = await pair(f, writer);
  const peer = await connect();
  await pair(f, peer);
  const list = (client, channel) => control(client, f, generation, 'list_slots', {}, { channel });
  for (let i = 0; i < 10; i++) await list(writer, `page-${i}`);
  await list(peer, 'page-0');
  const sibling = await connect(writer.who);
  const notices = client => client.frames.flatMap(frame => {
    if (frame.type !== 'route' || frame.purpose !== 'control') return [];
    try { return [decodeControlEvent(frame.ct)]; } catch { return []; }
  });
  const set = async pinned => {
    const id = await control(writer, f, generation, 'set_session_pin', { ...target, pinned }, { channel: 'page-0', dropResult: true });
    const reply = await writer.next(frame => {
      if (frame.type !== 'route' || frame.purpose !== 'control') return false;
      try { return decodeControlResponse(frame.ct).in_reply_to === id; } catch { return false; }
    });
    assert.equal(decodeControlResponse(reply.ct).status, 'ok');
  };
  await set(true);
  await eventually(() => notices(sibling).length && notices(peer).length);
  const event = { type: 'session_pins_changed', control_version: CONTROL_VERSION };
  assert.deepEqual(notices(peer), [event]);
  assert.deepEqual(notices(sibling), [{ ...event, except_channel_id: 'page-0' }]);
  await set(true);
  assert.equal(notices(writer).length, 1);
  await f.cli('revoke', createHash('sha256').update(peer.who.id).digest('hex').slice(0, 12));
  await set(false);
  await eventually(() => notices(sibling).length === 2);
  assert.equal(notices(writer).length, 2);
  assert.deepEqual(notices(peer), [event]);
  assert.equal((await f.cli('status')).active_workers, 0);
});
