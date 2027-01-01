import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { classifyCheckout, classifyDiff, classifyRange, localPrMode } from '../lib/verify-changes.mjs';

const roadmap = 'docs/ROADMAP.md';
const backlog = 'docs/BACKLOG.md';
const active = 'docs/plans/active/方案 A.md';
const completed = 'docs/plans/completed/方案 A.md';
const style = 'pwa/src/app/pwa-theme.css';
const layout = 'pwa/src/lib/pwa/media-layout.ts';
const reader = 'pwa/src/components/pwa/media-reader.tsx';
const layoutTest = 'pwa/src/lib/pwa/media-layout.node.test.ts';
const scenes = 'docs/assets/pwa-scenes/';
const index = `${scenes}README.md`;
const screenshot = `${scenes}readers/desktop-media-folded.png`;
const sceneIndex = '| 媒体组 | [桌面](readers/desktop-media-folded.png) | — |\n';

function raw(path, status = 'M', modes = '100644 100644') {
  const oldOid = (status === 'A' ? '0' : '1').repeat(40);
  const newOid = (status === 'D' ? '0' : '2').repeat(40);
  return `:${modes} ${oldOid} ${newOid} ${status}\0${path}\0`;
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'air-verify-changes.'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'gitconfig-global'),
    GIT_AUTHOR_NAME: 'Verify Test',
    GIT_AUTHOR_EMAIL: 'verify@example.invalid',
    GIT_COMMITTER_NAME: 'Verify Test',
    GIT_COMMITTER_EMAIL: 'verify@example.invalid',
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  const file = (path) => join(repo, path);
  function write(path, content = path) {
    mkdirSync(dirname(file(path)), { recursive: true });
    writeFileSync(file(path), content);
  }
  function move(from, to) {
    mkdirSync(dirname(file(to)), { recursive: true });
    renameSync(file(from), file(to));
  }
  function commit() {
    git('add', '-A');
    git('commit', '--allow-empty', '-qm', 'test');
    return git('rev-parse', 'HEAD');
  }
  git('init', '-q', '-b', 'main');
  const initial = commit();
  let before = initial;
  function expectPush(expected, message) {
    const sha = commit();
    assert.equal(classifyCheckout({ sha, base: before }, repo), expected, message);
    before = sha;
  }
  return { repo, file, git, write, move, initial, commit, expectPush };
}

test('push: ordinary Markdown anywhere qualifies, checking both sides of a rename', (t) => {
  const f = fixture(t);
  f.write(roadmap);
  f.write(backlog);
  f.write(active);
  f.expectPush('docs');
  f.write(roadmap, 'updated');
  rmSync(f.file(backlog));
  f.move(active, completed);
  f.expectPush('docs');
  f.expectPush('full', 'empty diff');
  f.move(completed, 'README.md');
  f.write('host/README.md');
  f.write('docs/DESIGN.md');
  f.write('docs/ARCHITECTURE.md');
  f.write('docs/DEPLOYMENT.md');
  f.write('nested/another/中文.MD');
  f.write('AGENTS.md');
  f.expectPush('docs');
  f.move('README.md', 'old.txt');
  f.expectPush('full', 'renamed to non-Markdown');
  f.move('old.txt', active);
  f.expectPush('full', 'renamed from non-Markdown');
});

test('PR: verify ordered parents and compare the merge result to base in a depth-two checkout', (t) => {
  const f = fixture(t);
  f.git('switch', '-qc', 'topic');
  f.write(active);
  const head = f.commit();
  f.git('switch', '-q', 'main');
  f.write('host/src/example.ts');
  const base = f.commit();
  f.git('merge', '--no-ff', '-qm', 'merge topic', 'topic');
  const sha = f.git('rev-parse', 'HEAD');
  f.write('.git/shallow', `${base}\n${head}\n`);
  f.write('host/package.json');
  f.git('add', 'host/package.json');
  assert.equal(classifyCheckout({ sha, base, head }, f.repo), 'docs');
  assert.equal(classifyCheckout({ sha, base }, f.repo), 'full');
  assert.equal(classifyCheckout({ sha, base: head, head: base }, f.repo), 'full');
  assert.equal(classifyCheckout({ sha, base, head: f.initial }, f.repo), 'full');
  assert.equal(f.git('diff', '--cached', '--name-only'), 'host/package.json');
});

