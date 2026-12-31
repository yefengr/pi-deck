import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, watch } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { TransferGit } from '../dist/daemon/worktree-transfer-git.js';
import { WorktreeGit, worktreeGone, worktreeIdentity } from '../dist/daemon/worktree-git.js';

const signal = new AbortController().signal;
const createInput = (name) => ({ mode: 'new-branch', name, branch: `feature/${name}`, base_ref: 'HEAD' });
const failure = (code) => ({ name: 'AirError', code, message: code });

function identity(path) {
  const stat = lstatSync(path, { bigint: true });
  return { ino: String(stat.ino), dev: String(stat.dev), birthtimeNs: String(stat.birthtimeNs) };
}

function workspace(tree) {
  return { kind: 'worktree', root: tree.root, cwd: tree.root, worktreeId: tree.id, ...identity(tree.root) };
}

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'air git-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agentDir = join(home, 'profile', 'agent');
  const managed = join(dirname(agentDir), 'worktrees');
  const repo = join(home, 'main repo');
  const cwd = join(repo, 'subproject');
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], {
    env: { HOME: home, PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
  }).trim();
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Pi Air test');
  git(repo, 'config', 'user.email', 'air@example.invalid');
  git(repo, 'commit', '--allow-empty', '-m', 'init');
  const project = { cwd, project_id: randomUUID(), name: 'project', ...identity(cwd) };
  const env = { HOME: home, PATH: process.env.PATH, PI_CODING_AGENT_DIR: join(home, 'wrong', 'agent'),
    GIT_DIR: home, GIT_WORK_TREE: home, PRIVATE_TEST_VALUE: 'secret' };
  const api = new WorktreeGit(agentDir, env);
  const create = (input, abort = signal) => api.create(project, typeof input === 'string' ? createInput(input) : input, abort);
  const remove = async (tree, deleteBranch = false) => {
    const expected = await api.inspect(project, tree, deleteBranch);
    return api.remove(project, tree, expected, deleteBranch, signal);
  };
  const marker = (tree) => join(git(tree.root, 'rev-parse', '--absolute-git-dir'), 'pi-worktree-manager.json');
  return { api, env, project, repo, home, agentDir, managed, git, create, remove, marker };
}

test('移交预检：只接受主区授权子目录下未暂存的普通文件，拒绝越界、别名、信任入口及 Git 特殊状态', async t => {
  const { project, repo, env, git, managed } = await fixture(t);
  const { cwd } = project;
  const main = { kind: 'main', root: repo, cwd };
  const prepare = (paths, workspace = main) => TransferGit.prepare(env, signal, project, workspace, paths);
  const write = (name, text) => writeFile(join(cwd, name), text);
  await write('draft', 'new file');
  await write('tracked', 'tracked original');
  git(cwd, 'add', 'tracked');
  git(cwd, 'commit', '-qm', 'tracked');
  await write('.gitignore', 'ignored\n');
  await write('ignored', 'ignored');
  await write('.gitattributes', 'converted filter=custom\n');
  await write('converted', 'new file');
  await write('staged', 'local');
  git(cwd, 'add', 'staged');
  await symlink(join(cwd, 'draft'), join(cwd, 'link'));
  await mkdir(join(cwd, 'nested'));
  git(join(cwd, 'nested'), 'init', '-b', 'inner');
  await write('nested/file', 'inside');
  for (const paths of [['../outside'], [join(cwd, 'draft')], ['draft', 'draft'], ['draft', 'Draft'], ['a/../draft'],
    ['.git/config'], ['.pi/worktree/setup.sh'], ['.pi/extensions/a.ts'], ['AGENTS.override.md'], ['.agents/skills/foo/SKILL.md'],
    ['tracked'], ['ignored'], ['converted'], ['staged'], ['link'], ['nested/file'], ['nested'], ['missing']]) {
    await assert.rejects(prepare(paths), paths.join(','));
  }
  await assert.rejects(prepare(['draft'], { ...main, kind: 'worktree' }));
  await rename(join(cwd, 'tracked'), join(cwd, 'renamed'));
  await assert.rejects(prepare(['renamed']));
  await assert.rejects(prepare(['tracked']));
  assert.equal((await prepare(['draft'])).selected[0].source.relative, 'subproject/draft');
  assert.equal(existsSync(managed), false);
});

