import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { classifyCheckout } from '../lib/verify-changes.mjs';

const roadmap = 'docs/ROADMAP.md';
const backlog = 'docs/BACKLOG.md';
const active = 'docs/plans/active/方案 A.md';
const completed = 'docs/plans/completed/方案 A.md';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'deck-verify-changes.'));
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

test('push: only ordinary planning documents qualify, including both sides of a rename', (t) => {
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
  f.expectPush('code', 'moved out of the allowlist');
  f.move('README.md', active);
  f.expectPush('code', 'moved into the allowlist');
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

test('push: mixed changes and non-allowlisted paths remain code, even with unusual names', (t) => {
  const f = fixture(t);
  for (const path of [
    'docs/reference/protocol/fixtures/v2/fixture.json',
    'host/src/example.ts',
    'docs/ARCHITECTURE.md',
    'docs/plans/active/nested/example.md',
    'docs/plans/active/.md',
    'docs/plans/active/not\na-plan.md',
    'docs/plans/completed/tab\there.md',
    'docs/plans/active/plan.md\n',
    'docs/plans/completed/plan.md.txt',
  ]) {
    f.write(roadmap, path);
    f.write(path);
    f.expectPush('code', path);
  }
});

test('push: executable bits and symlinks on either side disqualify planning documents', (t) => {
  const f = fixture(t);
  f.write(roadmap);
  chmodSync(f.file(roadmap), 0o755);
  f.expectPush('code', 'new executable');
  chmodSync(f.file(roadmap), 0o644);
  f.expectPush('code', 'mode-only change');
  rmSync(f.file(roadmap));
  symlinkSync('BACKLOG.md', f.file(roadmap));
  f.expectPush('code', 'ordinary file replaced by a symlink');
  rmSync(f.file(roadmap));
  f.expectPush('code', 'deleted symlink');
});

test('protected paths override code, including renames into and out of planning documents', (t) => {
  const f = fixture(t);
  f.write(roadmap);
  f.expectPush('docs');
  for (const path of [
    'host/package.json',
    '.github/scripts/install.sh',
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

test('unexpected checkout, push ancestry or malformed event identifiers require full verification', (t) => {
  const f = fixture(t);
  f.write(roadmap);
  const base = f.commit();
  f.write(backlog);
  const sha = f.commit();
  for (const event of [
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
