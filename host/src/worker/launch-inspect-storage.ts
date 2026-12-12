import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { findPackageJSON } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { CreateModelRuntimeOptions, ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { ThinkingLevel } from '@pi-deck/protocol/session';
import type { Sdk } from './runtime.js';

type Credentials = NonNullable<CreateModelRuntimeOptions['credentials']>;
type ModelsStore = NonNullable<CreateModelRuntimeOptions['modelsStore']>;
type StoredModels = NonNullable<Awaited<ReturnType<ModelsStore['read']>>>;
type Model = NonNullable<ReturnType<ModelRuntime['getModel']>>;
type StorageResult<T> = { result: T; next?: string };
type AuthBackend = {
  withLock<T>(read: (current: string | undefined) => StorageResult<T>): T;
  withLockAsync<T>(read: (current: string | undefined) => Promise<StorageResult<T>>, options?: { signal?: AbortSignal }): Promise<T>;
};
export type ThinkingApi = {
  getSupportedThinkingLevels(model: Model): ThinkingLevel[];
  clampThinkingLevel(model: Model, level: ThinkingLevel): ThinkingLevel;
};

function readIfPresent(path: string): string | undefined {
  try { return readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function denyWrite(): never { throw new Error('read-only launch storage'); }

export function launchSettings(sdk: Sdk, cwd: string, agentDir: string) {
  const settings = {
    global: readIfPresent(join(agentDir, 'settings.json')),
    project: readIfPresent(join(cwd, '.pi', 'settings.json')),
  };
  return sdk.SettingsManager.fromStorage({
    withLock(scope, read) { if (read(settings[scope]) !== undefined) denyWrite(); },
  }, { projectTrusted: true });
}

function launchModelsStore(agentDir: string): ModelsStore {
  const content = readIfPresent(join(agentDir, 'models-store.json'));
  const snapshot = new Map<string, StoredModels>();
  if (content) {
    try {
      for (const [key, value] of Object.entries(JSON.parse(content.replace(/^\uFEFF/, '')) ?? {})) {
        if (value && typeof value === 'object') snapshot.set(key, value as StoredModels);
      }
    } catch { /* 损坏的可选模型缓存不应阻断模型目录。 */ }
  }
  return {
    async read(provider, options) { options?.signal?.throwIfAborted(); return structuredClone(snapshot.get(provider)); },
    async write() { denyWrite(); },
    async delete() { denyWrite(); },
  };
}

function authSnapshot(agentDir: string): string | undefined {
  const content = readIfPresent(join(agentDir, 'auth.json'));
  if (!content) return undefined;
  try {
    const parsed = JSON.parse(content.replace(/^\uFEFF/, '')) as Record<string, { type?: string; key?: unknown } | null>;
    // 只过滤未插值的命令；普通 key、环境变量和转义仍由 SDK 解析。
    return JSON.stringify(Object.fromEntries(Object.entries(parsed).filter(([, value]) =>
      !(value?.type === 'api_key' && typeof value.key === 'string' && value.key.startsWith('!')))));
  } catch { return undefined; }
}

async function launchCredentials(agentDir: string, sdkEntry: string): Promise<Credentials> {
  // 锁定的 SDK 1.10.0 不公开这一存储构造器；在内存后端复用其凭据格式与变量插值。
  const { AuthStorage } = await import(new URL('./core/auth-storage.js', sdkEntry).href) as {
    AuthStorage: { fromStorage(backend: AuthBackend): Credentials };
  };
  const snapshot = authSnapshot(agentDir);
  const checked = <T>({ result, next }: StorageResult<T>): T => next === undefined ? result : denyWrite();
  return AuthStorage.fromStorage({
    withLock: (read) => checked(read(snapshot)),
    async withLockAsync(read, options) {
      options?.signal?.throwIfAborted();
      return checked(await read(snapshot));
    },
  });
}

function skipLegacyNpmProbe(sdk: Sdk): void {
  // 1.10.0 在 offline 缺包判断前探测历史全局 npm；仅在冷查询进程内切断这一回退。
  const manager = sdk.DefaultPackageManager.prototype as unknown as { getLegacyGlobalNpmInstallPath?: () => string | undefined };
  if (typeof manager.getLegacyGlobalNpmInstallPath !== 'function') throw new Error('unsupported SDK package resolver');
  manager.getLegacyGlobalNpmInstallPath = () => undefined;
}

export async function launchSdkStorage(sdk: Sdk, agentDir: string) {
  const sdkEntry = import.meta.resolve('@earendil-works/pi-coding-agent');
  // 用 SDK 自身解析到的 pi-ai，不依赖包管理器是否把传递依赖提升到 Host。
  const piAi = findPackageJSON('@earendil-works/pi-ai', sdkEntry);
  if (!piAi) throw new Error('missing SDK model library');
  skipLegacyNpmProbe(sdk);
  const [credentials, thinking] = await Promise.all([
    launchCredentials(agentDir, sdkEntry),
    import(pathToFileURL(join(dirname(piAi), 'dist', 'index.js')).href) as Promise<ThinkingApi>,
  ]);
  return { credentials, modelsStore: launchModelsStore(agentDir), thinking };
}
