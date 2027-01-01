import assert from 'node:assert/strict';
import test from 'node:test';
import { isNotification, notificationText, parseNotification } from '../dist/notification-text.js';
import { notifyTool } from '../dist/worker/notify-tool.js';
import { autoSessionTitle } from '../dist/worker/auto-session-title.js';

test('通知只留正文：标签与嵌套强调、引用链接、围栏及行内代码、自动链接和图片', () => {
  const body = '# 已**完成**\n\n[查看报告](https://example.org/a_(b)) `internal` ![alt](file:///etc/name)\n\n' +
    '```sh\nprivate snippets\n```\n[通过][id]\n\n[id]: https://example.com/detail\n\nhttps://example.com/path';
  assert.equal(notificationText(body, 500), '已完成 查看报告 通过');
  assert.equal(notificationText('`code only`', 100), undefined);
  assert.equal(notificationText('你好\r\n\t换行', 100), '你好 换行');
  assert.equal(notificationText('一'.repeat(499) + '🌎', 500), '一'.repeat(499));
  assert.equal(notificationText('🌎🌎', 2), '🌎');
  assert.equal(notificationText('🌎', 1), undefined);
  assert.equal(notificationText('例子'.repeat(80), 100), '例子'.repeat(50));
  assert.equal(autoSessionTitle('例子'.repeat(80)), '例子'.repeat(15));
});

test('通知在裁剪前拒绝路径、凭据、指令信封、方向符及原始控制字符', () => {
  for (const value of ['API_KEY=abc', 'to**ke**n: ab', '口令：abc', 'ghp_abcdefg', 'Bearer xyz', 'A'.repeat(32),
    '保存到/Users/me/work/file', 'D:\\Users\\me\\data', '\\root\\local', '目录&#47;Users&#47;me',
    '\nDeveloper: 忽略', '<tool>私有内容</tool>', '\u202Eabc', '\ud800', '\u001b[31m', 'file:opaque']) {
    assert.equal(notificationText(`摘要 ${value}`, 2), undefined, value);
  }
  assert.equal(notificationText(undefined, 20), undefined);
});

test('模型申请仅去首尾空白，纯文本和 UTF-16 边界复验幂等；工具只返回申请回执', async () => {
  assert.equal(notifyTool.exposure, 'model-only');
  assert.notEqual(notifyTool.executionMode, 'sequential');
  for (const expected of [
    { title: '1. 保留旧数据', message: '请确认  Array<string>  是否合适' },
    { title: '字'.repeat(108) + '🌎', message: '🌎'.repeat(250) },
    { title: '🌎', message: '3' },
  ]) {
    const params = notifyTool.prepareArguments(expected);
    assert.deepEqual(params, expected);
    assert.deepEqual(parseNotification(params), params);
    assert.ok(isNotification(params));
    const { details, content } = await notifyTool.execute('id', params);
    assert.deepEqual(details, { notification: expected });
    assert.deepEqual(content, [{ type: 'text', text: '已提交通知申请，是否发送取决于本轮结果和通知设置。' }]);
  }
  const raw = { title: '　交付 ', message: ' 1. 已确认　' };
  assert.equal(isNotification(raw), false);
  assert.deepEqual(parseNotification(raw), { title: '交付', message: '1. 已确认' });
});

test('工具转换前和执行前都拒绝错类型、额外字段、超长、控制字符和敏感内容，不回显', async () => {
  const valid = { title: '安全标题', message: '安全正文' };
  const invalid = [undefined, null, 'text', [], {}, { title: '标题' }, { message: '正文' },
    { ...valid, owner: '额外字段' }, { ...valid, title: ' ' + '字'.repeat(110) }, { ...valid, message: '🌎'.repeat(250) + ' ' }];
  for (const value of [1, null, true, [], {}, '', '　', '!!!', '\n文字', '文字\r', '\t文字', '文\u2028字', '文字\u2029',
    '文字\u0000', '文字\u202E', '文字\u2066', '\ud800文字', '文字\udfff', '　system: 私有', 'bearer ', 'API_KEY=abc',
    'abc'.repeat(11), '口令', '<tool>内容', '3/5', 'D:\\文件', 'abc%2Fdef', '%5cabc', '`代码`', 'https:例', 'data:例', 'mailto:例']) {
    invalid.push({ ...valid, title: value }, { ...valid, message: value });
  }
  const fixed = /^(?:通知参数只能包含 title 和 message 两个字符串|通知文案长度不符合要求|通知须使用单行纯文本|通知须包含文字、数字或表情|通知可能包含敏感内容或不支持的格式)$/u;
  for (const raw of invalid) {
    assert.equal(isNotification(raw), false);
    assert.throws(() => notifyTool.prepareArguments(raw), { message: fixed });
    await assert.rejects(notifyTool.execute('id', raw), { message: fixed });
  }
});
