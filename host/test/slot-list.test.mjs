import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_CONTROL_PAGE_ITEMS } from '@pi-deck/protocol/control';
import { executeControl } from '../dist/daemon/control.js';

const id = (index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const project_id = id(100);
const owner = Buffer.alloc(32, 1).toString('base64');
const request = { type: 'list_slots', request_id: 'request', channel_id: 'channel', control_version: 1 };
const listedIds = (page) => page.result.items.map((slot) => slot.slot_id);

function world(slots, creation) {
  const state = { slots, projects: [{ project_id }], owners: [{ publicKey: owner }] };
  return {
    state,
    ctx: {
      store: { state }, accepting: () => true, unavailableProjects: new Set(),
      supervisor: {
        slotCreationTimes: async (snapshot, canRead) => new Map(snapshot.filter(canRead).flatMap(({ slot_id }) =>
          creation.has(slot_id) ? [[slot_id, { milliseconds: creation.get(slot_id), isCurrent: () => true }]] : [])),
        slotSessionNames: async () => new Map(),
        pendingStop: () => undefined,
      },
    },
  };
}

function slot(index, state = 'stopped') {
  return { slot_id: id(index), project_id, session_id: id(200 + index), state };
}

test('list_slots 按创建时间跨页，槽位启停不重不漏，仍从原排序键续读', async () => {
  const inactive = Array.from({ length: MAX_CONTROL_PAGE_ITEMS + 2 }, (_, i) => slot(i + 1));
  const liveStates = ['running', 'starting', 'stopping', 'ready'];
  const live = liveStates.map((state, i) => slot(inactive.length + i + 1, state));
  const firstPage = inactive.slice(0, MAX_CONTROL_PAGE_ITEMS);
  const anchor = firstPage.at(-1);
  const creation = new Map(firstPage.map((item, i) => [item.slot_id, 10_000 - i]));
  const anchorTime = creation.get(anchor.slot_id);
  creation.set(live[1].slot_id, 40);
  creation.set(live[2].slot_id, anchorTime);
  creation.set(live[3].slot_id, anchorTime);
  const laterTimed = [live[2], live[3], live[1]].map(({ slot_id }) => slot_id);
  const laterUnknown = [...inactive.slice(MAX_CONTROL_PAGE_ITEMS), live[0]].map(({ slot_id }) => slot_id);
  const { ctx, state } = world([...inactive, ...live].reverse(), creation);
  const expectedFirst = firstPage.map(({ slot_id }) => slot_id);
  const expectedSecond = [...laterTimed, ...laterUnknown];
  const namesRead = [];
  ctx.supervisor.slotSessionNames = async (slots) => {
    namesRead.push(...slots.map(({ slot_id }) => slot_id));
    return new Map();
  };
  const first = await executeControl(ctx, owner, request);
  assert.deepEqual(listedIds(first), expectedFirst);
  assert.deepEqual(namesRead.splice(0), expectedFirst);
  assert.equal(first.result.items.at(-1).created_at, anchorTime);
  assert.equal(first.result.next_cursor, `${anchorTime}:${anchor.slot_id}`);
  const after = { ...request, cursor: first.result.next_cursor };
  const readCreation = ctx.supervisor.slotCreationTimes;
  const queryTimes = [];
  ctx.supervisor.slotCreationTimes = (slots, canRead) => {
    queryTimes.push(slots.map(({ slot_id }) => slot_id));
    return readCreation(slots, canRead);
  };
  const selected = [expectedSecond.at(-1), expectedFirst[0]];
  const targeted = await executeControl(ctx, owner, { ...request, slot_ids: [...selected, id(500)] });
  assert.deepEqual(listedIds(targeted), [...selected].reverse());
  assert.deepEqual(namesRead.splice(0), listedIds(targeted));
  assert.equal(queryTimes.length, 1);
  assert.deepEqual(new Set(queryTimes[0]), new Set(selected));
  assert.equal(targeted.result.next_cursor, undefined);

  anchor.state = 'running';
  live[2].state = 'stopped';
  const second = await executeControl(ctx, owner, after);
  assert.deepEqual(listedIds(second), expectedSecond);
  assert.deepEqual(namesRead.splice(0), expectedSecond);
  assert.equal(second.result.items[0].state, 'stopped');
  assert.equal(second.result.next_cursor, undefined);

  creation.set(anchor.slot_id, 1);
  const moved = await executeControl(ctx, owner, after);
  assert.deepEqual(listedIds(moved), [...laterTimed, anchor.slot_id, ...laterUnknown]);

  state.slots = state.slots.filter(({ slot_id }) => slot_id !== anchor.slot_id);
  assert.equal((await executeControl(ctx, owner, after)).error.code, 'invalid_cursor');
});

test('置顶先于普通会话分页，跨页按最近置顶倒序，取消后恢复原始时间，续页仍按旧锚点', async () => {
  const pinned = Array.from({ length: MAX_CONTROL_PAGE_ITEMS + 1 }, (_, i) => ({ ...slot(i + 1), pinnedAt: 100 - i }));
  const fresh = slot(60, 'running');
  const unknown = slot(70);
  const anchor = pinned.at(-2);
  const creation = new Map([[fresh.slot_id, 400], [anchor.slot_id, 200]]);
  const { ctx } = world([fresh, unknown, ...pinned.toReversed()], creation);
  const first = await executeControl(ctx, owner, request);
  assert.deepEqual(listedIds(first), pinned.slice(0, -1).map(s => s.slot_id));
  assert.equal(first.result.items[0].pinned_at, 100);
  assert.equal(first.result.next_cursor, `p:${anchor.pinnedAt}:${anchor.slot_id}`);
  delete anchor.pinnedAt;
  const next = await executeControl(ctx, owner, { ...request, cursor: first.result.next_cursor });
  assert.deepEqual(listedIds(next), [pinned.at(-1), fresh, anchor, unknown].map(s => s.slot_id));
  assert.equal(next.result.items[2].created_at, 200);
  assert.equal('pinned_at' in next.result.items[2], false);
  for (const prefix of ['p:-', 'p:', 'p:03', 'p:1:2', 'p:-1', 'p:9007199254740992']) {
    const bad = await executeControl(ctx, owner, { ...request, cursor: `${prefix}:${anchor.slot_id}` });
    assert.equal(bad.error.code, 'invalid_cursor', prefix);
  }
});

test('list_slots 创建时间 0 排在未知之前，且用不同游标编码', async () => {
  const unknown = slot(1);
  const known = Array.from({ length: MAX_CONTROL_PAGE_ITEMS }, (_, i) => slot(i + 2));
  const epoch = known.at(-1);
  const creation = new Map(known.map((item, i) => [item.slot_id, MAX_CONTROL_PAGE_ITEMS - 1 - i]));
  const { ctx } = world([unknown, ...known, slot(MAX_CONTROL_PAGE_ITEMS + 2)], creation);
  const first = await executeControl(ctx, owner, request);
  assert.deepEqual(listedIds(first), known.map((item) => item.slot_id));
  assert.equal(first.result.items.at(-1).created_at, 0);
  assert.equal(first.result.next_cursor, `0:${epoch.slot_id}`);
  const second = await executeControl(ctx, owner, { ...request, cursor: first.result.next_cursor });
  assert.deepEqual(listedIds(second), [unknown.slot_id, id(MAX_CONTROL_PAGE_ITEMS + 2)]);
  assert.ok(second.result.items.every((item) => !('created_at' in item)));
  const afterUnknown = await executeControl(ctx, owner, { ...request, cursor: `-:${unknown.slot_id}` });
  assert.deepEqual(listedIds(afterUnknown), [id(MAX_CONTROL_PAGE_ITEMS + 2)]);
});

test('list_slots 拒绝非法及旧格式游标，保持项目与 Owner 授权核对', async () => {
  const entry = slot(1);
  const { ctx, state } = world([entry], new Map([[entry.slot_id, 500]]));
  for (const cursor of [entry.slot_id, `:${entry.slot_id}`, `-1:${entry.slot_id}`, `1e3:${entry.slot_id}`,
    `0500:${entry.slot_id}`, `9007199254740992:${entry.slot_id}`, '500:wrong-uuid', `500:${entry.slot_id}:extra`, `500:${id(2)}`,
    `0:500:${entry.slot_id}`, `1:500:${entry.slot_id}`, `1:-:${entry.slot_id}`]) {
    assert.equal((await executeControl(ctx, owner, { ...request, cursor })).error.code, 'invalid_cursor', cursor);
  }
  assert.equal((await executeControl(ctx, owner, request)).result.items[0].created_at, 500);
  ctx.unavailableProjects.add(project_id);
  assert.equal((await executeControl(ctx, owner, request)).result.items[0].created_at, undefined);
  ctx.unavailableProjects.clear();
  ctx.supervisor.slotSessionNames = async () => { state.owners.length = 0; return new Map(); };
  assert.equal((await executeControl(ctx, owner, request)).error.code, 'unauthorized');
});
