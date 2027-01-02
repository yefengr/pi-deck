import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ReleaseChannel } from '@pi-air/protocol/release';
import { MAC_LAUNCHER, verifyNativePackage } from './macos-native-package.js';
import { currentUid, readPrivateFile, resolveExistingRoot } from './store-files.js';
import { AirError } from './store-types.js';

const INVALID = 'invalid_managed_manifest';
const PRODUCTION_SITE = 'https://air.yefengr.cn';
const MAX_MANIFEST_BYTES = 2047;

export type ManagedManifest = {
  schema: 1;
  site: string;
  channel: ReleaseChannel;
  build: number;
  data: 2;
  arch: 'arm64' | 'x64';
  files: string;
};

type ManagedScope = { root: string; agentDir: string; home: string; isolated: boolean };

type StartupPaths = { execPath: string; cliPath: string; managedManifest: string };

// plist 归属只核对固定参数，不因只读查询或 stop 读取包内容。
export function managedPaths({ root, agentDir, home, isolated }: ManagedScope): StartupPaths & { launcherPath: string } {
  const product = isolated ? dirname(root) : join(home, '.pi-air');
  if (root !== join(product, 'host') || agentDir !== join(product, 'agent')) throw new AirError(INVALID);
  const app = join(product, 'app');
  return {
    execPath: join(app, 'runtime', 'bin', 'node'),
    cliPath: join(app, 'host', 'dist', 'packed', 'cli', 'main.js'),
    managedManifest: join(app, 'manifest.json'),
    launcherPath: join(app, MAC_LAUNCHER),
  };
}

function validSite(site: unknown, isolated: boolean): site is string {
  if (site === PRODUCTION_SITE) return true;
  if (!isolated || typeof site !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(site)) return false;
  return new URL(site).origin === site;
}

function parseManifest(bytes: Buffer, isolated: boolean): ManagedManifest {
  const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 7) throw new AirError(INVALID);
  const { schema, site, channel, build, data: format, arch, files } = data as Record<string, unknown>;
  if (schema !== 1 || !validSite(site, isolated) || (channel !== 'preview' && channel !== 'stable') ||
      typeof build !== 'number' || !Number.isSafeInteger(build) || build <= 0 || format !== 2 ||
      (arch !== 'arm64' && arch !== 'x64') || arch !== process.arch ||
      typeof files !== 'string' || !/^[a-f0-9]{64}$/.test(files)) throw new AirError(INVALID);
  return { schema, site, channel, build, data: format, arch, files };
}

function assertEntry(path: string, requiredMode: number): void {
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.uid !== currentUid() || entry.nlink !== 1 || (entry.mode & 0o7022) !== 0 ||
      (entry.mode & requiredMode) !== requiredMode || realpathSync.native(path) !== path) throw new AirError(INVALID);
}

/** 保持 CLI run 与隔离测试的路径校验；正式服务预检另校验新布局与实物。 */
export function readManagedManifest(scope: ManagedScope, startup: StartupPaths): ManagedManifest {
  try {
    const exact = managedPaths(scope);
    if (startup.managedManifest !== exact.managedManifest || startup.execPath !== exact.execPath || startup.cliPath !== exact.cliPath) {
      throw new AirError(INVALID);
    }
    const app = dirname(exact.managedManifest);
    resolveExistingRoot(dirname(app));
    resolveExistingRoot(app);
    assertEntry(exact.execPath, 0o500);
    assertEntry(exact.cliPath, 0o400);
    return parseManifest(readPrivateFile(app, 'manifest.json', MAX_MANIFEST_BYTES, INVALID, INVALID), scope.isolated);
  } catch { throw new AirError(INVALID); }
}

export function readNativeManagedManifest(scope: ManagedScope, startup: StartupPaths): ManagedManifest {
  if (scope.isolated) throw new AirError(INVALID);
  const manifest = readManagedManifest(scope, startup);
  try {
    verifyNativePackage(dirname(startup.managedManifest), manifest);
    return manifest;
  } catch { throw new AirError(INVALID); }
}
