import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertPublicSource, resolveFileReference } from '../dist/worker/files/reference.js';

test('自定义目录也必须保护新旧默认目录和备份，不误拒项目内同名文件', t => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'air-private-'));
  const previous = process.env.HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  const roots = { agentDir: join(home, 'custom-agent'), dataRoot: join(home, 'custom-data') };
  for (const dir of ['.pi/agent', '.pi-air/agent', 'custom-agent']) {
    for (const file of ['auth.json', 'settings.json', 'models.json', 'provider-manager.json']) {
      assert.throws(() => assertPublicSource(join(home, dir, file), roots), { code: 'permission_denied' });
    }
  }
  for (const dir of ['.pi-deck', '.pi-air/host', 'custom-data']) {
    for (const file of ['identity.json', 'state.json', 'settings.json', 'worker-env.json', '.WORKER-ENV-NOTIFIED',
      'state.before-apfs-42.json', 'state.rebind-uuid.json']) {
      assert.throws(() => assertPublicSource(join(home, dir, file), roots), { code: 'permission_denied' });
    }
  }
  for (const file of ['settings.json', 'worker-env.json', '.worker-env-notified']) {
    assert.doesNotThrow(() => assertPublicSource(join(home, 'project', file), roots));
  }
});

function resolver(cwd, text) {
  const event = { event_id: 'assistant', kind: 'assistant', blocks: [{ type: 'thinking', text }, { type: 'text', text }] };
  const timeline = { recover: () => [event] };
  const manager = { getCwd: () => cwd };
  return (label, block_index = 1) => resolveFileReference(timeline, manager,
    { event_id: event.event_id, block_index, offset: text.indexOf(label) }, { agentDir: cwd, dataRoot: cwd });
}

test('按 Markdown 原文位置解析表格和引用式链接；不解析思考、图片、代码或裸路径', async t => {
  const root = mkdtempSync(join(tmpdir(), 'reference-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'example%20脚本.py');
  writeFileSync(file, 'test');
  const link = 'example%2520脚本.py';
  const locate = resolver(root, `正文🔎\r\n\r\n|文件|\r\n|---|\r\n|[同名](${link})|\r\n\r\n[说明][ref]\n\n[ref]: ${link}\n\n![图](${link})\n\n\`\`\`md\n[例子](${link})\n\`\`\`\n${link}`);
  for (const label of ['[同名]', '[说明]']) assert.equal((await locate(label)).sourcePath, realpathSync(file));
  for (const label of ['[例子]', '[图]', '[ref]:', link]) assert.equal(await locate(label), null);
  assert.equal(await locate('[同名]', 0), null);
});

test('核对原始路径及规范路径的凭据位置；符号链接不改变来源，错误不带宿主路径', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'reference-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'auth.json'), '{}');
  symlinkSync('auth.json', join(root, 'alias'));
  mkdirSync(join(root, 'synthetic-keys'));
  symlinkSync('synthetic-keys', join(root, '.ssh'));
  writeFileSync(join(root, 'synthetic-keys', 'id_ed25519'), 'fixture');
  writeFileSync(join(root, 'synthetic-keys', 'id_ed25519.pub'), 'public fixture');
  writeFileSync(join(root, 'worker-env.json'), '{}');
  writeFileSync(join(root, '.worker-env-notified'), '');
  symlinkSync('worker-env.json', join(root, 'env-alias'));
  symlinkSync('.worker-env-notified', join(root, 'notice-alias'));
  const locate = resolver(root, '[配置](alias) [私钥](.ssh/id_ed25519) [公钥](.ssh/id_ed25519.pub) [失效](missing) [旧环境](env-alias) [标记](notice-alias)');
  for (const label of ['[配置]', '[私钥]', '[旧环境]', '[标记]']) {
    await assert.rejects(locate(label), { code: 'permission_denied', message: 'permission_denied' });
  }
  const key = await locate('[公钥]');
  assert.equal(key.sourcePath, join(root, 'synthetic-keys', 'id_ed25519.pub'));
  await key.recheck();
  rmSync(join(root, '.ssh'));
  await assert.rejects(key.recheck(), { code: 'file_changed' });
  await assert.rejects(locate('[失效]'), { code: 'not_available', message: 'not_available' });
});
