import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { SYSTEM_PATH } from './air-mac.mjs';
import { CLI, NODE } from './channel-mac-format.mjs';
import { appDigest } from './channel-smoke-package.mjs';
import { checkRoot, directory, info, need, regular, syncPath, writeAtomic } from './channel-transaction-files.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const UNRESOLVED = '安装冒烟归属或清理未确认，请人工核对私有标记、测试副本与测试服务';
const LOCKED = '安装冒烟互斥已占用或归属不明';
const FAILED = '隔离 Host 命令失败';
const NOT_LOADED = 113;
const identity = st => [st.dev, st.ino];
const same = (a, b) => isDeepStrictEqual(a, b);

export function macSmokeRuntime() {
  need(process.platform === 'darwin' && process.getuid() > 0, '安装冒烟须在普通用户的 Mac 图形登录会话中进行');
  return {
    accountHome: realpathSync.native(userInfo().homedir),
    print(target) {
      return spawnSync('/bin/launchctl', ['print', target], {
        stdio: 'ignore', env: { PATH: SYSTEM_PATH }, timeout: 5_000,
      }).status;
    },
    run(node, args, options) { return spawnSync(node, args, options); },
  };
}

function privateFile(path, max) {
  const st = regular(path, max);
  need((st.mode & 0o7777) === 0o600 && realpathSync.native(path) === path, UNRESOLVED);
  return st;
}

// SQLite 只持进程互斥，退出时由系统释放；不能用这个锁推断上次派生的 CLI 已退出。
async function exclusive(proofDir, use) {
  const { DatabaseSync } = await import('node:sqlite');
  mkdirSync(proofDir, { recursive: true, mode: 0o700 });
  checkRoot(proofDir);
  const parent = identity(directory(proofDir, 0o700));
  const path = join(proofDir, 'smoke.lock');
  if (!info(path)) writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
  const lock = identity(privateFile(path, 0));
  const check = () => {
    checkRoot(proofDir);
    need(same(parent, identity(directory(proofDir, 0o700))) && same(lock, identity(privateFile(path, 0))) &&
      ['-journal', '-wal', '-shm'].every(ext => !info(path + ext)), LOCKED);
  };
  check();
  const db = new DatabaseSync(path, { timeout: 0 });
  try {
    // 不保存业务数据，避免异常退出留下磁盘 journal 阻碍下一轮正常核账。
    try { db.exec('PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE'); } catch { throw new Error(LOCKED); }
    const assertLocked = () => { check(); need(db.isTransaction, LOCKED); };
    assertLocked();
    const result = await use(journal(join(proofDir, 'smoke.json'), assertLocked));
    assertLocked();
    return result;
  } finally { db.close(); }
}

function journal(file, assertLocked) {
  function read() {
    assertLocked();
    if (!info(file)) return undefined;
    privateFile(file, 16 * 1024);
    return readFileSync(file, 'utf8');
  }
  function check(expected) {
    need(read() === JSON.stringify(expected), UNRESOLVED);
  }
  return {
    read, check,
    replace(expected, next) {
      check(expected);
      writeAtomic(file, JSON.stringify(next));
      check(next);
    },
    clear(expected) {
      check(expected);
      unlinkSync(file);
      syncPath(dirname(file));
    },
  };
}

// 只使用 UUID 重算路径，不接受标记提供的 HOME、目录或 label 作为命令参数。
function scopeFor(runtime, uuid) {
  need(typeof uuid === 'string' && UUID.test(uuid), UNRESOLVED);
  const uid = process.getuid();
  const label = `com.pi-air.host.test-${uuid}`;
  const agents = join(runtime.accountHome, 'Library/LaunchAgents');
  const root = join(realpathSync.native('/tmp'), `air-smoke-${uuid}`);
  const product = join(root, 'product');
  const store = join(product, 'host');
  need(Buffer.byteLength(join(store, 'air.sock')) < 104, UNRESOLVED);
  return { uuid, uid, label, root, product, store, app: join(product, 'app'), agent: join(product, 'agent'),
    home: join(root, 'home'), plist: join(agents, `${label}.plist`), serviceLock: join(agents, `.${label}.lock`) };
}

function owner(path) {
  checkRoot(path);
  return identity(directory(path, 0o700));
}

function directories(scope) {
  return [scope.root, scope.home, scope.product, scope.store, scope.agent, scope.app].map(owner);
}

