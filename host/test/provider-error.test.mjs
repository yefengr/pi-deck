import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { decodeServerFrameV2 } from '@pi-deck/protocol/session';
import { providerErrorDetails } from '../dist/worker/timeline/provider-error.js';
import { Client, control, eventually, fixture, pair, session, sessionFrame, subscribe } from './fixture.mjs';

const physical = `pm-line-${'a'.repeat(64)}`;
const identity = { provider: 'pm', model: 'example-model' };

test('错误只取 Pi 已知格式的安全片段，不转发自由文本、物理线路、请求或堆栈', () => {
  const raw = 'Bearer PRIVATE_TOKEN /private/path\nAuthorization: key <img src=secret> request body';
  for (const errorMessage of [raw, `HTTP 429 ${raw}`, `Service Unavailable\n${raw}`, '503: {"message":', '', undefined,
    { message: raw }, 'x'.repeat(32_000)]) {
    assert.deepEqual(providerErrorDetails({ errorMessage, content: raw, provider: physical, model: '/private/path' }), { provider: 'pm' });
  }
  assert.deepEqual(providerErrorDetails({ provider: 'sk-secret', model: 'https://local', errorMessage: raw }), {});
  const pm = errorMessage => providerErrorDetails({ provider: physical, model: identity.model, errorMessage });
  const prefix = '503: pm/example-model · private group / private line · ';
  assert.deepEqual(pm(prefix + 'Service Unavailable'), { ...identity, description: '503: Service Unavailable' });
  assert.deepEqual(pm(prefix + raw), identity);
  const body = JSON.stringify({ error: { message: raw, code: 'insufficient_quota', request: raw } });
  assert.deepEqual(providerErrorDetails({ errorMessage: `OpenAI API error (429): ${body}` }), { description: '429: insufficient_quota' });
  const azure = `Azure OpenAI API error (429): ${body}`;
  assert.deepEqual(providerErrorDetails({ errorMessage: azure }), { description: '429: insufficient_quota' });
  assert.deepEqual(pm('pm/example-model · g / line · ' + azure), { ...identity, description: '429: insufficient_quota' });
  const limit = 'You have hit your ChatGPT usage limit (plus plan). Try again in ~10 min.';
  assert.deepEqual(pm('pm/example-model · g / line · ' + limit), { ...identity, description: limit });
});

async function setupGroup(f, call) {
  const baseUrl = JSON.parse(readFileSync(join(f.agentDir, 'models.json'))).providers.fixture.baseUrl;
  const manage = async operation => {
    const result = await call('provider_manage', { operation });
    assert.ok(result.snapshot, result.error);
    return result.snapshot;
  };
  let snapshot = await manage({ kind: 'read' });
  const update = async mutation => { snapshot = await manage({ kind: 'update', revision: snapshot.revision, mutation }); };
  await update({ kind: 'add_provider', provider: 'fixture', name: 'private line', baseUrl, apiKey: 'isolated-test-key' });
  await update({ kind: 'add_group', name: 'private group' });
  const groupId = snapshot.groups[0].id;
  await update({ kind: 'add_routes', id: groupId, modelIds: ['synthetic-1'], provider: 'fixture', providerId: snapshot.providers[0].id });
  await update({ kind: 'default_group', id: groupId });
  return { provider_selection: { groupId, revision: snapshot.revision } };
}

