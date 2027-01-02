import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { lstatOrNull } from './store-files.js';
import { loadIdentity } from './store-identity.js';
import { assertLockHeld, type LockHandle } from './store-lock.js';
import {
  checkImages, createExclusive, readImage, removeVerified, replaceState, requireMigration, syncExisting, type Image,
} from './store-migration-files.js';
import { parseState, parseStateBytes, serializeState } from './store-state.js';
import { IDENTITY_FILE, MAX_IDENTITY_BYTES, STATE_FILE, STATE_FORMAT, type State } from './store-types.js';

export type MigrationInput = {
  kind: 'channel' | 'maintenance';
  operationId: string;
  identity: string;
};

const RECEIPTS = { channel: 'state.channel-migration.json', maintenance: 'state.maintenance-migration.json' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BACKUP_PREFIX = 'state.before-format-2-';
const INACTIVE = new Set(['stopped', 'failed', 'crashed']);

function digest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 只列举允许出现的事务残件，不按文件名认领或删除。已完成的备份不参与启动。 */
function checkDirectory(root: string, receipt?: string, temporary?: string): void {
  for (const name of readdirSync(root)) {
    if (name === receipt || name === temporary) continue;
    requireMigration(!/^(?:lock\.db-|\.?format-|\.?state\..*migration)|\.tmp$/i.test(name));
  }
}

export function assertNoMigration(root: string): void {
  for (const file of Object.values(RECEIPTS)) requireMigration(!lstatSync(join(root, file), { throwIfNoEntry: false }));
}

export function checkStartable(lock: LockHandle, snapshot: Buffer): void {
  assertLockHeld(lock);
  checkDirectory(lock.root);
  requireMigration(readImage(lock.root, STATE_FILE).bytes.equals(snapshot));
}

function targetBytes(source: Buffer, deviceId: string): Buffer {
  const original = parseStateBytes(source);
  requireMigration(original.format === 1 && original.deviceId === deviceId);
  return serializeState(parseState({ ...original, format: STATE_FORMAT }, 'invalid_state'));
}

function verifyOffline(lock: LockHandle, identity: Image, state: Image, ...evidence: Image[]): void {
  assertLockHeld(lock);
  requireMigration(!lstatOrNull(join(lock.root, 'air.sock')));
  checkImages(identity, state, ...evidence);
}

/**
 * 调用方已核实安装/维护入口和外部写入者。这里在同一个 Store 锁内再次核对实际登记；
 * 未提交时只有正式登记是源，已提交时只用备份验证此次转换，绝不从备份覆盖登记。
 */
export function migrateStore(lock: LockHandle, state: State, snapshot: Buffer, input: MigrationInput): Buffer | undefined {
  const { kind, operationId, identity } = input;
  requireMigration((kind === 'channel' || kind === 'maintenance') && typeof operationId === 'string' && UUID.test(operationId));
  const root = lock.root;
  const receiptName = RECEIPTS[kind];
  const backupName = `${BACKUP_PREFIX}${operationId}.json`;
  const temporary = `.format-2-${operationId}.tmp`;
  const committed = state.format === STATE_FORMAT;
  assertLockHeld(lock);
  const key = readImage(root, IDENTITY_FILE, MAX_IDENTITY_BYTES);
  requireMigration(identity === digest(key.bytes) && loadIdentity(root).record.deviceId === state.deviceId);
  const disk = readImage(root, STATE_FILE);
  requireMigration(disk.bytes.equals(snapshot) && state.slots.every(slot => INACTIVE.has(slot.state) &&
    !slot.workerGroup && !slot.runtime_instance_id && !slot.workspaceLease));
  verifyOffline(lock, key, disk);

  const resuming = !!lstatOrNull(join(root, receiptName));
  const hasBackup = !!lstatOrNull(join(root, backupName));
  const hasTemp = !!lstatOrNull(join(root, temporary));
  checkDirectory(root, resuming ? receiptName : undefined, hasTemp ? temporary : undefined);
  requireMigration(!hasTemp || (resuming && hasBackup && !committed));
  if (committed && !resuming) return;
  if (!committed) {
    requireMigration(!hasBackup || resuming);
    requireMigration(readdirSync(root).every(name => !name.toLowerCase().startsWith(BACKUP_PREFIX) || (resuming && name === backupName)));
  }
  const existing = hasBackup ? readImage(root, backupName) : undefined;
  const source = committed ? existing?.bytes : disk.bytes;
  requireMigration(source);
  const target = targetBytes(source, state.deviceId);
  requireMigration((!existing || existing.bytes.equals(source)) && (!committed || disk.bytes.equals(target)));
  const expected = Buffer.from(JSON.stringify({
    schema: 1, kind, operationId, identity, source: digest(source), target: digest(target),
  }));

  // 凭据是 Host 自写的定长规范字节。缺字节、错误操作、错误摘要均不能接管原件或暂存件。
  verifyOffline(lock, key, disk);
  const receipt = resuming ? readImage(root, receiptName, expected.length) : createExclusive(root, receiptName, expected);
  requireMigration(receipt.bytes.equals(expected));
  if (resuming) syncExisting(root, receipt);
  verifyOffline(lock, key, disk, receipt);
  const backup = existing ?? createExclusive(root, backupName, source);
  if (existing) syncExisting(root, backup);

  let placed = disk;
  if (!committed) {
    if (hasTemp) {
      // 独占创建、顺序写入可留下空文件或目标前缀。其他内容即使同名也不属于可恢复现场。
      const partial = readImage(root, temporary, target.length);
      requireMigration(partial.bytes.equals(target.subarray(0, partial.bytes.length)));
      checkDirectory(root, receiptName, temporary);
      verifyOffline(lock, key, disk, receipt, backup);
      removeVerified(root, partial);
    }
    checkDirectory(root, receiptName);
    verifyOffline(lock, key, disk, receipt, backup);
    const staged = createExclusive(root, temporary, target);
    checkDirectory(root, receiptName, temporary);
    verifyOffline(lock, key, disk, receipt, backup);
    placed = replaceState(root, disk, staged);
  } else {
    // rename 已可见，但上次可能没完成目录同步。不能重写目标或提前移除凭据。
    syncExisting(root, disk);
  }
  checkDirectory(root, receiptName);
  verifyOffline(lock, key, placed, receipt, backup);
  removeVerified(root, receipt);
  checkDirectory(root);
  verifyOffline(lock, key, placed, backup);
  return placed.bytes;
}