function serviceFiles(runtime, scope) {
  const agents = dirname(scope.plist);
  for (const dir of [runtime.accountHome, dirname(agents), agents]) {
    if (dir !== runtime.accountHome && !info(dir)) continue;
    directory(dir);
    need(realpathSync.native(dir) === dir, UNRESOLVED);
  }
  need(!info(scope.serviceLock), UNRESOLVED);
  if (!info(scope.plist)) return false;
  privateFile(scope.plist, 64 * 1024);
  // CLI 还会逐字校验 plist、路径和加载作业归属。这里先排除同名的非受管服务。
  need(readFileSync(scope.plist, 'utf8').includes('<string>--managed-manifest</string>'), UNRESOLVED);
  return true;
}

function assertAbsent(runtime, scope) {
  const domain = `gui/${scope.uid}`;
  need(!serviceFiles(runtime, scope) && runtime.print(domain) === 0 &&
    runtime.print(`${domain}/${scope.label}`) === NOT_LOADED, UNRESOLVED);
}

function cli(runtime, scope, args) {
  const { home, app, store, agent } = scope;
  return runtime.run(join(app, NODE), ['--no-warnings', join(app, CLI), ...args, '--data-dir', store, '--agent-dir', agent], {
    cwd: home, env: { HOME: home, TMPDIR: home, PATH: SYSTEM_PATH, LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', maxBuffer: 64 * 1024, timeout: 90_000,
  });
}

function output(result) {
  need(!result.error && result.status === 0 && !result.signal, FAILED);
  return JSON.parse(result.stdout);
}

function service(runtime, ledger, record) {
  const { scope, ids, digest } = record;
  function check() {
    ledger.check(record);
    need(same(directories(scope), ids) && appDigest(scope.app) === digest, UNRESOLVED);
    const installed = serviceFiles(runtime, scope);
    ledger.check(record);
    return installed;
  }
  function change(verb, ...extra) {
    const installed = check();
    if (verb === 'install') assertAbsent(runtime, scope);
    else need(installed, UNRESOLVED);
    const pending = { ...record, inFlight: verb };
    ledger.replace(record, pending);
    const result = cli(runtime, scope, ['service', verb, '--label', scope.label, ...extra]);
    // 强杀、超时或无退出码都保留 inFlight；即使互斥重新可得也不得猜测孤儿进程状态。
    need(!result.error && !result.signal && Number.isInteger(result.status), UNRESOLVED);
    ledger.replace(pending, record);
    return output(result);
  }
  function status() {
    const installed = check();
    const state = output(cli(runtime, scope, ['service', 'status', '--label', scope.label]));
    need(state.installed === installed && typeof state.loaded === 'boolean' && (installed || !state.loaded), UNRESOLVED);
    return state;
  }
  return {
    start() {
      need(change('install', '--managed-manifest', join(scope.app, 'manifest.json')).installed === true, FAILED);
      need(change('start').loaded === true, FAILED);
    },
    hostStatus() {
      need(check(), UNRESOLVED);
      return output(cli(runtime, scope, ['status']));
    },
    cleanup() {
      if (status().installed) {
        need(change('stop').loaded === false && change('uninstall').installed === false, UNRESOLVED);
      }
      const final = status();
      need(!final.installed && !final.loaded, UNRESOLVED);
      assertAbsent(runtime, scope);
      need(!check(), UNRESOLVED);
      rmSync(scope.root, { recursive: true });
      syncPath(dirname(scope.root));
      ledger.clear(record);
    },
  };
}

function recover(runtime, ledger) {
  const text = ledger.read();
  if (text === undefined) return;
  const old = JSON.parse(text);
  const scope = scopeFor(runtime, old.scope.uuid);
  const record = { scope, ids: old.ids, digest: old.digest };
  // 额外字段（含 inFlight）、过期路径或残缺标记均不允许执行旧副本。
  ledger.check(record);
  service(runtime, ledger, record).cleanup();
}

export function withSmokeService(proofDir, runtime, prepare, inspect) {
  return exclusive(proofDir, async ledger => {
    recover(runtime, ledger);
    const scope = scopeFor(runtime, randomUUID());
    assertAbsent(runtime, scope);
    mkdirSync(scope.root, { mode: 0o700 });
    const root = owner(scope.root);
    let managed = false;
    try {
      for (const path of [scope.home, scope.product, scope.store, scope.agent]) mkdirSync(path, { mode: 0o700 });
      const digest = await prepare(scope);
      const record = { scope, ids: directories(scope), digest };
      need(appDigest(scope.app) === digest && output(cli(runtime, scope, ['init'])).initialized === true, FAILED);
      assertAbsent(runtime, scope);
      const instance = service(runtime, ledger, record);
      ledger.replace(undefined, record);
      managed = true;
      try {
        instance.start();
        await inspect(scope, instance.hostStatus);
      } finally { instance.cleanup(); }
    } finally {
      if (!managed) {
        ledger.check(undefined);
        need(same(owner(scope.root), root), UNRESOLVED);
        rmSync(scope.root, { recursive: true });
      }
    }
  });
}
