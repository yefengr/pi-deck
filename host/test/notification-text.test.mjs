import assert from 'node:assert/strict';
import test from 'node:test';
import { notificationText } from '../dist/notification-text.js';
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
