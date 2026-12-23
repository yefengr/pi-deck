import assert from 'node:assert/strict';
import { decodeControlEvent, encodeControlRequest } from '@pi-deck/protocol/control';
import { decodeServerFrameV2 } from '@pi-deck/protocol/session';
import { controlRoute } from '../../relay/test/client.mjs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { Client, control, eventually, fixture, pair, subscribe, session, sessionFrame } from './fixture.mjs';

test('空配置通过 Control 创建分组并在 Worker 绑定预选', async (t) => {
  const logs = [];
  const f = await fixture(t, { onHostLog: (line) => logs.push(line) });
  const { project_id } = await f.cli('project', 'add', f.project);
  const url = JSON.parse(readFileSync(join(f.agentDir, 'models.json'))).providers.fixture.baseUrl;
  await f.host();
  await eventually(async () => (await f.cli('status')).relay_online);
  const owner = await Client.connect(f.server.port, 'owner');
  t.after(() => owner.close());
  const { generation } = await pair(f, owner);
  await subscribe(owner, f.device);
  const call = (type, data) => control(owner, f, generation, type, { project_id, ...data });
  const manage = async (operation) => {
    const result = await call('provider_manage', { operation });
    assert.ok(result.snapshot, JSON.stringify(result.error));
    assert.ok(!JSON.stringify(result).includes('isolated-test-key'));
    return result.snapshot;
  };
  let s = await manage({ kind: 'read' });
  const update = async (mutation) => {
    s = await manage({ kind: 'update', revision: s.revision, mutation });
  };
  await update({
    kind: 'add_provider',
    provider: 'fixture',
    name: '本地测试',
    baseUrl: url + '/default',
    apiKey: 'isolated-test-key',
  });
  await update({ kind: 'add_group', name: '默认' });
  await update({
    kind: 'add_provider',
    provider: 'fixture',
    name: '预选线路',
    baseUrl: url,
    apiKey: 'isolated-test-key-2',
  });
  await update({
    kind: 'add_routes',
    id: s.groups[0].id,
    modelIds: ['synthetic-1'],
    provider: 'fixture',
    providerId: s.providers[0].id,
  });
  await update({ kind: 'default_group', id: s.groups[0].id });
  await update({ kind: 'add_group', copyId: s.groups[0].id, name: '首发' });
  await update({
    kind: 'set_route',
    id: s.groups[1].id,
    modelId: 'synthetic-1',
    provider: 'fixture',
    providerId: s.providers[1].id,
  });
  const provider_selection = { groupId: s.groups[1].id, revision: s.revision };
  writeFileSync(
    join(f.agentDir, 'settings.json'),
    JSON.stringify({ defaultProvider: 'pm', defaultModel: 'synthetic-1', enabledModels: ['pm/*'] }),
  );
  for (const root of [f.agentDir, join(f.project, '.pi')]) {
    const dir = join(root, 'extensions', 'pm-extra');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@yefengr/pi-provider-manager' }));
    writeFileSync(join(dir, 'index.ts'), "export default function(){throw Error('duplicate provider entry')}");
  }
  const preview = await call('list_project_models', { provider_selection });
  assert.equal(preview.items?.[0]?.provider, 'pm', JSON.stringify(preview));
  assert.deepEqual(preview.items[0].channel, { kind: 'api_key', name: '预选线路' });
  const active = await call('inspect_project_launch', {});
  assert.deepEqual(active.provider_preview, { groupName: '默认' });
  assert.deepEqual(active.default_model?.channel, { kind: 'api_key', name: '本地测试' });
  const choice = { groupId: provider_selection.groupId, provider: 'pm', modelId: 'synthetic-1', thinkingLevel: 'off' };
  const defaults = await call('provider_manage', { operation: { kind: 'save_default', choice, revision: s.revision } });
  assert.deepEqual(defaults.projectDefault, choice, JSON.stringify(defaults));
  assert.deepEqual((await manage({ kind: 'read' })).projectDefault, choice);
  const launch = await call('inspect_project_launch', {});
  assert.deepEqual(launch.project_default, choice, JSON.stringify(launch));
  assert.equal(launch.default_model?.id, choice.modelId);
  assert.deepEqual(launch.provider_selection, provider_selection);
  assert.deepEqual(launch.provider_preview, { groupName: '首发' });
  assert.deepEqual(launch.default_model?.channel, { kind: 'api_key', name: '预选线路' });
  for (const raw of [launch, preview]) {
    for (const internal of [url, 'isolated-test-key', s.providers[1].id, f.agentDir]) {
      assert.equal(JSON.stringify(raw).includes(internal), false);
    }
  }
  const subscriptionId = crypto.randomUUID();
  const quotaRequest = { type: 'provider_manage', control_version: 1, request_id: crypto.randomUUID(), channel_id: 'provider-panel',
    project_id, operation: { kind: 'quotas', action: 'subscribe', groupId: choice.groupId, subscriptionId } };
  assert.equal(await owner.route(controlRoute(f.device, generation, encodeControlRequest(quotaRequest))), 'accepted');
  const quotaPacket = await owner.next((packet) => {
    if (packet.type !== 'route' || packet.purpose !== 'control') return false;
    try { return decodeControlEvent(packet.ct).subscription_id === subscriptionId; } catch { return false; }
  });
  const event = decodeControlEvent(quotaPacket.ct);
  assert.equal(event.target_channel_id, 'provider-panel');
  assert.deepEqual(event.update, { kind: 'reset', ids: [] });
  const started = await call('start_slot', { expected_default: choice, provider_selection });
  assert.ok(started.slot, JSON.stringify(started));
  const slot = started.slot;
  const request = (type, fields) => session(owner, f, slot, sessionFrame(slot, type, fields));
  const ready = await request('session_hello', { tool_details: 1 });
  assert.equal(ready.type, 'session_ready');
  const models = await request('list_models', { leaf_id: ready.leaf_id });
  assert.equal(models.provider_binding?.groupId, provider_selection.groupId, JSON.stringify(models));
  assert.equal(models.current.provider, 'pm');
  assert.equal(models.provider_binding.channel, '预选线路');
  const reload = await request('session_reload', { leaf_id: ready.leaf_id });
  assert.equal(reload.phase, 'accepted');
  await owner.next(packet => {
    if (packet.type !== 'route' || packet.purpose !== 'session') return false;
    const frame = decodeServerFrameV2(Buffer.from(packet.ct, 'base64'));
    return frame.type === 'session_reloaded' && frame.session_id === slot.session_id;
  }, 10000);
  const afterReload = await request('list_models', { leaf_id: ready.leaf_id });
  assert.equal(afterReload.provider_binding?.channel, '预选线路');
  const second = await request('session_hello', { channel_id: 'viewer', tool_details: 1 });
  const status = await request('session_status_subscribe', { channel_id: 'viewer', leaf_id: second.leaf_id });
  assert.equal(status.status.provider_binding.channel, '预选线路');
  const sent = await request('user_message', {
    leaf_id: ready.leaf_id,
    client_request_id: crypto.randomUUID(),
    text: '首发走预选',
  });
  assert.equal(sent.status, 'received');
  await eventually(() => f.inputs.some((input) => input.text.includes('首发走预选')));
  await eventually(() => f.state().slots.find((x) => x.slot_id === slot.slot_id)?.state === 'ready');
  const result = await request('provider_select', {
    leaf_id: ready.leaf_id,
    provider_selection: { ...provider_selection, groupId: s.groups[0].id },
  });
  assert.equal(result.provider_binding?.groupId, s.groups[0].id, JSON.stringify(result));
  await owner.next((packet) => {
    if (packet.type !== 'route' || packet.purpose !== 'session') return false;
    const frame = decodeServerFrameV2(Buffer.from(packet.ct, 'base64'));
    return (
      frame.type === 'session_status' &&
      frame.target_channel_id === 'viewer' &&
      frame.status.provider_binding?.channel === '本地测试'
    );
  }, 5000);
  const authPath = join(f.agentDir, 'auth.json');
  const auth = JSON.parse(readFileSync(authPath, 'utf8'));
  delete auth[`pm-${s.providers[0].id}`];
  writeFileSync(authPath, JSON.stringify(auth));
  const stale = await request('list_models', { leaf_id: ready.leaf_id });
  assert.equal(stale.provider_binding.stale, true);
  assert.ok(!stale.models.some((model) => model.provider === 'pm'));
  const rejected = await request('model_set', { leaf_id: ready.leaf_id, provider: 'pm', model_id: 'synthetic-1' });
  assert.equal(rejected.type, 'protocol_error');
  assert.ok(logs.length > 0);
  delete auth[`pm-${s.providers[1].id}`];
  writeFileSync(authPath, JSON.stringify(auth));
  const invalid = await call('inspect_project_launch', {});
  assert.equal(invalid.default_unavailable, true, JSON.stringify(invalid));
  assert.deepEqual(invalid.project_default, choice);
  assert.equal(invalid.default_model, undefined);
  const blocked = await call('start_slot', {});
  assert.equal(blocked.error, 'missing_credentials', JSON.stringify(blocked));
  assert.equal(f.state().slots.length, 1);
  const history = readFileSync(f.state().slots.find((x) => x.slot_id === slot.slot_id).sessionPath, 'utf8');
  assert.ok(history.includes('首发走预选'));
  for (const content of [history, ...logs, JSON.stringify(f.state()), JSON.stringify(f.inputs)]) {
    assert.ok(!content.includes('isolated-test-key'));
  }
});
