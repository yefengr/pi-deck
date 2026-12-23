import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { decodeControlResponse, encodeControlResponse } from '@pi-deck/protocol/control';
import { executeControl } from '../dist/daemon/control.js';
import { PersistentIdentities } from '../dist/daemon/filesystem-identity.js';
import { ProjectLaunchBindings } from '../dist/daemon/project-launch-bindings.js';
import { ProjectLaunchInspector } from '../dist/daemon/project-launch-inspect.js';
import { Store } from '../dist/daemon/store.js';
import { worktreeIdentity } from '../dist/daemon/worktree-git.js';
import { WorktreeService } from '../dist/daemon/worktree-service.js';

const OWNER = Buffer.alloc(32, 41).toString('base64');
const CREATED = '2026-01-01T00:00:00Z';
const SYSTEM_PATH = '/usr/bin:/bin';

function setup(t, customPath) {
  const home = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'deck-launch-preview-'));
  const cwd = join(home, 'project');
  const agentDir = join(home, 'pi', 'agent');
  const managed = join(home, 'pi', 'worktrees');
  for (const path of [cwd, agentDir, managed]) fs.mkdirSync(path, { recursive: true });
  const env = { HOME: home, PATH: SYSTEM_PATH, GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' };
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8' }).trim();
  const store = Store.init(join(home, 'deck'));
  const { dev, ino } = fs.statSync(cwd, { bigint: true });
  const project = { project_id: randomUUID(), name: 'Fixture', cwd, dev: String(dev), ino: String(ino) };
  store.update((draft) => {
    draft.projects.push(project);
    draft.owners.push({ publicKey: OWNER, permissions: {} });
    draft.aclRevision++;
  });
  const bindings = new ProjectLaunchBindings(store, new PersistentIdentities(() => undefined));
  let loads = 0;
  const previewEnv = customPath ? { ...env, PATH: join(home, 'bin') } : env;
  const inspector = new ProjectLaunchInspector({ bindings, agentDir, env: previewEnv,
    loadCatalog: async () => { loads++; return { models: [], commands: [], truncated: false }; } });
  const untouched = new Proxy({}, { get() { throw new Error('preview must not enter the session journal'); } });
  const worktrees = new WorktreeService(store, untouched, join(agentDir, 'sessions'), agentDir, previewEnv);
  const ctx = { store, supervisor: { worktrees }, agentDir, accepting: () => true,
    unavailableProjects: new Set(), projectLaunch: inspector };
  let requestId = 0;
  const inspect = async (worktree_id, options) => {
    const response = await executeControl(ctx, OWNER, { type: 'inspect_project_launch', control_version: 1,
      request_id: String(++requestId), channel_id: 'preview', project_id: project.project_id,
      ...(worktree_id ? { worktree_id } : {}), ...options,
    });
    return decodeControlResponse(encodeControlResponse(response));
  };
  t.after(async () => { await inspector.close(); bindings.close(); store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { home, cwd, managed, git, store, inspect, loads: () => loads };
}

test('启动目录缓存不缓存分支；主目录、受管工作树和 detached 各自核验', async (t) => {
  const f = setup(t);
  const { cwd, git } = f;
  assert.equal((await f.inspect()).result.branch, undefined, '非 Git');
  git(cwd, 'init', '-q', '-b', 'main');
  assert.equal((await f.inspect()).result.branch, undefined, '尚无有效 HEAD');
  git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture', '--allow-empty');
  assert.equal((await f.inspect()).result.branch, 'main');
  git(cwd, 'switch', '-qc', 'next');
  assert.equal((await f.inspect()).result.branch, 'next');
  const tree = (name, mode, project = cwd) => {
    const target = join(f.managed, name);
    git(project, 'worktree', 'add', '-q', ...mode, target);
    const marker = join(git(target, 'rev-parse', '--absolute-git-dir'), 'pi-worktree-manager.json');
    fs.writeFileSync(marker, JSON.stringify({ schemaVersion: 1, createdAt: CREATED }));
    return { target, marker, id: worktreeIdentity(target, CREATED) };
  };
  const topic = tree('topic', ['-b', 'tree-topic']);
  const detached = tree('detached', ['--detach']);
  assert.equal((await f.inspect(topic.id)).result.branch, 'tree-topic');
  assert.equal((await f.inspect(topic.id, { skip_branch: true })).result.branch, undefined, '仅校正配置不重读分支');
  assert.equal((await f.inspect(detached.id)).result.branch, 'detached');
  git(topic.target, 'switch', '-qc', 'tree-next');
  assert.equal((await f.inspect(topic.id)).result.branch, 'tree-next');
  fs.unlinkSync(topic.marker);
  assert.equal((await f.inspect(topic.id)).result.branch, undefined, '标记失效后不回落主工作区');
  assert.equal((await f.inspect('f'.repeat(64))).result.branch, undefined, '未知目标不回落主工作区');
  const other = join(f.home, 'other-project');
  fs.mkdirSync(other);
  git(other, 'init', '-q', '-b', 'other');
  git(other, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture', '--allow-empty');
  const foreign = tree('foreign', ['-b', 'other-topic'], other);
  assert.equal((await f.inspect(foreign.id)).result.branch, undefined, '同一受管根目录不授予其他仓库的工作树');
  assert.equal((await f.inspect()).result.branch, 'next');
  git(cwd, 'switch', '-q', '--detach');
  assert.equal((await f.inspect()).result.branch, 'detached');
  assert.equal(f.loads(), 1, '主目录和不同工作树复用同一份模型目录');
  f.store.update((draft) => { draft.owners = []; draft.aclRevision++; });
  assert.equal((await f.inspect(detached.id)).error.code, 'unauthorized');
});

test('慢 Git 无分支且会被终止，模型预览仍成功', { timeout: 3_000 }, async (t) => {
  const f = setup(t, true);
  const bin = join(f.home, 'bin');
  const pidFile = join(f.home, 'git.pid');
  fs.mkdirSync(bin);
  const fakeGit = join(bin, 'git');
  fs.writeFileSync(fakeGit, `#!/bin/sh\n[ "$1" = warm ] && exit 0\nprintf %s "$$" > "${pidFile}"\nexec /bin/sleep 2\n`, { mode: 0o700 });
  execFileSync(fakeGit, ['warm'], { env: { HOME: f.home, PATH: SYSTEM_PATH } });
  const response = await f.inspect();
  assert.equal(response.status, 'ok');
  assert.equal(response.result.branch, undefined);
  assert.equal(f.loads(), 1);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 0);
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let attempt = 0; attempt < 25 && alive(); attempt++) await delay(20);
  assert.equal(alive(), false, '超过预算的 Git 子进程已退出');
});
