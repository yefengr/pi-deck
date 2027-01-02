import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { SERVICE_PATH } from './environment.js';
import type { ManagedManifest } from './managed-manifest.js';
import { currentUid, readPrivateFile } from './store-files.js';
import { AirError } from './store-types.js';

const INVALID = 'invalid_managed_manifest';
const MAX_INDEX = 16 * 1024 * 1024;
const MAX_PACKAGE_JSON = 1024 * 1024;
const HASH_CHUNK_BYTES = 256 * 1024;
const MAX_TOOL_OUTPUT = 64 * 1024;
const SIGNATURE_TIMEOUT_MS = 15_000;
const MAX_BUNDLE_FILE = 8 * 1024 * 1024;
const NODE = 'runtime/bin/node';
const CLI = 'host/dist/packed/cli/main.js';
const HOST_PACKAGE = 'host/package.json';
const BUNDLE_ID = 'com.pi-air.host';
const EXECUTABLE = 'PiAirHost';
const BUNDLE = 'runtime/Pi Air Host.app';
const CONTENTS = `${BUNDLE}/Contents`;
export const MAC_LAUNCHER = `${CONTENTS}/MacOS/${EXECUTABLE}`;
const INFO = `${CONTENTS}/Info.plist`;
const ICON = `${CONTENTS}/Resources/PiAirHost.icns`;
const BUNDLE_DIRS = new Set([CONTENTS, `${CONTENTS}/MacOS`, `${CONTENTS}/Resources`, `${CONTENTS}/_CodeSignature`]);
const BUNDLE_FILES = new Map([
  [MAC_LAUNCHER, true], [INFO, false], [ICON, false],
  [`${CONTENTS}/_CodeSignature/CodeResources`, false],
]);
const REQUIRED = [NODE, CLI, HOST_PACKAGE, 'host/dist/packed/worker/main.js'];

function requireMatch(value: unknown): asserts value {
  if (!value) throw new AirError(INVALID);
}

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.uid === b.uid && a.nlink === b.nlink &&
    a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function checkedFile<T>(path: string, info: Stats, read: (fd: number) => T): T {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    requireMatch(sameFile(info, fstatSync(fd)));
    const value = read(fd);
    requireMatch(sameFile(info, fstatSync(fd)) && sameFile(info, lstatSync(path)));
    return value;
  } finally { closeSync(fd); }
}

function hashFile(fd: number, size: number): string {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, size + 1));
  let total = 0;
  for (;;) {
    const length = readSync(fd, buffer, 0, buffer.length, null);
    if (length === 0) break;
    total += length;
    requireMatch(total <= size);
    hash.update(buffer.subarray(0, length));
  }
  requireMatch(total === size);
  return hash.digest('hex');
}

function assertMachO(fd: number, arch: ManagedManifest['arch']): void {
  // 发布入口是单架构的 64 位 Mach-O 可执行文件；无需安装开发工具来检查。
  const header = Buffer.alloc(16);
  requireMatch(readSync(fd, header, 0, header.length, 0) === header.length && header.readUInt32LE(0) === 0xfeedfacf &&
    header.readUInt32LE(4) === (arch === 'arm64' ? 0x0100000c : 0x01000007) && header.readUInt32LE(12) === 2);
}

