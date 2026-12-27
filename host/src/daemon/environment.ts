import { execFileSync } from 'node:child_process';
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { parseHttpProxyUrl } from '../proxy-url.js';
import { defaultAirPaths } from './air-paths.js';
import { AirError } from './store-types.js';

export { prepareAirPaths, resolveAirPaths } from './air-paths.js';

const SDK_PACKAGE = '@earendil-works/pi-coding-agent';
export const SDK_VERSION = '1.10.0';
/** launchd 服务不继承终端环境，PATH 只包含系统标准目录。 */
export const SERVICE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const FALLBACK_PATH = SERVICE_PATH;
const CONFIG_LIMIT = 16 * 1024;
const AUTH_LIMIT = 2 * 1024 * 1024;
// macOS 的系统 Git 可能经 Xcode 命令行工具分发，冷启动比直接执行 shell 慢。
const GIT_PROBE_TIMEOUT_MS = 5_000;
const MANUAL_ENV = new Set(['PATH', 'NODE_EXTRA_CA_CERTS']);
const INHERITED_PROXY_ENV = /^(?:https?_proxy|all_proxy|no_proxy|node_use_env_proxy)$/i;
const hostSettings = z.strictObject({
  relay: z.strictObject({ httpProxy: z.string().optional() }).optional(),
});

export type WorkerEnvironmentConfig = Record<string, string>;

const SDK_ENV_OVERRIDES = [
  'PI_CODING_AGENT_SESSION_DIR', 'PI_PACKAGE_DIR', 'PI_MANAGED_INSTALL_ROOT', 'PI_SELF_UPDATE_COMMAND',
  'NODE_OPTIONS', 'NODE_PATH',
] as const;

/** 给 SDK 与子进程绑定 Air profile，不让继承变量改写 SDK 装配或会话目录。 */
export function sdkEnvironment(input: NodeJS.ProcessEnv, agentDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...input, PI_CODING_AGENT_DIR: agentDir };
  for (const key of SDK_ENV_OVERRIDES) delete env[key];
  for (const key of Object.keys(env)) if (key.startsWith('PI_DECK_')) delete env[key];
  return env;
}

function readJson(path: string, maxBytes: number, requirePrivate: boolean, code: string, missingOk = false): unknown {
  let file: number;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (missingOk && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new AirError(code);
  }
  try {
    const stats = fstatSync(file);
    if (!stats.isFile() || stats.size > maxBytes) throw new AirError(code);
    if (requirePrivate && ((stats.mode & 0o7777) !== 0o600 || stats.uid !== process.getuid?.() || stats.nlink !== 1)) {
      throw new AirError(code);
    }
    try { return JSON.parse(readFileSync(file, 'utf8')); } catch { throw new AirError(code); }
  } finally { closeSync(file); }
}

export function readRelayProxy(root: string): URL | undefined {
  const code = 'invalid_host_settings';
  const value = readJson(join(root, 'settings.json'), CONFIG_LIMIT, true, code, true);
  if (value === undefined) return undefined;
  const parsed = hostSettings.safeParse(value);
  if (!parsed.success) throw new AirError(code);
  const rawProxy = parsed.data.relay?.httpProxy;
  if (rawProxy === undefined) return undefined;
  const proxy = parseHttpProxyUrl(rawProxy);
  if (!proxy) throw new AirError(code);
  return proxy;
}

function parseWorkerEnvironment(value: unknown): WorkerEnvironmentConfig {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new AirError('invalid_worker_env');
  const config: WorkerEnvironmentConfig = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!MANUAL_ENV.has(key) || typeof entry !== 'string' || entry.length === 0 || entry.includes('\0')) throw new AirError('invalid_worker_env');
    config[key] = entry;
  }
  return config;
}

/** 显式 worker-env 文件与 root/worker-env.json 使用同一白名单和私有文件约束。 */
export function readWorkerEnvironmentFile(path: string): WorkerEnvironmentConfig {
  return parseWorkerEnvironment(readJson(path, CONFIG_LIMIT, true, 'invalid_worker_env'));
}

