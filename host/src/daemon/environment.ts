import { execFileSync } from 'node:child_process';
import { constants, closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeckError } from './store.js';

const SDK_PACKAGE = '@earendil-works/pi-coding-agent';
export const SDK_VERSION = '1.7.0';
const FALLBACK_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const CONFIG_LIMIT = 16 * 1024;
const AUTH_LIMIT = 2 * 1024 * 1024;
const MANUAL_ENV = new Set(['PATH', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS']);

export function agentDirectory(): string {
  return resolve(process.env.PI_DECK_AGENT_DIR ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent'));
}

function readJson(path: string, maxBytes: number, requirePrivate: boolean): unknown {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = fstatSync(file);
    if (!stats.isFile() || stats.size > maxBytes || (requirePrivate && ((stats.mode & 0o7777) !== 0o600 || stats.uid !== process.getuid?.()))) throw new DeckError('unsafe_config');
    return JSON.parse(readFileSync(file, 'utf8'));
  } finally { closeSync(file); }
}

export function workerEnvironment(root: string, agentDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: process.env.PATH || FALLBACK_PATH, PI_CODING_AGENT_DIR: agentDir,
    PI_DECK_DATA_ROOT: root, PI_DECK_ATTACHMENT_ROOT: join(root, 'attachments') };
  // Worker 从明确的 Node 可执行文件启动，不继承会偷偷修改 SDK 装配的运行参数。
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  let config: unknown;
  try { config = readJson(join(root, 'worker-env.json'), CONFIG_LIMIT, true); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return env;
    throw new DeckError('invalid_worker_env');
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) throw new DeckError('invalid_worker_env');
  for (const [key, value] of Object.entries(config)) {
    if (!MANUAL_ENV.has(key) || typeof value !== 'string' || value.length === 0 || value.includes('\0')) throw new DeckError('invalid_worker_env');
    env[key] = value;
  }
  return env;
}

export function doctor(root: string, agentDir: string) {
  const env = workerEnvironment(root, agentDir);
  const node = /^24\.(\d+)\./.exec(process.versions.node);
  const node_ok = node !== null && Number(node[1]) >= 20;
  let sdk_ok = false;
  try {
    const entry = fileURLToPath(import.meta.resolve(SDK_PACKAGE));
    const sdk = readJson(join(dirname(dirname(entry)), 'package.json'), CONFIG_LIMIT, false) as { name?: unknown; version?: unknown };
    sdk_ok = sdk.name === SDK_PACKAGE && sdk.version === SDK_VERSION;
  } catch { /* 不打印模块解析路径。 */ }
  let git_ok = false;
  try { execFileSync('git', ['--version'], { env, timeout: 2_000, stdio: 'ignore' }); git_ok = true; } catch { /* launchd 等价最小环境可能缺工具。 */ }
  let auth_file_configured = false;
  try {
    const auth = readJson(join(agentDir, 'auth.json'), AUTH_LIMIT, false) as Record<string, { type?: string; key?: string; access?: string; refresh?: string }>;
    auth_file_configured = Object.values(auth).some((entry) =>
      entry?.type === 'api_key' ? typeof entry.key === 'string' && entry.key.length > 0 :
        entry?.type === 'oauth' && typeof entry.access === 'string' && typeof entry.refresh === 'string');
  } catch { /* 仅报告本机可读配置，不实际联网验证凭据。 */ }
  return { identity_ok: true, node_ok, sdk_ok, git_ok, auth_file_configured };
}
