import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { warnLegacyWorkerEnvironment } from '../lib/release-host.mjs';
import { fixture, makeEnv, SYSTEM_PATH, verifyLegacyNotice } from './worker-env-notice-cases.mjs';

function emit(f) {
  let output = '';
  warnLegacyWorkerEnvironment(f.root, f.home, text => { output = text; });
  return output;
}

verifyLegacyNotice(emit);

const suffix = `:${SYSTEM_PATH}:/opt/homebrew/bin:/usr/local/bin`;

test('只免提示于与当前安装目标精确匹配的渠道模板', t => {
  const f = fixture(t);
  f.put(makeEnv(`${join(f.home, '.pi-air/app/runtime/bin')}${suffix}`));
  assert.equal(emit(f), '');
  f.put(makeEnv(`${join(f.home, 'other/.pi-air/app/runtime/bin')}${suffix}`));
  assert.match(emit(f), /worker-env\.json/u);
});

test('只免提示于可核实的原版 nvm Node；节点丢失、链接或版本不符合模板则提示', t => {
  const f = fixture(t);
  const bin = join(f.home, '.nvm/versions/node/v24.22.3/bin');
  const node = join(bin, 'node');
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  writeFileSync(node, 'fake runtime', { mode: 0o700 });
  f.put(makeEnv(`${bin}${suffix}`));
  assert.equal(emit(f), '');
  assert.equal(existsSync(f.marker), false);
  rmSync(node);
  assert.match(emit(f), /worker-env\.json/u);
  rmSync(f.marker);
  symlinkSync('/not-a-real-node', node);
  assert.match(emit(f), /worker-env\.json/u);
  rmSync(f.marker);
  f.put(makeEnv(`${bin.replace('v24.22.3', 'v24.19.3')}${suffix}`));
  assert.match(emit(f), /worker-env\.json/u);
});

test('输出未实际写入则不去重，可以在下一次可见入口提示', t => {
  const f = fixture(t);
  f.put(makeEnv('/fixture-secret'));
  let markerDuringOutput;
  warnLegacyWorkerEnvironment(f.root, f.home, () => {
    markerDuringOutput = existsSync(f.marker);
    throw new Error('write failed');
  });
  assert.equal(markerDuringOutput, false);
  assert.equal(existsSync(f.marker), false);
  assert.match(emit(f), /worker-env\.json/u);
});