export function readInstalledWorkerEnvironment(root: string): WorkerEnvironmentConfig | undefined {
  const value = readJson(join(root, 'worker-env.json'), CONFIG_LIMIT, true, 'invalid_worker_env', true);
  return value === undefined ? undefined : parseWorkerEnvironment(value);
}

function applyWorkerEnvironment(env: NodeJS.ProcessEnv, config: WorkerEnvironmentConfig | undefined): NodeJS.ProcessEnv {
  if (!config) return env;
  for (const [key, value] of Object.entries(config)) env[key] = value;
  return env;
}

export function workerEnvironment(root: string, agentDir: string): NodeJS.ProcessEnv {
  const env = sdkEnvironment({ ...process.env, PATH: process.env.PATH || FALLBACK_PATH,
    PI_AIR_DATA_ROOT: root, PI_AIR_ATTACHMENT_ROOT: join(root, 'attachments') }, agentDir);
  // 模型代理只从当前 Pi profile 读取，不继承前台终端的代理或绕行规则。
  for (const key of Object.keys(env)) {
    if (INHERITED_PROXY_ENV.test(key)) delete env[key];
  }
  return applyWorkerEnvironment(env, readInstalledWorkerEnvironment(root));
}

/**
 * launchd 等价环境：不读取终端环境，只使用账户 HOME、标准 PATH 和已校验的 worker-env。
 * 隔离 root 的 HOME 指向数据根，避免把真实账户主目录当成运行时 HOME。
 */
export function launchEnvironmentFor(accountHome: string, root: string): NodeJS.ProcessEnv {
  const home = realpathSync.native(accountHome);
  const env: NodeJS.ProcessEnv = {
    HOME: resolve(root) === defaultAirPaths(home).root ? home : resolve(root),
    PATH: SERVICE_PATH,
  };
  return applyWorkerEnvironment(env, readInstalledWorkerEnvironment(root));
}

export function launchEnvironment(root: string): NodeJS.ProcessEnv {
  return launchEnvironmentFor(userInfo().homedir, root);
}

export function doctor(root: string, agentDir: string) {
  const env = launchEnvironment(root);
  const node = /^24\.(\d+)\./.exec(process.versions.node);
  const node_ok = node !== null && Number(node[1]) >= 20;
  let node_path_ok = false;
  try {
    const executable = realpathSync(process.execPath);
    const stats = lstatSync(executable);
    node_path_ok = isAbsolute(process.execPath) && stats.isFile() && (stats.mode & 0o111) !== 0;
  } catch { /* 只报告可验证的当前解释器。 */ }
  let sdk_ok = false;
  try {
    const entry = fileURLToPath(import.meta.resolve(SDK_PACKAGE));
    const sdk = readJson(join(dirname(dirname(entry)), 'package.json'), CONFIG_LIMIT, false, 'unsafe_config') as { name?: unknown; version?: unknown };
    sdk_ok = sdk.name === SDK_PACKAGE && sdk.version === SDK_VERSION;
  } catch { /* 不打印模块解析路径。 */ }
  let git_ok = false;
  try { execFileSync('git', ['--version'], { env, timeout: GIT_PROBE_TIMEOUT_MS, stdio: 'ignore' }); git_ok = true; } catch { /* launchd 等价最小环境可能缺工具。 */ }
  let sh_ok = false;
  try { execFileSync('sh', ['-c', 'exit 0'], { env, timeout: 2_000, stdio: 'ignore' }); sh_ok = true; } catch { /* 只报告布尔值。 */ }
  let auth_file_configured = false;
  try {
    const auth = readJson(join(agentDir, 'auth.json'), AUTH_LIMIT, true, 'unsafe_config', true) as Record<string, { type?: string; key?: string; access?: string; refresh?: string }> | undefined;
    auth_file_configured = auth !== undefined && Object.values(auth).some((entry) =>
      entry?.type === 'api_key' ? typeof entry.key === 'string' && entry.key.length > 0 :
        entry?.type === 'oauth' && typeof entry.access === 'string' && typeof entry.refresh === 'string');
  } catch { /* 仅报告本机可读配置，不实际联网验证凭据。 */ }
  return { identity_ok: true, node_ok, node_path_ok, sdk_ok, git_ok, sh_ok, auth_file_configured };
}
