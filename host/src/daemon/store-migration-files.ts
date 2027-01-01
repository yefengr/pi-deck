import * as fs from 'node:fs';
import { join } from 'node:path';
import { assertPrivateFile, fsyncDirectory, readPrivateFile } from './store-files.js';
import { AirError, PRIVATE_FILE_MODE, STATE_FILE, STATE_MAX_BYTES } from './store-types.js';

const INVALID = 'state_migration_invalid';

export function requireMigration(condition: unknown): asserts condition {
  if (!condition) throw new AirError(INVALID);
}

export type Image = { path: string; stat: fs.BigIntStats; bytes: Buffer };

function sameFile(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function assertUnchanged(image: Image, current: fs.BigIntStats): void {
  const { stat } = image;
  requireMigration(sameFile(stat, current) && stat.size === current.size && stat.ctimeNs === current.ctimeNs &&
    stat.mtimeNs === current.mtimeNs && stat.mode === current.mode && stat.uid === current.uid && current.nlink === 1n);
}

export function checkImages(...images: Image[]): void {
  for (const image of images) assertUnchanged(image, fs.lstatSync(image.path, { bigint: true }));
}

/** 私有文件读取仍走 Store 的拒跟链、单链接和上限检查；另固定路径对应的磁盘版本。 */
export function readImage(root: string, name: string, limit = STATE_MAX_BYTES): Image {
  const path = join(root, name);
  const stat = fs.lstatSync(path, { bigint: true });
  const bytes = readPrivateFile(root, name, limit, INVALID, INVALID);
  const image = { path, stat, bytes };
  checkImages(image);
  return image;
}

/** 上次可能在完整写入与 fsync 之间中断，不能从读得到内容推断已持久化。 */
export function syncExisting(root: string, image: Image): void {
  const fd = fs.openSync(image.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    assertUnchanged(image, fs.fstatSync(fd, { bigint: true }));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fsyncDirectory(root);
  checkImages(image);
}

/** 凭据和备份仅独占新建，不替换已有条目；中断留下的非完整证据必须原地保留。 */
export function createExclusive(root: string, name: string, bytes: Buffer): Image {
  const path = join(root, name);
  const fd = fs.openSync(path,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, PRIVATE_FILE_MODE);
  let written: fs.BigIntStats;
  try {
    fs.fchmodSync(fd, PRIVATE_FILE_MODE);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    assertPrivateFile(fs.fstatSync(fd), INVALID);
    written = fs.fstatSync(fd, { bigint: true });
  } finally {
    fs.closeSync(fd);
  }
  fsyncDirectory(root);
  const saved = readImage(root, name, bytes.length);
  requireMigration(sameFile(written, saved.stat) && saved.bytes.equals(bytes));
  return saved;
}

export function replaceState(root: string, original: Image, staged: Image): Image {
  checkImages(original, staged);
  fs.renameSync(staged.path, original.path);
  fsyncDirectory(root);
  const placed = readImage(root, STATE_FILE);
  requireMigration(sameFile(staged.stat, placed.stat) && placed.bytes.equals(staged.bytes));
  return placed;
}

export function removeVerified(root: string, image: Image): void {
  checkImages(image);
  fs.unlinkSync(image.path);
  fsyncDirectory(root);
}
