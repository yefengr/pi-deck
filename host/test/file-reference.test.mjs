import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveFileReference } from '../dist/worker/files/reference.js';

function resolver(cwd, text) {
  const event = { event_id: 'assistant', kind: 'assistant', blocks: [{ type: 'thinking', text }, { type: 'text', text }] };
  const timeline = { recover: () => [event] };
  const manager = { getCwd: () => cwd };
  return (label, block_index = 1) => resolveFileReference(timeline, manager, { event_id: event.event_id, block_index, offset: text.indexOf(label) });
}

test('按 Markdown 原文位置解析表格和引用式链接；不解析思考、图片、代码或裸路径', async t => {
  const root = mkdtempSync(join(tmpdir(), 'reference-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'example%20脚本.py');
  writeFileSync(file, 'test');
  const link = 'example%2520脚本.py';
  const locate = resolver(root, `正文🔎\r\n\r\n|文件|\r\n|---|\r\n|[同名](${link})|\r\n\r\n[说明][ref]\n\n[ref]: ${link}\n\n![图](${link})\n\n\`\`\`md\n[例子](${link})\n\`\`\`\n${link}`);
  for (const label of ['[同名]', '[说明]']) assert.deepEqual(await locate(label), { sourcePath: realpathSync(file) });
  for (const label of ['[例子]', '[图]', '[ref]:', link]) assert.equal(await locate(label), null);
  assert.equal(await locate('[同名]', 0), null);
});

test('核对原始路径及规范路径的凭据位置；符号链接不改变来源，错误不带宿主路径', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'reference-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(join(root, 'auth.json'), '{}');
  symlinkSync('auth.json', join(root, 'alias'));
  mkdirSync(join(root, 'synthetic-keys'));
  symlinkSync('synthetic-keys', join(root, '.ssh'));
  writeFileSync(join(root, 'synthetic-keys', 'id_ed25519'), 'fixture');
  writeFileSync(join(root, 'synthetic-keys', 'id_ed25519.pub'), 'public fixture');
  const locate = resolver(root, '[配置](alias) [私钥](.ssh/id_ed25519) [公钥](.ssh/id_ed25519.pub) [失效](missing)');
  for (const label of ['[配置]', '[私钥]']) await assert.rejects(locate(label), { code: 'permission_denied', message: 'permission_denied' });
  assert.deepEqual(await locate('[公钥]'), { sourcePath: join(root, 'synthetic-keys', 'id_ed25519.pub') });
  await assert.rejects(locate('[失效]'), { code: 'not_available', message: 'not_available' });
});
