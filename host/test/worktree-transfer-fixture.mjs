import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersistentIdentities } from '../dist/daemon/filesystem-identity.js';
import { Store } from '../dist/daemon/store.js';
import { SlotJournal } from '../dist/daemon/supervisor-journal.js';
import { runWorktreeTool } from '../dist/daemon/worktree-delegation.js';
import { WorktreeService } from '../dist/daemon/worktree-service.js';

export const ownerId = Buffer.alloc(32, 19).toString('base64');
export const git = (home, cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
  env: { HOME: home, PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
}).trim();

export function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'air-transfer-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo', 'app');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(root, 'agent', 'sessions'), { recursive: true });
  git(root, join(root, 'repo'), 'init', '-q', '-b', 'main');
  git(root, cwd, 'config', 'user.name', 'fixture');
  git(root, cwd, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(cwd, 'first'), 'baseline');
  git(root, cwd, 'add', '.');
  git(root, cwd, 'commit', '-qm', 'initial');
  writeFileSync(join(cwd, 'first'), 'private draft');
  writeFileSync(join(cwd, 'second'), 'new file');
  const { dev, ino } = statSync(cwd, { bigint: true });
  const store = Store.init(join(root, 'host'));
  store.update(s => {
    s.aclRevision++;
    s.owners.push({ publicKey: ownerId, permissions: {} });
    s.projects.push({ project_id: randomUUID(), name: 'fixture', cwd, dev: String(dev), ino: String(ino) });
  });
  store.close();
  return root;
}

export function open(root, t) {
  const store = Store.open(join(root, 'host'));
  t?.after(() => store.close());
  const { project_id, cwd } = store.state.projects[0];
  const identities = new PersistentIdentities(() => undefined);
  const sessions = join(root, 'agent', 'sessions');
  const journal = new SlotJournal(store, sessions, identities);
  const service = new WorktreeService(store, journal, sessions, join(root, 'agent'), { HOME: root, PATH: process.env.PATH }, identities);
  const cancel = new AbortController();
  const actor = { ownerId, signal: cancel.signal, check: id => journal.checkProject(id) };
  const source = { actor, slot: { project_id }, starts: 0, deliveries: 0,
    async start() { source.starts++; return { session_id: randomUUID(), slot_id: randomUUID() }; },
    async deliver() { source.deliveries++; return true; },
  };
  const request = { action: 'create', name: 'review', mode: 'new-branch', task: 'review app/first', moveFiles: ['first', 'second'] };
  const call = (req = request, id = randomUUID()) => runWorktreeTool(service, {
    type: 'worktree_request', request: req, id, turnId: randomUUID(), model: {},
  }, source);
  const target = join(root, 'worktrees', 'review', 'app');
  const hook = text => {
    const dir = join(root, 'repo', '.pi', 'worktree');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'setup.sh');
    writeFileSync(file, `if [ "$1" = after-create ]; then cd "$HOME/worktrees/review" || exit 9; ${text}; fi\n`);
    request.setupHookBlobId = git(root, cwd, 'hash-object', '--no-filters', file);
  };
  return { root, store, service, actor, source, journal, request, call, cwd, target, hook, cancel,
    git: (...args) => git(root, ...args), transfers: join(store.root, 'worktree-transfers') };
}
