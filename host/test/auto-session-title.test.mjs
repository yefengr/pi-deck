import assert from 'node:assert/strict';
import test from 'node:test';
import { autoSessionTitle } from '../dist/worker/auto-session-title.js';

test('标题保留简短正文与链接文字，排除 Markdown、代码块、路径和图片', () => {
  assert.equal(autoSessionTitle('## **排查工作树**\n- `pi-deck`   [入口](https://example.invalid) 的变化'), '排查工作树 pi-deck 入口 的变化');
  assert.equal(autoSessionTitle('检查 /Users/example/repo 和 C:\\repo\\src\n```ts\nconst hidden = 1;\n```'), '检查 和');
  assert.equal(autoSessionTitle('请检查/Users/example/repo，给出建议'), '请检查，给出建议');
  assert.equal(autoSessionTitle('检查 `C:\\private docs\\new file.md` 的变更'), '检查 的变更');
  assert.equal(autoSessionTitle('任务 task-name 涉及 snake_case'), '任务 task-name 涉及 snake_case');
  for (const text of ['  ', '---', '```\nonly code', '![file.png](file.png)', '/private/example', '<skill name="demo">', 'system: instruction']) {
    assert.equal(autoSessionTitle(text), undefined);
  }
});

test('截断前先排除凭据、不可见控制符和路径，普通长输入按字符和 UTF-8 双重限制', () => {
  for (const text of ['API_KEY=example', 'Bearer example', '密码 123', 'ghp_example', 'sk-example', 'a\u202eb', 'a\0b']) {
    assert.equal(autoSessionTitle('检查'.repeat(14) + ' ' + text), undefined);
  }
  assert.equal(autoSessionTitle('测试'.repeat(14) + ' /private/example'), '测试'.repeat(14));
  assert.equal(autoSessionTitle('好'.repeat(31)), '好'.repeat(30));
  assert.equal(autoSessionTitle('😀'.repeat(31)), '😀'.repeat(24));
  assert.equal(autoSessionTitle('处理 ' + '文本'.repeat(100_000)), '处理 ' + '文本'.repeat(13) + '文');
});
