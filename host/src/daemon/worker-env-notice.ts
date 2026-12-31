import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readSync, realpathSync, writeSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join, relative } from 'node:path';

export const LEGACY_WORKER_ENV = 'worker-env.json';
export const LEGACY_WORKER_ENV_MARKER = '.worker-env-notified';
const LEGACY_WORKER_ENV_LIMIT = 16 * 1024;
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const LEGACY_PATH_SUFFIX = `:${SYSTEM_PATH}:/opt/homebrew/bin:/usr/local/bin`;
const LEGACY_WORKER_ENV_NOTICE = 'Pi Air 已保留 worker-env.json，但不再用它配置 Worker。请核对登录 Shell 导出的 PATH。'
  + '依赖私有 CA 的模型连接可能失效：登录 Shell 的 NODE_EXTRA_CA_CERTS 可供后续 Node 子进程使用，'
  + '但不会改变已启动 Worker 的 TLS 信任。请核对模型连接和证书信任设置，不要关闭证书校验。';

// 两种安装包独立运行，提示与 scripts/lib/release-host.mjs 中的判定保持一致。
function privateLegacyFile(info: Stats | undefined, uid: number | undefined): info is Stats {
  return Boolean(info?.isFile() && info.uid === uid && info.nlink === 1 && (info.mode & 0o7777) === 0o600);
}

function readLegacyWorkerEnvironment(path: string, uid: number | undefined): string | undefined {
  const listed = lstatSync(path, { throwIfNoEntry: false });
  if (!privateLegacyFile(listed, uid) || listed.size > LEGACY_WORKER_ENV_LIMIT) return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!privateLegacyFile(info, uid) || info.dev !== listed.dev || info.ino !== listed.ino || info.size > LEGACY_WORKER_ENV_LIMIT) return;
    const bytes = Buffer.allocUnsafe(LEGACY_WORKER_ENV_LIMIT + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) return bytes.toString('utf8', 0, length);
      length += count;
    }
  } finally { closeSync(fd); }
}

function originalNvmNode(bin: string, home: string, uid: number | undefined): boolean {
  const nvm = join(home, '.nvm');
  const version = /^v24\.(\d+)\.\d+\/bin$/u.exec(relative(join(nvm, 'versions/node'), bin));
  if (!version || Number(version[1]) < 20) return false;
  try {
    for (const dir of [nvm, join(nvm, 'versions'), join(nvm, 'versions/node'), dirname(bin), bin]) {
      const info = lstatSync(dir);
      if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o022) !== 0) return false;
    }
    const node = join(bin, 'node');
    const info = lstatSync(node);
    return info.isFile() && info.uid === uid && info.nlink === 1 && (info.mode & 0o022) === 0 &&
      (info.mode & 0o111) !== 0 && realpathSync.native(node) === node;
  } catch { return false; }
}

function originalWorkerEnvironment(text: string, root: string, home: string, uid: number | undefined): boolean {
  // JSON.parse 会合并重复键；只有确实只含一对字符串的对象才可能是原模板。
  const match = /^[ \t\r\n]*\{[ \t\r\n]*("(?:[^"\\]|\\.)*")[ \t\r\n]*:[ \t\r\n]*("(?:[^"\\]|\\.)*")[ \t\r\n]*\}[ \t\r\n]*$/u.exec(text);
  if (!match || match[0] !== text) return false;
  let path: string;
  try {
    if (JSON.parse(match[1]) !== 'PATH') return false;
    path = JSON.parse(match[2]);
  } catch { return false; }
  if (path === SYSTEM_PATH) return true;
  if (root !== join(home, '.pi-air/host') || !path.endsWith(LEGACY_PATH_SUFFIX)) return false;
  const bin = path.slice(0, -LEGACY_PATH_SUFFIX.length);
  return bin === join(dirname(root), 'app/runtime/bin') || originalNvmNode(bin, home, uid);
}

/** 仅由成功的交互式 CLI 入口调用。警告写入 stderr，不改变 JSON 回包。 */
export function warnLegacyWorkerEnvironment(root: string): void {
  try {
    const uid = process.getuid?.();
    const dir = lstatSync(root);
    if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o7777) !== 0o700 || realpathSync.native(root) !== root) return;
    const marker = join(root, LEGACY_WORKER_ENV_MARKER);
    const noted = lstatSync(marker, { throwIfNoEntry: false });
    if (privateLegacyFile(noted, uid) && noted.size === 0) return;
    const text = readLegacyWorkerEnvironment(join(root, LEGACY_WORKER_ENV), uid);
    if (text === undefined || originalWorkerEnvironment(text, root, userInfo().homedir, uid)) return;
    const bytes = Buffer.from(`${LEGACY_WORKER_ENV_NOTICE}\n`);
    if (writeSync(process.stderr.fd, bytes) !== bytes.length) return;
    const fd = openSync(marker, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { fchmodSync(fd, 0o600); } finally { closeSync(fd); }
  } catch { /* 本机提示和去重均不得影响已核验的启动或注册结果。 */ }
}
