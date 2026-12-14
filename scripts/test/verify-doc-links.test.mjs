import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../lib/verify-doc-links.mjs', import.meta.url));

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'deck-doc-links.'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd, env });
  git('init', '-q', '-b', 'main');
  mkdirSync(join(cwd, 'docs'));
  const write = (file, text) => writeFileSync(join(cwd, file), text);
  function check() {
    const result = spawnSync(process.execPath, [cli], { cwd, env, encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    return result;
  }
  function commit() {
    git('add', '-A');
    git('commit', '-qm', 'fixture');
  }
  return { cwd, write, commit, check };
}

test('离线核对相对路径、图片、引用和中英文标题，忽略外链与代码示例', t => {
  const f = fixture(t);
  f.write('README.md', [
    '[目录](docs/) [指南](docs/A%20B.MD#中文-api) [重复标题](<docs/A B.MD#中文-api-1>)',
    '![图](docs/scene.png "说明") [外链](https://example.invalid/not-here)',
    '[引用][id]', '[id]: docs/A%20B.MD',
    '`[代码](missing.md)`', '~~~md', '[示例](missing.md)', '~~~',
  ].join('\n'));
  f.write('docs/A B.MD', '## 中文 `API`\n## 中文 API\n[本页](#中文-api) [上级](../README.md)');
  f.write('docs/scene.png', 'asset');
  f.commit();
  const result = f.check();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /2 份文档，7 个仓库相对链接/);
});

test('检查整个提交，不能用未跟踪文件或工作区修改掩盖改名后的断链', t => {
  const f = fixture(t);
  f.write('docs/readme.md', '[文档](../README.md#section)');
  f.write('README.md', '# Section');
  f.commit();
  renameSync(join(f.cwd, 'README.md'), join(f.cwd, 'NEW.md'));
  f.commit();
  f.write('README.md', '# Section');
  f.write('docs/readme.md', '[文档](../NEW.md#section)');
  const result = f.check();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /docs\/readme.md":1 目标不存在/);
});

test('标题缺失、路径逃逸与无效 URL 编码均失败，不跟随符号链接读取 Markdown', t => {
  const f = fixture(t);
  f.write('README.md', '# Intro\n[本页](#gone)\n[越界](../README.md)\n[编码](x%ZZ.md)');
  symlinkSync('not-present.md', join(f.cwd, 'symlink.md'));
  f.commit();
  const result = f.check();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /:2 标题不存在/);
  assert.match(result.stderr, /:3 目标不存在/);
  assert.match(result.stderr, /:4 URL 编码无效/);
  assert.match(result.stdout, /1 份文档，3 个仓库相对链接，3 个错误/);
});
