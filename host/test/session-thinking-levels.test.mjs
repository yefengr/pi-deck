import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeServerFrameV2, encodeServerFrameV2, MAX_FRAME_BYTES, MAX_ID_CHARS, MODEL_LIST_LIMIT } from '@pi-deck/protocol/session';
import { loadSdkThinkingApi } from '../dist/worker/model-thinking-levels.js';
import { managers } from '../dist/worker/runtime.js';
import { executeSession } from '../dist/worker/session.js';

const model = (id, options = {}) => ({ id, name: id, provider: 'fixture', reasoning: false, contextWindow: 8192, input: ['text'], ...options });
const scope = { protocol_version: 2, session_id: 'fixture-session', leaf_id: null,
  id: 'request'.padEnd(MAX_ID_CHARS, '问'), channel_id: 'channel'.padEnd(MAX_ID_CHARS, '渠') };
const providerBinding = { groupId: 'ae3756d9-6f45-4a97-b82f-c9d71b3ee46b', groupName: '测试分组', stale: false };

async function list(models, current) {
  const thinking = await loadSdkThinkingApi();
  const session = { sessionId: scope.session_id, model: current, thinkingLevel: 'off',
    settingsManager: { getEnabledModels: () => [] },
    getAvailableThinkingLevels: () => thinking.getSupportedThinkingLevels(current),
  };
  managers.set(session, { available: async () => new Set(), binding: async () => providerBinding });
  const runtime = { session, services: { modelRuntime: { getAvailable: async () => models } } };
  const response = await executeSession(runtime, { ...scope, type: 'list_models' }, 'fixture-owner', null, true);
  assert.equal(response.type, 'models_list');
  return response;
}

const roundTrip = (response) => decodeServerFrameV2(encodeServerFrameV2(response));

test('模型目录按条数截断，读取当前模型和档位不依赖目录包含当前项', async () => {
  const models = Array.from({ length: MODEL_LIST_LIMIT }, (_, index) => model(`fixture-${index}`));
  const current = model('outside-directory', { reasoning: true });
  const complete = roundTrip(await list(models, current));
  assert.equal(complete.truncated, false);
  assert.equal(complete.models.length, MODEL_LIST_LIMIT);
  const truncated = roundTrip(await list([...models, current], current));
  assert.equal(truncated.truncated, true);
  assert.deepEqual(truncated.models.map(({ id }) => id), models.map(({ id }) => id));
  assert.equal(truncated.current.id, current.id);
  assert.deepEqual(truncated.available_thinking_levels, ['off', 'minimal', 'low', 'medium', 'high']);
});

test('截断使用完整 Session 回执的 UTF-8 字节，恰好装满时保留完整模型身份', async () => {
  const current = model('current');
  const candidate = model('long-name', { name: '密"\\'.repeat(299_000) });
  const baseline = await list([candidate], current);
  assert.equal(baseline.truncated, false);
  const padding = MAX_FRAME_BYTES - encodeServerFrameV2(baseline).byteLength;
  assert.ok(padding > 0);
  const exact = { ...candidate, name: candidate.name + 'x'.repeat(padding) };
  const fits = await list([exact], current);
  assert.equal(fits.truncated, false);
  assert.equal(encodeServerFrameV2(fits).byteLength, MAX_FRAME_BYTES);
  assert.equal(roundTrip(fits).models[0].name, exact.name);
  // truncated:true 比 false 少一个字节；刚好还能容纳首项，不应因布尔值误少一项。
  const first = { ...exact, name: exact.name + 'x' };
  const overflow = model('overflow');
  const trunc = await list([first, overflow], current);
  assert.equal(trunc.truncated, true);
  assert.equal(encodeServerFrameV2(trunc).byteLength, MAX_FRAME_BYTES);
  const decoded = roundTrip(trunc);
  assert.deepEqual(decoded.models.map(({ id }) => id), [first.id]);
  assert.equal(decoded.models[0].name, first.name);
  assert.equal(decoded.current.id, current.id);
  assert.deepEqual(decoded.provider_binding, providerBinding);
  assert.equal(decoded.target_channel_id, scope.channel_id);
  assert.equal(decoded.in_reply_to, scope.id);
  assert.throws(() => encodeServerFrameV2({ ...trunc, truncated: false }), { code: 'size' });
  const empty = roundTrip(await list([first], current));
  assert.equal(empty.truncated, true);
  assert.deepEqual(empty.models, []);
});

test('候选档位保留 SDK 的七档、稀疏档和空集合；无当前模型不使用默认档位填充', async () => {
  const all = model('all', { reasoning: true, thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } });
  const sparse = model('sparse', { reasoning: true, thinkingLevelMap: { low: null, medium: null, xhigh: 'xhigh' } });
  const empty = model('empty', { reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null } });
  const response = roundTrip(await list([all, sparse, empty]));
  assert.equal(response.current, undefined);
  assert.deepEqual(response.available_thinking_levels, []);
  assert.deepEqual(response.models.map(({ available_thinking_levels }) => available_thinking_levels), [
    ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], ['off', 'minimal', 'high', 'xhigh'], [],
  ]);
});

test('不存在当前模型时不调档，当前模型匹配才调用一次 SDK', async () => {
  const writes = [];
  const current = model('thinking', { reasoning: true });
  const thinking = await loadSdkThinkingApi();
  const session = { sessionId: scope.session_id, thinkingLevel: 'off',
    setThinkingLevel(level, options) {
      writes.push({ level, options });
      this.thinkingLevel = thinking.clampThinkingLevel(current, level);
    },
  };
  const frame = { ...scope, type: 'thinking_set', level: 'xhigh', provider: current.provider, model_id: current.id };
  const missing = await executeSession({ session }, frame, 'fixture-owner', null, true);
  assert.equal(missing.code, 'invalid_message');
  assert.equal(missing.target_channel_id, frame.channel_id);
  assert.equal(missing.in_reply_to, frame.id);
  assert.deepEqual(writes, []);
  session.model = current;
  const matched = await executeSession({ session }, frame, 'fixture-owner', null, true);
  assert.deepEqual(writes, [{ level: 'xhigh', options: { persist: false } }]);
  assert.equal(roundTrip(matched).thinking_level, 'high');
});
