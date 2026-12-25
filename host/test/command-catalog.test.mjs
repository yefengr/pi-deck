import assert from 'node:assert/strict';
import test from 'node:test';
import { LIMITS } from '@pi-deck/protocol/outer';
import { encodeServerFrameV2, MAX_COMMANDS, MAX_COMMAND_DESCRIPTION_CHARS, MAX_COMMAND_NAME_CHARS } from '@pi-deck/protocol/session';
import { OUTPUT_BYTES } from '../dist/daemon/supervisor-ipc.js';
import { listCommands, staticCommands } from '../dist/worker/commands.js';

function session(skills, promptTemplates, extensions = []) {
  return {
    settingsManager: { getEnableSkillCommands: () => true },
    extensionRunner: { getRegisteredCommands: () => extensions },
    resourceLoader: { getSkills: () => ({ skills }) },
    promptTemplates,
  };
}

test('两种目录仅投影胜出资源的公开原文，不携带 SDK 推导的模板正文或其他字段', () => {
  const description = '使用 /compact：检查 UI token、UI/UX\n\t和 a-long-skill-with-a-real-human-readable-name 🙂 ';
  const long = '不要暴露正文'.repeat(20);
  const fixture = session([
    { name: 'first', description, filePath: '/private/file' },
    { name: 'first', description: 'shadowed' }, { name: 'hidden', description: 'shadowed' },
  ], [
    { name: 'first', description, content: 'private' },
    { name: 'first', description: 'shadowed', content: 'private' },
    { name: 'long', description: long.slice(0, 60) + '...', content: '\n \t\n' + long },
    { name: 'short', description: ' first line', content: '\n first line\nmore' },
    { name: 'skill:hidden', description, content: 'shadowed' },
  ], [{ invocationName: 'skill:hidden', description: 'public', sourceInfo: { path: '/private' } }]);
  const commands = [
    { name: 'skill:first', source: 'skill', description },
    { name: 'first', source: 'prompt', description },
    { name: 'long', source: 'prompt' }, { name: 'short', source: 'prompt' },
  ];
  assert.deepEqual(staticCommands(fixture), { commands, truncated: false });
  assert.deepEqual(listCommands(fixture).commands, [...commands, { name: 'skill:hidden', source: 'extension', description: 'public' }]);
});

test('保留明确的技能调用和 HTTPS 文档链接，不改写原文', () => {
  const description = '使用 /skill:review-code，参考 https://docs.example.test/guide/review-code。\nUse /skill:review. See https://docs.example.test, or https://docs.example.test/Guide#Quick-start.';
  const fixture = session([{ name: 'x', description }], [], []);
  assert.equal(staticCommands(fixture).commands[0].description, description);
  assert.equal(listCommands(fixture).commands[0].description, description);
});

test('路径、凭据、控制符与超长描述整段省略，命令仍可用', () => {
  for (const description of [
    '参考 https://docs.example.test/guide 与 /Users/example', 'https://docs.example.test/guide?token=abc',
    '/skill:review-code/private', '/skill:review.txt', '/compact.yaml', '读取/Users/example/file.md', '使用 /private', '看 ~/.pi/settings', '路径：C:\\Users\\example',
    'key: sk-testfixture12345', 'TOKEN = abc', 'api-key: value', '{"password":"value"}', 'Cookie: id=42',
    'Authorization: Basic dGVzdA==', 'Bearer token', 'https://user:pass@example.test', '-----BEGIN OPENSSH PRIVATE KEY-----',
    'foo\u0000', '\ud800', 'foo\u2068', ' '.repeat(10), '🙂'.repeat(513),
  ]) {
    const fixture = session([{ name: 'x', description }], [{ name: 'y', content: 'body', description }], [{ invocationName: 'z', description }]);
    const expected = [{ name: 'skill:x', source: 'skill' }, { name: 'y', source: 'prompt' }];
    assert.deepEqual(staticCommands(fixture).commands, expected);
    assert.deepEqual(listCommands(fixture).commands, [...expected, { name: 'z', source: 'extension' }]);
  }
});

test('正式目录满载多字节描述与 JSON 转义名称仍在 Worker 输出及 Session 预算内', () => {
  const prompts = Array.from({ length: MAX_COMMANDS }, (_, index) => ({
    name: String(index).padStart(MAX_COMMAND_NAME_CHARS, '"'), content: 'body', description: '命'.repeat(MAX_COMMAND_DESCRIPTION_CHARS),
  }));
  const list = listCommands(session([], prompts));
  assert.equal(list.commands.length, MAX_COMMANDS);
  assert.equal(list.truncated, false);
  const encoded = encodeServerFrameV2({ protocol_version: 2, type: 'commands_list', target_channel_id: 'channel', in_reply_to: 'list', ...list });
  assert.ok(encoded.byteLength <= OUTPUT_BYTES);
  assert.ok(Buffer.from(encoded).toString('base64').length + LIMITS.envelopeBytes < LIMITS.sessionBytes);
});
