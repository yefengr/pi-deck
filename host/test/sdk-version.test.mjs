import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { decodeServerFrameV2 } from '@pi-deck/protocol/session';
import { SDK_VERSION } from '../dist/daemon/environment.js';
import { executeSession } from '../dist/worker/session.js';
import { fixture, sessionFrame } from './fixture.mjs';

const SDK_PACKAGE = '@earendil-works/pi-coding-agent';
const SDK_PACKAGES = [
  'pi-agent-core', 'pi-ai', 'pi-codemode', 'pi-coding-agent',
  'pi-mcp', 'pi-schema', 'pi-telemetry', 'pi-tui',
].map((name) => `@earendil-works/${name}`);

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

test('SDK 常量、Host 精确依赖与实际安装版本保持一致，隔离 doctor 可识别 SDK', async (t) => {
  const host = readJson(new URL('../package.json', import.meta.url));
  const entry = fileURLToPath(import.meta.resolve(SDK_PACKAGE));
  const installed = readJson(join(dirname(dirname(entry)), 'package.json'));
  assert.match(SDK_VERSION, /^\d+\.\d+\.\d+$/);
  assert.equal(host.dependencies[SDK_PACKAGE], SDK_VERSION);
  assert.equal(installed.name, SDK_PACKAGE);
  assert.equal(installed.version, SDK_VERSION);

  const f = await fixture(t, { relay: false });
  assert.equal((await f.cli('doctor')).sdk_ok, true);
});

test('发布年龄门禁保留默认值，只放行 SDK 家族和两个内置扩展的已核验版本', () => {
  const workspace = readFileSync(new URL('../../pnpm-workspace.yaml', import.meta.url), 'utf8');
  assert.doesNotMatch(workspace, /^minimumReleaseAge:/m);
  assert.equal([...workspace.matchAll(/^minimumReleaseAgeExclude:/gm)].length, 1);
  const exclusions = workspace.match(/^minimumReleaseAgeExclude:\n((?:  .*\n)*)/m)?.[1];
  const expected = [
    ...SDK_PACKAGES.map((name) => `${name}@${SDK_VERSION}`),
    '@yefengr/pi-provider-manager@0.2.0',
    '@yefengr/pi-worktree@0.5.1',
  ];
  assert.equal(exclusions, expected.map((specifier) => `  - '${specifier}'\n`).join(''));
});

test('extension_info_request 返回共享 SDK 版本并保留回包作用域和原有能力边界', async () => {
  const runtime = { session: { sessionId: 'sdk-version-session' } };
  const frame = sessionFrame({ session_id: runtime.session.sessionId }, 'extension_info_request');
  const direct = { protocol_version: 2, in_reply_to: frame.id, target_channel_id: frame.channel_id };
  const response = await executeSession(runtime, frame, 'sdk-version-owner', null, true);
  assert.deepEqual(decodeServerFrameV2(response), { ...direct, type: 'extension_info', version: SDK_VERSION });

  const unsupported = await executeSession(runtime, frame, 'sdk-version-owner');
  assert.deepEqual(decodeServerFrameV2(unsupported), {
    ...direct, type: 'protocol_error', code: 'unsupported_type', message: '当前未接通此能力',
  });
  const stale = await executeSession(runtime, { ...frame, session_id: 'other-session' }, 'sdk-version-owner', null, true);
  assert.deepEqual(decodeServerFrameV2(stale), {
    ...direct, type: 'protocol_error', code: 'invalid_leaf', message: '会话或分支已变更',
  });
});
