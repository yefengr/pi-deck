// 仅由 Mac 用户在独立终端交互执行；不负责激活站点。
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import * as hostRelease from './lib/release-host.mjs';
import { AIR_RELAY, copyArchive, detectInstall, installContext, installFirst, macRuntime, must,
  prepareMac, rcNumber, withInstallLock } from './lib/air-mac.mjs';

export { prepareMac };
const BUNDLE_ERROR = '安装包清单、版本、目录内容或 SHA-256 不符；请核对外部 ZIP 摘要并重新解压';
const TOP_FILES = ['README.md', 'install.command', 'install-air.mjs', 'manifest.json'];
const LIB_FILES = ['air-mac.mjs', 'release-host.mjs'];
const BUNDLE = dirname(fileURLToPath(import.meta.url));
const { HostReleaseError } = hostRelease;

function openRegular(path, consume) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    must(info.isFile() && info.nlink === 1, BUNDLE_ERROR);
    return consume(fd, info);
  } finally { closeSync(fd); }
}

function checksum(path) {
  return openRegular(path, (fd) => {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let size;
    while ((size = readSync(fd, buffer, 0, buffer.length, null)) !== 0) hash.update(buffer.subarray(0, size));
    return hash.digest('hex');
  });
}

function exactFiles(dir, files, directories = []) {
  const expected = new Set([...files, ...directories]);
  for (const name of readdirSync(dir)) {
    const info = lstatSync(join(dir, name));
    if (name === '.DS_Store' && info.isFile()) continue;
    must(expected.delete(name) && (directories.includes(name) ? info.isDirectory() : info.isFile() && info.nlink === 1), BUNDLE_ERROR);
  }
  must(expected.size === 0, BUNDLE_ERROR);
}

export function readBundle(dir) {
  try {
    must(isAbsolute(dir) && lstatSync(dir).isDirectory() && realpathSync.native(dir) === dir, BUNDLE_ERROR);
    const manifest = openRegular(join(dir, 'manifest.json'), (fd, info) => {
      must(info.size <= 4_096, BUNDLE_ERROR);
      return JSON.parse(readFileSync(fd, 'utf8'));
    });
    must(manifest && Object.keys(manifest).sort().join(',') === 'archive,digest,sha,version' &&
      rcNumber(manifest.version) >= 2 && typeof manifest.sha === 'string' && /^[0-9a-f]{40}$/.test(manifest.sha) &&
      manifest.archive === `pi-air-${manifest.version}.tgz` && typeof manifest.digest === 'string' && /^[0-9a-f]{64}$/.test(manifest.digest), BUNDLE_ERROR);
    exactFiles(dir, [...TOP_FILES, manifest.archive], ['lib']);
    exactFiles(join(dir, 'lib'), LIB_FILES);
    must(checksum(join(dir, manifest.archive)) === manifest.digest, BUNDLE_ERROR);
    return manifest;
  } catch { throw new HostReleaseError(BUNDLE_ERROR); }
}

function confirmInTerminal() {
  const reader = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const abort = new AbortController();
  reader.once('close', () => abort.abort());
  reader.on('SIGINT', () => reader.close());
  return {
    async ask(message) {
      try { return (await reader.question(`${message}\n请输入 yes 确认，其他输入取消：`, { signal: abort.signal })).trim() === 'yes'; }
      catch { return false; }
    },
    closed: () => abort.signal.aborted,
    close: () => reader.close(),
  };
}

export async function runInstaller(args, {
  dir = BUNDLE, runtime = macRuntime(), confirm, log = console.log, prepare = prepareMac,
  switchRcHost = hostRelease.switchRcHost,
} = {}) {
  must(args.length === 0, '请核对 ZIP 摘要后，从解压目录无参数执行 node install-air.mjs');
  const ctx = installContext(runtime);
  const { version, archive, digest } = readBundle(dir);
  return withInstallLock(ctx, async () => {
    const { mode, currentVersion } = await detectInstall(ctx);
    const upgrading = mode === 'upgrade';
    if (currentVersion === version) {
      log(`已安装 Pi Air ${version}，无需重复安装。`);
      return;
    }
    must(!upgrading || rcNumber(currentVersion) < rcNumber(version), '不允许降级到旧版 RC');
    must(!upgrading || typeof switchRcHost === 'function', '安装包缺少 RC 升级事务');
    log(upgrading ? `升级：Pi Air ${currentVersion} → ${version}。将先在线准备依赖，再正常停机；保留身份、授权、会话和工作树。`
      : `初装：Pi Air ${version}。将创建新身份并安装当前用户的常驻服务。`);
    const terminal = confirm ? undefined : confirmInTerminal();
    const ask = confirm ?? terminal.ask;
    let scratch;
    try {
      const initial = upgrading ? '请先退出 PWA，并确认所有终端已暂停新操作，任务、队列、后台操作和传输均已结束。\n旧服务停稳后不会自动重启；请勿使用 stop --all。是否开始准备并在核对空闲后正常停机？'
        : '请先从独立终端确认新版站点已激活并验活。是否确认站点就绪并开始安装？';
      if (await ask(initial) !== true) {
        log('已取消，未停机或更换现有安装。');
        return;
      }
      scratch = await mkdtemp(join(ctx.home, '.pi-air-install-'));
      const localArchive = join(scratch, archive);
      await copyArchive(join(dir, archive), localArchive);
      must(checksum(localArchive) === digest, BUNDLE_ERROR);
      const prepareIn = async folder => {
        must(!terminal?.closed(), '已取消准备');
        const result = await prepare({ folder, archive: localArchive, version, node: ctx.node });
        must(!terminal?.closed(), '已取消准备');
        return result;
      };
      if (upgrading) {
        await switchRcHost({ archive: localArchive, version, relay: AIR_RELAY, node: ctx.node, currentVersion, prepare: prepareIn,
          confirmOfflineWindow: async () => await ask('旧服务已停稳。所有参与的旧 Mac 停稳后，请在另一独立终端人工激活新版站点并验活。\n仅在确认新版站点就绪后继续换包。取消或失败不会自动启动旧服务。') === true });
        log('升级完成。请在配套升级完成后刷新 PWA。');
      } else {
        const prepared = await prepareIn(scratch);
        await installFirst(ctx, scratch, prepared);
        log('Pi Air 已启动并连上独立 Relay。请用 pi-air project add <项目绝对路径> 授权项目，再用 pi-air pair 配对。');
      }
    } finally {
      terminal?.close();
      if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  });
}

if (import.meta.main) {
  process.umask(0o077);
  runInstaller(process.argv.slice(2)).catch(error => {
    console.error(`安装未完成：${error instanceof HostReleaseError ? error.message : '无法确认安装环境或状态；请检查后再操作，不要重复安装'}`);
    process.exitCode = 1;
  });
}