test('push: mixed changes, fixtures and unusual paths require full verification', (t) => {
  const f = fixture(t);
  for (const path of [
    'docs/reference/protocol/fixtures/v2/fixture.json',
    'host/src/example.ts',
    'docs/reference/protocol/fixtures/v2/message.md',
    'docs/assets/pwa-scenes/session.png',
    'scripts/release.sh',
    'package.json',
    'docs/invalid\npath/README.md',
    'docs/plans/active/.md',
    'docs/plans/active/not\na-plan.md',
    'docs/plans/completed/tab\there.md',
    'docs/plans/active/plan.md\n',
    'docs/plans/completed/plan.md.txt',
  ]) {
    f.write(roadmap, path);
    f.write(path);
    f.expectPush('full', path);
  }
});

test('push: executable bits and symlinks on either side disqualify Markdown documents', (t) => {
  const f = fixture(t);
  f.write(roadmap);
  chmodSync(f.file(roadmap), 0o755);
  f.expectPush('full', 'new executable');
  chmodSync(f.file(roadmap), 0o644);
  f.expectPush('full', 'mode-only change');
  rmSync(f.file(roadmap));
  symlinkSync('BACKLOG.md', f.file(roadmap));
  f.expectPush('full', 'ordinary file replaced by a symlink');
  rmSync(f.file(roadmap));
  f.expectPush('full', 'deleted symlink');
});

test('代码、发布和验证配置改名到文档或从文档改名时都不能豁免', (t) => {
  const f = fixture(t);
  f.write(roadmap);
  f.expectPush('docs');
  for (const path of [
    'host/package.json',
    '.github/scripts/install.sh',
    '.github/workflows/verify.yml',
    '.github/workflows/notes.md',
    'scripts/verify-macos.sh',
    'scripts/lib/verify-doc-links.mjs',
    'scripts/lib/verify-plan.mjs',
    'scripts/test/verify-changes.test.mjs',
  ]) {
    f.move(roadmap, path);
    f.write('README.md', path);
    f.expectPush('full', `to ${path}`);
    f.move(path, roadmap);
    f.expectPush('full', `from ${path}`);
  }
});

test('普通样式、文案、展示模块、阅读器及其直接测试可混合 Quick', () => {
  assert.equal(classifyDiff([
    style, 'pwa/src/components/pwa/copy-button.css', 'pwa/src/lib/i18n/messages/zh.ts',
    'pwa/src/lib/i18n/messages.node.test.ts', 'pwa/src/lib/ui/icon-metrics.ts',
    'pwa/src/lib/ui/reader-width.ts', 'pwa/src/lib/ui/motion.ts', 'pwa/src/components/pwa/markdown-table.tsx',
    'pwa/src/components/pwa/copy-button.tsx', layout, reader, layoutTest,
    'pwa/src/components/pwa/media-reader.browser.test.tsx', screenshot, roadmap,
  ].map(path => raw(path)).join(''), sceneIndex), 'quick');
  assert.equal(classifyDiff(raw(screenshot), sceneIndex), 'quick');
  assert.equal(classifyDiff(raw(screenshot)), 'full');
});

test('普通表不覆盖未知文件、运行时、发布和验证规则；风险项不受顺序影响', () => {
  for (const path of [
    'pwa/src/app/unknown.css', 'pwa/src/components/pwa/unrelated.node.test.ts',
    'pwa/src/lib/ui/appearance.ts', 'pwa/src/app/sw.ts', 'pwa/src/app/air-push.ts',
    'pwa/src/lib/pwa/message-submission.ts', 'pwa/src/lib/pwa/safe-display.ts', 'pwa/src/lib/pwa/db.ts',
    'pwa/src/provider-manager/dialog.tsx', 'pwa/src/lib/pi-air/peer-channel.ts',
    'pwa/public/logo.svg', 'pwa/src/test/screenshots/scene-manifest.ts', 'pwa/src/app/pwa-style-guard.node.test.ts',
    'packages/protocol/src/session.ts', 'host/src/example.ts', 'relay/src/example.ts', 'pnpm-lock.yaml',
    'scripts/channel-release.mjs', 'scripts/lib/verify-changes.mjs', 'scripts/lib/verify-ordinary.mjs',
    '.github/workflows/verify.yml', 'docs/reference/protocol/fixtures/fixture.md',
  ]) {
    const ordinary = raw(layout) + raw(reader);
    assert.equal(classifyDiff(ordinary + raw(path)), 'full', path);
    assert.equal(classifyDiff(raw(path) + ordinary), 'full', path);
  }
});

test('随包手册仍可单独按 docs 合并，不能随业务变更走 Quick', () => {
  const manuals = ['host/README.md', 'host/docs/files.md', 'scripts/channel-install.md', 'scripts/air-mac-install.md'];
  for (const path of manuals) {
    assert.equal(classifyDiff(raw(path)), 'docs', path);
    assert.equal(classifyDiff(raw(path) + raw(style)), 'full', path);
    assert.equal(classifyDiff(raw(style) + raw(path)), 'full', path);
  }
  assert.equal(classifyDiff(raw(style) + raw('pwa/public/notes.md')), 'full');
});

