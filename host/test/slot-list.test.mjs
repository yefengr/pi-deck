import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_CONTROL_PAGE_ITEMS } from '@pi-deck/protocol/control';
import { executeControl } from '../dist/daemon/control.js';

const id = (index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const project_id = id(100);
const owner = Buffer.alloc(32, 1).toString('base64');
const request = { type: 'list_slots', request_id: 'request', channel_id: 'channel', control_version: 1 };
const listedIds = (page) => page.result.items.map((slot) => slot.slot_id);

function world(slots, activity) {
  const state = { slots, projects: [{ project_id }], owners: [{ publicKey: owner }] };
  return {
    state,
    ctx: {
      store: { state }, accepting: () => true, unavailableProjects: new Set(),
      supervisor: {
        slotActivityTimes: (snapshot, canRead) => new Map(snapshot.filter(canRead).flatMap(({ slot_id }) =>
          activity.has(slot_id) ? [[slot_id, activity.get(slot_id)]] : [])),
        slotSessionNames: async () => new Map(),
      },
    },
  };
}

function slot(index, state = 'stopped') {
  return { slot_id: id(index), project_id, session_id: id(200 + index), state };
}

test('list_slots 先排序再分页，移动页尾锚点不跳过未改变的行', async () => {
  const inactive = Array.from({ length: MAX_CONTROL_PAGE_ITEMS + 2 }, (_, i) => slot(i + 1));
  const liveStates = ['running', 'starting', 'stopping', 'ready'];
  const live = liveStates.map((state, i) => slot(inactive.length + i + 1, state));
  const activity = new Map(inactive.slice(0, -2).map((item, i) => [item.slot_id, 10_000 - Math.max(1, i)]));
  activity.set(live[1].slot_id, 40);
  activity.set(live[2].slot_id, 50);
  activity.set(live[3].slot_id, 50);
  const { ctx } = world([...inactive, ...live].reverse(), activity);
  const expected = [live[2], live[3], live[1], live[0], ...inactive].map(({ slot_id }) => slot_id);
  const first = await executeControl(ctx, owner, request);
  assert.deepEqual(listedIds(first), expected.slice(0, MAX_CONTROL_PAGE_ITEMS));
  assert.equal(first.result.items[0].last_activity_at, 50);
  assert.equal(first.result.items[3].last_activity_at, undefined);
  const anchor = expected[MAX_CONTROL_PAGE_ITEMS - 1];
  assert.equal(first.result.next_cursor, `1:${activity.get(anchor)}:${anchor}`);
  const after = { ...request, cursor: first.result.next_cursor };
  const readActivity = ctx.supervisor.slotActivityTimes;
  const queryTimes = [];
  ctx.supervisor.slotActivityTimes = (slots, canRead) => {
    queryTimes.push(slots.map(({ slot_id }) => slot_id));
    return readActivity(slots, canRead);
  };
  const selected = [expected.at(-1), expected[0]];
  const targeted = await executeControl(ctx, owner, { ...request, slot_ids: [...selected, id(500)] });
  assert.deepEqual(listedIds(targeted), [...selected].reverse());
  assert.equal(queryTimes.length, 1);
  assert.deepEqual(new Set(queryTimes[0]), new Set(selected));
  assert.equal(targeted.result.next_cursor, undefined);

  const second = await executeControl(ctx, owner, after);
  assert.deepEqual([...listedIds(first), ...listedIds(second)], expected);
  assert.equal(second.result.next_cursor, undefined);

  activity.set(anchor, 1);
  const moved = await executeControl(ctx, owner, after);
  assert.deepEqual(listedIds(moved), [...expected.slice(MAX_CONTROL_PAGE_ITEMS, -2), anchor, ...expected.slice(-2)]);
});

test('list_slots 拒绝格式非法或锚点已删除的游标，项目不可用和 Owner 撤销时不返回活动时间', async () => {
  const entry = slot(1);
  const { ctx, state } = world([entry], new Map([[entry.slot_id, 500]]));
  for (const cursor of [entry.slot_id, `2:500:${entry.slot_id}`, `1:-1:${entry.slot_id}`, `1:1e3:${entry.slot_id}`,
    `1:0500:${entry.slot_id}`, `1:9007199254740992:${entry.slot_id}`, '1:500:wrong-uuid', `1:500:${entry.slot_id}:extra`, `1:500:${id(2)}`]) {
    assert.equal((await executeControl(ctx, owner, { ...request, cursor })).error.code, 'invalid_cursor', cursor);
  }
  assert.equal((await executeControl(ctx, owner, request)).result.items[0].last_activity_at, 500);
  ctx.unavailableProjects.add(project_id);
  assert.equal((await executeControl(ctx, owner, request)).result.items[0].last_activity_at, undefined);
  ctx.unavailableProjects.clear();
  ctx.supervisor.slotSessionNames = async () => { state.owners.length = 0; return new Map(); };
  assert.equal((await executeControl(ctx, owner, request)).error.code, 'unauthorized');
});