for (const provider of ['fixture', 'pm']) {
  test(`真实 SDK ${provider}：错误详情与该次重试绑定，实时和回读一致`, async t => {
    const f = await fixture(t);
    writeFileSync(join(f.agentDir, 'settings.json'), JSON.stringify({
      defaultProvider: provider, defaultModel: 'synthetic-1', enabledModels: [`${provider}/*`],
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 100, provider: { maxRetries: 0 } },
    }));
    const { project_id } = await f.cli('project', 'add', f.project);
    await f.host();
    await eventually(async () => (await f.cli('status')).relay_online);
    const client = await Client.connect(f.server.port, 'owner');
    t.after(() => client.close());
    const { generation } = await pair(f, client);
    await subscribe(client, f.device);
    const call = (type, data) => control(client, f, generation, type, { project_id, ...data });
    const started = await call('start_slot', provider === 'pm' ? await setupGroup(f, call) : {});
    const { slot } = started;
    assert.ok(slot, started.error);
    const request = (type, fields, options) => session(client, f, slot, sessionFrame(slot, type, fields), options);
    const inner = p => p.type === 'route' && p.purpose === 'session' ? decodeServerFrameV2(Buffer.from(p.ct, 'base64')) : null;
    const pushed = async type => inner(await client.next(p => inner(p)?.type === type, 10_000));
    const initial = await request('session_hello', { tool_details: 1 });
    await request('user_message', { leaf_id: initial.leaf_id, client_request_id: randomUUID(), text: 'fixture-unsafe-error' });
    const direct = [];
    do { direct.push((await pushed('timeline_event')).event); } while (direct.at(-1).kind !== 'run_end');
    assert.equal(direct.at(-1).status, 'error');
    const failure = direct.find(event => event.kind === 'provider_error');
    assert.equal(failure.provider, provider);
    assert.equal(failure.description, undefined);
    assert.equal(failure.retry_count, undefined);
    assert.doesNotMatch(JSON.stringify(direct), /PRIVATE_TOKEN|private\/path|echoed-input|unknown_fixture_failure/);
    const ready = await request('session_hello', { tool_details: 1 });
    const response = await request('user_message', { leaf_id: ready.leaf_id, client_request_id: randomUUID(), text: 'fixture-retry-twice' });
    assert.equal(response.status, 'received');
    const live = [];
    for (;;) {
      const { event } = await pushed('timeline_event');
      if (event.kind === 'provider_error') live.push(event);
      if (event.kind === 'run_end') {
        assert.equal(event.status, 'error');
        assert.equal(event.group_id, live[0]?.group_id);
        break;
      }
    }
    assert.equal(f.inputs.length, 3);
    const expected = { description: '429: rate_limit_exceeded', provider, model: 'synthetic-1' };
    const details = ({ description, provider, model, retry_count }) => ({ description, provider, model, ...(retry_count !== undefined && { retry_count }) });
    assert.deepEqual(live.map(details), [expected, { ...expected, retry_count: 1 }]);
    const history = await request('session_hello', { channel_id: 'history', tool_details: 1 });
    await request('session_sync', { channel_id: 'history', leaf_id: history.leaf_id, before: null }, { awaitResult: false });
    const chunk = await pushed('session_history_chunk');
    assert.equal(chunk.final_chunk, true);
    assert.doesNotMatch(JSON.stringify(chunk), /PRIVATE_TOKEN|private\/path|echoed-input|unknown_fixture_failure/);
    const [first, ...errors] = chunk.events.filter(event => event.kind === 'provider_error');
    // 历史帧按当前分支叶子投影，事件本身及诊断字段保持不变。
    assert.deepEqual(first, { ...failure, leaf_id: history.leaf_id });
    assert.deepEqual(errors.map(event => event.event_id), live.map(event => event.event_id));
    assert.deepEqual(errors.map(details), live.map(details));
    assert.doesNotMatch(JSON.stringify(errors), /private group|private line|pm-line-|isolated-test-key|Synthetic rate limit/);
    assert.equal((await f.cli('stop', slot.slot_id)).state, 'stopped');
    const offline = await control(client, f, generation, 'read_session_history', { slot_id: slot.slot_id, session_id: slot.session_id });
    assert.ok(offline.events, offline.error);
    assert.deepEqual(offline.events.filter(event => event.kind === 'provider_error'), [first, ...errors]);
    assert.doesNotMatch(JSON.stringify(offline), /PRIVATE_TOKEN|private\/path|echoed-input|pm-line-|isolated-test-key/);
  });
}