test('授权子目录只读查询不建目录；新分支工作树按真实状态复核，默认保留未合并分支', async (t) => {
  const { api, project, repo, managed, git, create, remove } = await fixture(t);
  assert.deepEqual(await api.list(project), { trees: [] });
  assert.equal(existsSync(managed), false);
  const tree = await create('alpha');
  assert.equal(tree.root, join(managed, 'alpha'));
  assert.match(tree.id, /^[a-f0-9]{64}$/);
  assert.equal(tree.id, worktreeIdentity(tree.root, tree.createdAt));
  assert.equal(tree.branch, 'feature/alpha');
  assert.deepEqual((await api.list(project)).trees, [tree]);
  await assert.rejects(create('alpha'), failure('worktree_conflict'));
  const expected = await api.inspect(project, tree, false);
  await writeFile(join(tree.root, 'untracked'), 'work');
  assert.equal((await api.list(project)).trees[0].dirty, true);
  await assert.rejects(api.remove(project, tree, expected, false, signal), failure('worktree_dirty'));
  await rm(join(tree.root, 'untracked'));
  git(repo, 'worktree', 'lock', tree.root);
  assert.equal((await api.list(project)).trees[0].locked, true);
  await assert.rejects(api.inspect(project, tree, false), failure('worktree_locked'));
  git(repo, 'worktree', 'unlock', tree.root);
  git(tree.root, 'commit', '--allow-empty', '-m', 'new revision');
  await assert.rejects(api.remove(project, tree, expected, false, signal), failure('worktree_conflict'));
  const [updated] = (await api.list(project)).trees;
  assert.equal(updated.id, tree.id);
  assert.notEqual(updated.head, tree.head);
  await assert.rejects(api.inspect(project, updated, true), failure('worktree_unsafe'));
  assert.equal(await remove(updated), 'preserved');
  assert.equal(git(repo, 'rev-parse', 'feature/alpha'), updated.head);
  assert.equal(existsSync(tree.root), false);
});

test('已有本地分支仅显式授权后安全删除；分离 HEAD 失去持久引用时拒绝清理', async (t) => {
  const { api, project, repo, git, create, remove } = await fixture(t);
  git(repo, 'branch', 'existing');
  const existing = await create({ mode: 'existing-branch', branch: 'existing', name: 'one' });
  assert.equal(await remove(existing, true), 'deleted');
  assert.equal(git(repo, 'branch', '--list', 'existing'), '');
  const tree = await create({ mode: 'detached', name: 'two', base_ref: existing.head });
  assert.equal(tree.branch, undefined);
  git(tree.root, 'commit', '--allow-empty', '-m', 'detached');
  const [changed] = (await api.list(project)).trees;
  await assert.rejects(api.inspect(project, changed, false), failure('worktree_unsafe'));
  git(repo, 'tag', 'saved', changed.head);
  assert.equal(await remove(changed), 'not-applicable');
});

test('审批绑定项目主工作区 setup 脚本实际字节；环境隔离，后置脚本失败保留现场', async (t) => {
  const { api, project, home, agentDir, repo, managed, git, create } = await fixture(t);
  const hook = join(repo, '.pi', 'worktree', 'setup.sh');
  await mkdir(dirname(hook), { recursive: true });
  await writeFile(hook, 'exit 1\n');
  const first = (await api.list(project)).hook;
  assert.equal(first, git(repo, 'hash-object', '--no-filters', hook));
  assert.equal(existsSync(managed), false);
  await assert.rejects(create('hook'), failure('worktree_setup_required'));
  await writeFile(hook, 'test -z "$PRIVATE_TEST_VALUE$GIT_DIR" || exit 9\nprintf "%s:%s\\n" "$PI_CODING_AGENT_DIR" "$1" >> "$HOME/ran"\n');
  await assert.rejects(create({ ...createInput('hook'), setup_hook_blob_id: first }), failure('worktree_setup_required'));
  assert.equal(existsSync(join(home, 'ran')), false);
  const id = (await api.list(project)).hook;
  await create({ ...createInput('hook'), setup_hook_blob_id: id });
  assert.equal(await readFile(join(home, 'ran'), 'utf8'), `${agentDir}:before-create\n${agentDir}:after-create\n`);
  await writeFile(hook, 'if [ "$1" = after-create ]; then echo "private $HOME" >&2; exit 7; fi\n');
  const approval = (await api.list(project)).hook;
  await assert.rejects(create({ ...createInput('retained'), setup_hook_blob_id: approval }), failure('worktree_setup_failed'));
  assert.ok((await api.list(project)).trees.some(({ name }) => name === 'retained'));
  await rm(hook);
  const outside = join(home, 'outside.sh');
  await writeFile(outside, 'touch "$HOME/unauthorized"');
  await symlink(outside, hook);
  assert.equal((await api.list(project)).hook, undefined);
  await assert.rejects(create({ ...createInput('escape'), setup_hook_blob_id: git(repo, 'hash-object', outside) }), failure('worktree_unsafe'));
  assert.equal(existsSync(join(home, 'unauthorized')), false);
});

