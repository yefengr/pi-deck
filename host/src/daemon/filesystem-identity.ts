import { execFileSync } from 'node:child_process';
import { lstatSync, type BigIntStats } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

import { DeckError, VOLUME_UUID_PATTERN, type PersistentIdentity } from './store-types.js';

export type VolumeLookup = (absolutePath: string) => string | undefined;

type EntryKind = 'directory' | 'file';

const NATIVE_LOOKUP_TIMEOUT_MS = 2_000;
const NATIVE_LOOKUP_MAX_BYTES = 128 * 1024;
const DF_ROW = /^(\/dev\/(disk[0-9]+(?:s[0-9]+)*))[ \t]+[0-9]+[ \t]+[0-9]+[ \t]+-?[0-9]+[ \t]+-?[0-9]+%[ \t]+(\/[^\r\n]*)$/;

function runNative(deadline: number, command: string, args: string[], input?: string): string {
  const timeout = Math.floor(deadline - performance.now());
  if (timeout <= 0) throw new Error('volume_lookup_timeout');
  return execFileSync(command, args, {
    encoding: 'utf8',
    env: { LC_ALL: 'C' },
    input,
    killSignal: 'SIGKILL',
    maxBuffer: NATIVE_LOOKUP_MAX_BYTES,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout,
  });
}

function findMacVolume(absolutePath: string): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  const deadline = performance.now() + NATIVE_LOOKUP_TIMEOUT_MS;
  // df 按实际挂载点解析路径，包括 /Users 等 APFS firmlink；不靠路径前缀推断卷。
  const output = runNative(deadline, '/bin/df', ['-P', absolutePath]);
  const rows = output.split('\n');
  if (rows.length !== 3 || !rows[0].startsWith('Filesystem ') || rows[2] !== '') return undefined;
  const match = DF_ROW.exec(rows[1]);
  if (!match) return undefined;
  const [, deviceNode, deviceIdentifier, mountPoint] = match;

  const plist = runNative(deadline, '/usr/sbin/diskutil', ['info', '-plist', deviceNode]);
  const json = runNative(deadline, '/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', '-'], plist);
  const decoded: unknown = JSON.parse(json);
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) return undefined;
  const info = decoded as Record<string, unknown>;
  // 设备别名或挂载点不一致时，不采用 diskutil 返回的 UUID。
  if (info.FilesystemType !== 'apfs' || info.DeviceNode !== deviceNode ||
      info.DeviceIdentifier !== deviceIdentifier || info.MountPoint !== mountPoint) return undefined;
  return typeof info.VolumeUUID === 'string' ? info.VolumeUUID : undefined;
}

function readVolume(findVolume: VolumeLookup, target: string): string | undefined {
  try {
    const uuid = findVolume(target)?.toLowerCase();
    return uuid && VOLUME_UUID_PATTERN.test(uuid) ? uuid : undefined;
  } catch {
    // 工具不可用、超时或输出不可解析时，不产生稳定身份，也不暴露系统错误。
    return undefined;
  }
}

function checkedStat(target: string, runtimeIdentity: string, kind: EntryKind, code: string): BigIntStats {
  let stat: BigIntStats;
  try {
    stat = lstatSync(target, { bigint: true });
  } catch {
    throw new DeckError(code);
  }
  if (stat.isSymbolicLink() || (kind === 'directory' ? !stat.isDirectory() : !stat.isFile()) ||
      `${stat.dev}:${stat.ino}` !== runtimeIdentity) throw new DeckError(code);
  return stat;
}

export class PersistentIdentities {
  constructor(private readonly findVolume: VolumeLookup = findMacVolume) {}

  /** 仅用于一次同步核验批次；同设备复用卷核验，逐文件/目录的 inode 与出生时间仍独立核对。 */
  withVolumeCache(): PersistentIdentities {
    const volumes = new Map<bigint, string>();
    return new PersistentIdentities((target) => {
      const { dev } = lstatSync(target, { bigint: true });
      const cached = volumes.get(dev);
      if (cached !== undefined) return cached;
      const volume = readVolume(this.findVolume, target);
      // 不缓存失败，避免一个无权限目录让同卷其余已登记项目永久失效。
      if (volume !== undefined) volumes.set(dev, volume);
      return volume;
    });
  }

  read(target: string, runtimeIdentity: string, kind: EntryKind, code: string): PersistentIdentity | undefined {
    // 不允许末尾斜杠或 “/.” 让 lstat 解析掉末端的符号链接。
    if (!isAbsolute(target) || resolve(target) !== target) throw new DeckError(code);
    const before = checkedStat(target, runtimeIdentity, kind, code);
    const volumeUuid = readVolume(this.findVolume, target);
    const after = checkedStat(target, runtimeIdentity, kind, code);
    if (before.birthtimeNs !== after.birthtimeNs) throw new DeckError(code);
    if (volumeUuid === undefined || after.birthtimeNs <= 0n) return undefined;
    return { volumeUuid, ino: String(after.ino), birthtimeNs: String(after.birthtimeNs) };
  }
}

export function samePersistentIdentity(a: PersistentIdentity | undefined, b: PersistentIdentity | undefined): boolean {
  return a !== undefined && b !== undefined &&
    a.volumeUuid === b.volumeUuid && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}
