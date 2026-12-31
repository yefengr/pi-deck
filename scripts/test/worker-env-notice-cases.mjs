import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

export const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
export const makeEnv = path => JSON.stringify({ PATH: path });

export function fixture(t) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'air-legacy-notice-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, '.pi-air/host');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const legacy = join(root, 'worker-env.json');
  const marker = join(root, '.worker-env-notified');
  return { home, root, legacy, marker, put: (data, mode = 0o600) => writeFileSync(legacy, data, { mode }) };
}

// 两个不同交付路径用同一组真实文件用例锁定边界。
export function verifyLegacyNotice(emit) {
  for (const [name, content] of [
    ['已知系统模板', `\n { "PATH" : ${JSON.stringify(SYSTEM_PATH)} } \r\n`],
    ['根本无旧文件', undefined],
  ]) {
    test(`${name}不提示、不留标记`, t => {
      const f = fixture(t);
      if (content !== undefined) f.put(content);
      assert.equal(emit(f), '');
      assert.equal(existsSync(f.marker), false);
    });
  }
  for (const [name, content] of [
    ['自定义 PATH', makeEnv('/fixture-secret/bin')],
    ['重复 PATH 键', `{"PATH":"/fixture-secret","P\\u0041TH":"${SYSTEM_PATH}"}`],
    ['无 PATH', '{}'],
    ['私有 CA', JSON.stringify({ PATH: SYSTEM_PATH, NODE_EXTRA_CA_CERTS: '/fixture-secret.pem' })],
    ['损坏的 JSON', '{fixture-secret'],
    ['非 JSON 空白', `${makeEnv(SYSTEM_PATH)}\u2028`],
  ]) {
    test(`${name}只提示一次，保留内容，不输出值`, t => {
      const f = fixture(t);
      f.put(content);
      const output = emit(f);
      assert.match(output, /worker-env\.json.*PATH/u);
      assert.match(output, /私有 CA.*可能失效.*NODE_EXTRA_CA_CERTS.*不会改变已启动 Worker 的 TLS 信任/u);
      assert.doesNotMatch(output, /fixture-secret|air-legacy-notice-/u);
      assert.equal(readFileSync(f.legacy, 'utf8'), content);
      const st = lstatSync(f.marker);
      assert.ok(st.isFile());
      assert.equal(st.mode & 0o7777, 0o600);
      assert.equal(st.size, 0);
      assert.equal(st.nlink, 1);
      assert.equal(emit(f), '');
    });
  }

  test('不读取链接、非私有、非普通或过大的文件，不留标记', t => {
    const f = fixture(t);
    const target = join(f.home, 'untrusted');
    const data = makeEnv('/fixture-secret');
    writeFileSync(target, data, { mode: 0o600 });
    const nonPrivate = () => { f.put(data); chmodSync(f.legacy, 0o644); };
    for (const make of [() => symlinkSync(target, f.legacy), () => linkSync(target, f.legacy), nonPrivate,
      () => mkdirSync(f.legacy), () => f.put('x'.repeat(16 * 1024 + 1))]) {
      make();
      assert.equal(emit(f), '');
      assert.equal(existsSync(f.marker), false);
      rmSync(f.legacy, { recursive: true });
    }
    assert.equal(readFileSync(target, 'utf8'), data);
  });

  test('无效的去重标记不阻止提示，也不覆盖链接所指', t => {
    const f = fixture(t);
    const target = join(f.home, 'untrusted');
    writeFileSync(target, 'original');
    symlinkSync(target, f.marker);
    f.put(makeEnv('/fixture-secret'));
    assert.match(emit(f), /worker-env\.json/u);
    assert.equal(lstatSync(f.marker).isSymbolicLink(), true);
    assert.equal(readFileSync(target, 'utf8'), 'original');
  });
}