function parseJson(bytes: Buffer): unknown {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

type IndexRow = [name: string, executable: boolean, digest: string];

function collectIndex(app: string, manifest: ManagedManifest): IndexRow[] {
  const appStat = lstatSync(app);
  const uid = currentUid();
  const rows: IndexRow[] = [];
  const seen = new Set<string>();
  const bundleDirs = new Set<string>();
  function visit(parent: string): void {
    for (const name of readdirSync(join(app, parent))) {
      const rel = parent ? `${parent}/${name}` : name;
      const path = join(app, rel);
      const info = lstatSync(path);
      const insideBundle = rel.startsWith(`${BUNDLE}/`);
      requireMatch(info.uid === uid && info.dev === appStat.dev && realpathSync.native(path) === path &&
        !(info.mode & 0o7022) && !/[\\\p{Cc}\p{Cf}:]/u.test(name));
      const key = rel.normalize('NFC');
      const folded = key.toLowerCase();
      requireMatch(!seen.has(folded) && folded !== 'runtime/search');
      seen.add(folded);
      if (!insideBundle && info.isFile() && (name === '.DS_Store' || ['files.json', 'manifest.json'].includes(rel))) {
        requireMatch(info.nlink === 1);
        continue;
      }
      if (!parent) requireMatch(['runtime', 'host'].includes(name) && info.isDirectory());
      if (info.isDirectory()) {
        if (insideBundle) {
          requireMatch(BUNDLE_DIRS.has(rel));
          bundleDirs.add(rel);
        }
        visit(rel);
        continue;
      }
      const executable = (info.mode & 0o100) !== 0;
      requireMatch(info.isFile() && info.nlink === 1 && (info.mode & 0o7777) === (executable ? 0o700 : 0o600));
      if (insideBundle) requireMatch(BUNDLE_FILES.get(rel) === executable && info.size > 0 && info.size <= MAX_BUNDLE_FILE);
      const digest = checkedFile(path, info, fd => {
        if (rel === MAC_LAUNCHER) assertMachO(fd, manifest.arch);
        if (rel === ICON) {
          const header = Buffer.alloc(8);
          requireMatch(readSync(fd, header, 0, header.length, 0) === header.length &&
            header.toString('ascii', 0, 4) === 'icns' && header.readUInt32BE(4) === info.size);
        }
        if (rel === HOST_PACKAGE) {
          requireMatch(info.size <= MAX_PACKAGE_JSON);
          const bytes = readBoundedFromStart(fd, info.size);
          const pkg = parseJson(bytes);
          requireMatch(isRecord(pkg) && pkg.name === '@yefengr/pi-air' && pkg.piAirBuild === manifest.build &&
            pkg.piAirDataFormat === manifest.data);
          return createHash('sha256').update(bytes).digest('hex');
        }
        return hashFile(fd, info.size);
      });
      rows.push([key, executable, digest]);
    }
  }
  visit('');
  const files = new Set(rows.map(([name]) => name));
  requireMatch(REQUIRED.every(name => files.has(name)) && [...BUNDLE_FILES.keys()].every(name => files.has(name)) &&
    bundleDirs.size === BUNDLE_DIRS.size);
  return rows.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function readBoundedFromStart(fd: number, size: number): Buffer {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const count = readSync(fd, bytes, offset, size - offset, offset);
    requireMatch(count > 0);
    offset += count;
  }
  return bytes;
}

function runTool(path: string, args: string[]) {
  const result = spawnSync(path, args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: SERVICE_PATH, LC_ALL: 'C' },
    maxBuffer: MAX_TOOL_OUTPUT, timeout: SIGNATURE_TIMEOUT_MS, killSignal: 'SIGKILL',
  });
  requireMatch(!result.error && result.status === 0);
  return result;
}

function assertSignature(app: string): void {
  const info: unknown = JSON.parse(runTool('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(app, INFO)]).stdout);
  requireMatch(isRecord(info) && info.CFBundleIdentifier === BUNDLE_ID && info.CFBundleExecutable === EXECUTABLE &&
    info.CFBundlePackageType === 'APPL' && info.CFBundleName === 'Pi Air Host' && info.CFBundleDisplayName === 'Pi Air Host' &&
    info.CFBundleIconFile === 'PiAirHost.icns' && info.LSBackgroundOnly === true && info.LSMinimumSystemVersion === '13.5' &&
    typeof info.PiAirNativeInput === 'string' && /^[a-f0-9]{64}$/u.test(info.PiAirNativeInput));
  const bundle = join(app, BUNDLE);
  runTool('/usr/bin/codesign', ['--verify', '--strict', '--all-architectures', bundle]);
  runTool('/usr/bin/codesign', ['--verify', '--strict', '--all-architectures',
    '-R=anchor apple generic and identifier "node" and certificate leaf[subject.OU] = "HX7739G8FX"', join(app, NODE)]);
  const { stdout, stderr } = runTool('/usr/bin/codesign', ['--display', '--verbose=4', '--entitlements', '-', bundle]);
  const identifiers = [...stderr.matchAll(/^Identifier=(.+)$/gmu)];
  const flags = [...stderr.matchAll(/^CodeDirectory\b[^\r\n]* flags=0x10002\(adhoc,runtime\) /gmu)];
  // 与入口的检查一致：仅 ad-hoc 与 hardened runtime，不授予额外 entitlement。
  requireMatch(stdout === '' && identifiers.length === 1 && identifiers[0][1] === BUNDLE_ID && flags.length === 1 &&
    /^Signature=adhoc$/mu.test(stderr));
}

/** 只用于正式受管 install/start/migrate；查询与停服不读程序内容。 */
export function verifyNativePackage(app: string, manifest: ManagedManifest): void {
  const bytes = readPrivateFile(app, 'files.json', MAX_INDEX, INVALID, INVALID);
  requireMatch(createHash('sha256').update(bytes).digest('hex') === manifest.files);
  const index = parseJson(bytes);
  const { schema, site, build, data, arch } = manifest;
  requireMatch(isRecord(index) && Object.keys(index).length === 3 &&
    isDeepStrictEqual(index.core, { schema, site, build, data, arch, launcher: 'mac-app-v1' }) &&
    Array.isArray(index.app) && Array.isArray(index.installer));
  requireMatch(isDeepStrictEqual(index.app, collectIndex(app, manifest)));
  requireMatch(index.app.find(row => row[0] === NODE)?.[1] === true);
  assertSignature(app);
}