test('普通文件和登记截图只接受正常修改，拒绝异常 raw、删测和模式变化', () => {
  for (const path of [layoutTest, screenshot]) {
    for (const change of [raw(path, 'A', '000000 100644'), raw(path, 'D', '100644 000000'),
      raw(path, 'M', '100644 100755'), raw(path, 'M', '100755 100644'), raw(path, 'T', '100644 120000')]) {
      assert.equal(classifyDiff(raw(style) + change, sceneIndex), 'full', JSON.stringify(change));
    }
  }
  for (const diff of [null, '', raw(style).slice(0, -1), raw(style) + 'trailing\0', raw('', 'M'),
    raw(style, 'R100').slice(0, -1) + `\0${reader}\0`]) {
    assert.equal(classifyDiff(diff), 'full', JSON.stringify(diff));
  }
  assert.equal(classifyDiff(raw(style), null), 'full');
  assert.equal(classifyDiff(raw(screenshot), '[外部](https://example.invalid/readers/desktop-media-folded.png)'), 'full');
  assert.equal(classifyDiff(raw(`${scenes}other/desktop-media-folded.png`), sceneIndex), 'full');
});

test('按基线树的索引放行已登记复拍，候选和工作区不能补登记或掩盖改名', t => {
  const f = fixture(t);
  const other = `${scenes}readers/desktop-other.png`;
  const newIndex = `${sceneIndex}[另一张](readers/desktop-other.png)\n`;
  f.write(index, sceneIndex);
  f.write(screenshot);
  f.write(other);
  f.write(style);
  const base = f.commit();
  f.write(style, 'ordinary update');
  f.write(screenshot, 'new capture');
  const quick = f.commit();
  f.write(index, newIndex);
  assert.equal(classifyCheckout({ sha: quick, base }, f.repo), 'quick');
  assert.equal(classifyRange(f.repo, base, quick), 'quick');
  const remote = 'refs/remotes/origin/main';
  f.git('update-ref', remote, base);
  assert.equal(localPrMode(quick, f.repo), 'pr', '保持本机定向模式契约');

  f.write(other, 'not registered at base');
  const candidate = f.commit();
  assert.equal(classifyRange(f.repo, base, candidate), 'full');
  assert.equal(classifyCheckout({ sha: candidate, base: quick }, f.repo), 'full');
  f.move(screenshot, `${scenes}readers/mobile-media-folded.png`);
  const renamed = f.commit();
  assert.equal(classifyCheckout({ sha: renamed, base: candidate }, f.repo), 'full');
  assert.equal(classifyRange(f.repo, 'HEAD^', renamed), 'full');
  assert.equal(classifyRange(f.file('missing'), base, quick), 'full');
});

test('本机按整个分支分流，基线缺失、空差异和浅检出不豁免', t => {
  const f = fixture(t);
  const remote = 'refs/remotes/origin/main';
  f.write('host/README.md');
  const doc = f.commit();
  assert.equal(localPrMode(doc, f.repo), 'pr');
  f.git('update-ref', remote, f.initial);
  assert.equal(localPrMode(f.initial, f.repo), 'pr');
  assert.equal(localPrMode(doc, f.repo), 'docs');
  f.write('host/src/example.ts');
  f.commit();
  f.write('README.md');
  const mixed = f.commit();
  assert.equal(localPrMode(mixed, f.repo), 'pr');
  f.git('update-ref', remote, f.git('rev-parse', 'HEAD^'));
  assert.equal(localPrMode(mixed, f.repo), 'docs');
  f.write('.git/shallow', `${f.initial}\n`);
  assert.equal(localPrMode(mixed, f.repo), 'pr');
});

test('unexpected checkout, push ancestry or malformed event identifiers require full verification', (t) => {
  const f = fixture(t);
  f.write(roadmap);
  const base = f.commit();
  f.write(backlog);
  const sha = f.commit();
  for (const event of [
    null,
    undefined,
    { sha: base, base: f.initial },
    { sha, base: f.initial },
    { sha, base, head: f.initial },
    { sha, base, head: null },
    { sha, base, head: '' },
    { sha, base: '0'.repeat(40) },
    { sha: sha.slice(0, 7), base },
    { sha, base: base.toUpperCase() },
    { sha: [sha], base },
    { sha, base: 'HEAD^' },
  ]) {
    assert.equal(classifyCheckout(event, f.repo), 'full', JSON.stringify(event));
  }
  assert.equal(classifyCheckout({ sha, base }, f.file('missing')), 'full');
});