test('外部移除需登记和目录双重证据；损坏标记、目录临时失联与无身份旧记录不推断删除', async (t) => {
  const { api, project, repo, home, managed, git, create, marker } = await fixture(t);
  const original = await create('again');
  const old = workspace(original);
  const expected = await api.inspect(project, original, false);
  const file = marker(original);
  const saved = await readFile(file);
  await writeFile(file, 'broken');
  assert.equal(worktreeGone(project, old), false);
  await assert.rejects(api.remove(project, original, expected, false, signal), failure('worktree_unavailable'));
  await writeFile(file, JSON.stringify({ schemaVersion: 1, createdAt: '2020-01-01T00:00:00Z' }));
  assert.equal(worktreeGone(project, old), false);
  await writeFile(file, saved);
  await rename(original.root, join(home, 'offline'));
  assert.equal(worktreeGone(project, old), false);
  await rename(join(home, 'offline'), original.root);
  git(repo, 'worktree', 'move', original.root, join(home, 'moved'));
  assert.equal(worktreeGone(project, old), false);
  git(repo, 'worktree', 'remove', join(home, 'moved'));
  assert.equal(worktreeGone(project, old), true);
  assert.equal(worktreeGone(project, { ...old, worktreeId: undefined }), false);
  await rename(managed, join(home, 'offline'));
  assert.equal(worktreeGone(project, old), false);
  await rename(join(home, 'offline'), managed);
  await rename(join(repo, '.git'), join(home, 'offline'));
  assert.equal(worktreeGone(project, old), false);
  await rename(join(home, 'offline'), join(repo, '.git'));
  const rebuilt = await create({ name: original.name, mode: 'existing-branch', branch: original.branch });
  assert.notEqual(rebuilt.id, original.id);
  assert.equal(worktreeGone(project, old), true);
  assert.equal(worktreeGone(project, workspace(rebuilt)), false);
  await assert.rejects(api.remove(project, original, expected, false, signal), failure('worktree_unavailable'));
  await writeFile(marker(rebuilt), '{}');
  assert.equal(worktreeGone(project, old), false);
  assert.equal(existsSync(rebuilt.root), true);
});

test('取消写入、项目身份不匹配及受管根目录改指其他路径均不执行 Git 变更', async (t) => {
  const { api, project, home, managed, create } = await fixture(t);
  await assert.rejects(create('cancelled', AbortSignal.abort()), failure('worktree_unavailable'));
  await assert.rejects(api.create({ ...project, ino: '0' }, createInput('other'), signal), failure('worktree_unavailable'));
  await symlink(home, managed);
  await assert.rejects(create('escape'), failure('worktree_unavailable'));
  assert.equal(existsSync(join(home, 'escape')), false);
  await rm(managed);
  const tree = await create('keep');
  const expected = await api.inspect(project, tree, false);
  await assert.rejects(api.remove(project, tree, expected, false, AbortSignal.abort()), failure('worktree_unavailable'));
  assert.equal(existsSync(tree.root), true);
});

test('执行 setup 时撤销授权会终止脚本，不再创建工作树', async (t) => {
  const { api, project, home, repo, managed, create } = await fixture(t);
  const hook = join(repo, '.pi', 'worktree', 'setup.sh');
  await mkdir(dirname(hook), { recursive: true });
  await writeFile(hook, 'touch "$HOME/started"\nsleep 30\n');
  const approval = (await api.list(project)).hook;
  const abort = new AbortController();
  const watcher = watch(home, () => { if (existsSync(join(home, 'started'))) abort.abort(); });
  t.after(() => watcher.close());
  const cancel = AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]);
  await assert.rejects(create({ ...createInput('cancel'), setup_hook_blob_id: approval }, cancel), failure('worktree_unavailable'));
  assert.equal(abort.signal.aborted, true);
  assert.equal(existsSync(join(managed, 'cancel')), false);
});

test('目录已移除但本地分支受锁保护时单独返回 failed', async (t) => {
  const { repo, git, create, remove } = await fixture(t);
  const tree = await create('blocked');
  await writeFile(join(repo, '.git', 'refs', 'heads', `${tree.branch}.lock`), '');
  assert.equal(await remove(tree, true), 'failed');
  assert.equal(existsSync(tree.root), false);
  assert.equal(git(repo, 'rev-parse', tree.branch), tree.head);
});

test('Git 移除命令成功但复核失败时不报告成功，也不继续删除分支', async (t) => {
  const { api, project, agentDir, env, repo, git, create, home } = await fixture(t);
  const tree = await create('uncertain');
  const expected = await api.inspect(project, tree, true);
  const bin = join(home, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'git'), `#!/bin/sh
PATH="\${PATH#*:}"
if [ "$3 $4" = 'worktree remove' ]; then
  git "$@" || exit $?
  touch "$HOME/removed"
  exit 0
fi
if [ "$3 $4" = 'worktree list' ] && [ -f "$HOME/removed" ]; then exit 1; fi
exec git "$@"
`, { mode: 0o700 });
  const flaky = new WorktreeGit(agentDir, { ...env, PATH: `${bin}:${env.PATH}` });
  await assert.rejects(flaky.remove(project, tree, expected, true, signal), failure('worktree_unavailable'));
  assert.equal(existsSync(tree.root), false);
  assert.equal(git(repo, 'rev-parse', tree.branch), tree.head);
});
