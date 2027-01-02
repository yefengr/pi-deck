import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Store } from '../../host/dist/daemon/store.js';
import { assertPrivateFile, readPrivateFile, resolveExistingRoot } from '../../host/dist/daemon/store-files.js';
import { parseStateBytes } from '../../host/dist/daemon/store-state.js';
import { IDENTITY_FILE, LOCK_FILE, MAX_IDENTITY_BYTES, STATE_FILE, STATE_MAX_BYTES } from '../../host/dist/daemon/store-types.js';
import { checkOpenFiles } from './history-maintenance.mjs';
import { backupAnchor, FORMAT_RESIDUE, historyFormatContext, HostReleaseError, noOtherWriter, noUploads, requireSettled } from './release-host.mjs';

const RECEIPT = 'state.maintenance-migration.json';
const RECEIPT_LIMIT = 1024;
const RULE = 'history-format/1-to-2';
const BACKUP_PREFIX = 'state.before-format-2-';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SHA = /^[0-9a-f]{64}$/u;
const STOPPED = new Set(['stopped', 'failed', 'crashed']);
const RESIDUE_ERROR = '存在不能归属到本次维护的迁移凭据或登记残留，请停下核实，不要删除或覆盖';
const stamp = path => lstatSync(path, { throwIfNoEntry: false });
const sha = value => createHash('sha256').update(value).digest('hex');

function need(condition, message) {
  if (!condition) throw new HostReleaseError(message);
}

function readReceipt(root, identity, state, stateHash) {
  if (!stamp(join(root, RECEIPT))) return undefined;
  try {
    const bytes = readPrivateFile(root, RECEIPT, RECEIPT_LIMIT, 'state_migration_invalid', 'state_migration_invalid');
    const record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    need(Object.keys(record).sort().join(',') === 'identity,kind,operationId,schema,source,target' &&
      record.schema === 1 && record.kind === 'maintenance' && record.identity === identity &&
      typeof record.operationId === 'string' && UUID.test(record.operationId) &&
      typeof record.source === 'string' && SHA.test(record.source) && typeof record.target === 'string' && SHA.test(record.target) &&
      record.source !== record.target && stateHash === (state.format === 1 ? record.source : record.target), RESIDUE_ERROR);
    return { operationId: record.operationId, digest: sha(bytes) };
  } catch { throw new HostReleaseError(RESIDUE_ERROR); }
}

function snapshot(ctx) {
  const root = resolveExistingRoot(ctx.root);
  const lock = stamp(join(root, LOCK_FILE));
  need(lock, '既有 Host 登记锁缺失');
  assertPrivateFile(lock, 'lock_invalid');
  const bytes = readPrivateFile(root, STATE_FILE, STATE_MAX_BYTES, 'state_missing', 'state_corrupt', 'state_too_large');
  const state = parseStateBytes(bytes);
  need(state.slots.every(row => STOPPED.has(row.state) && row.workerGroup === undefined &&
    row.runtime_instance_id === undefined && row.workspaceLease === undefined), '存在未知或残留的 Worker、进程组、运行代或工作树租约');
  requireSettled(state);
  const identity = sha(readPrivateFile(root, IDENTITY_FILE, MAX_IDENTITY_BYTES, 'identity_missing', 'identity_invalid'));
  const source = sha(bytes);
  const receipt = readReceipt(root, identity, state, source);
  const pending = receipt && `.format-2-${receipt.operationId}.tmp`;
  const backup = receipt && `${BACKUP_PREFIX}${receipt.operationId}.json`;
  const names = readdirSync(root);
  need(names.every(name => !FORMAT_RESIDUE.test(name) || name === pending || (name === RECEIPT && receipt)) &&
    (state.format === 2 || names.every(name => !name.toLowerCase().startsWith(BACKUP_PREFIX) || name === backup)), RESIDUE_ERROR);
  const tmp = pending && stamp(join(root, pending));
  const original = backup && stamp(join(root, backup));
  need((!tmp || (original && state.format === 1)) && (!receipt || state.format === 1 || original), RESIDUE_ERROR);
  if (tmp) assertPrivateFile(tmp, 'state_migration_invalid');
  if (original) assertPrivateFile(original, 'state_migration_invalid');
  return { state, source, identity, receipt, lock: [lock.dev, lock.ino], files: [IDENTITY_FILE,
    ...(receipt ? [RECEIPT] : []), ...(tmp ? [pending] : []), ...(original ? [backup] : [])] };
}

function serviceIdle(ctx) {
  return !stamp(join(ctx.root, 'air.sock')) && !stamp(join(dirname(ctx.plist), `.${basename(ctx.plist, '.plist')}.lock`));
}

async function offline(ctx, data, checkFiles, locked) {
  const job = await ctx.cli(ctx.pkg, 'service', 'status');
  need(job.installed === true && job.loaded === false && job.pid === undefined && serviceIdle(ctx),
    '请确认 Host 已正常停稳，服务锁和控制 socket 均已退出');
  await noUploads(ctx);
  await noOtherWriter(ctx);
  const files = locked ? data.files : [...data.files, LOCK_FILE];
  checkFiles(files.map(name => join(ctx.root, name)), join(ctx.root, STATE_FILE));
  need(serviceIdle(ctx), '维护期间服务状态已变化');
}

export async function maintainFormat(tool, { token, confirm, log, runtime, checkFiles = checkOpenFiles,
  command = 'node maintain-history.mjs' }) {
  const ctx = await historyFormatContext(tool, runtime);
  const before = snapshot(ctx);
  await offline(ctx, before, checkFiles, false);
  const anchor = await backupAnchor(ctx);
  const plan = sha(JSON.stringify([RULE, ctx.version, ctx.installationProof, before.identity, before.source,
    before.receipt?.digest])).slice(0, 24);
  if (before.state.format === 2 && !before.receipt) {
    log(`Host ${ctx.version} 的登记已是格式 2，无待完成迁移。`);
    return;
  }
  if (!token) {
    log(before.receipt ? '只读预览：将复核并续做本机先前的离线格式维护。'
      : '只读预览：将备份原始登记并由同版本 Host 将格式 1 改为 2；旧 Host 不可再使用。');
    log(`${command} format --apply ${plan}`);
    return;
  }
  need(token === plan, '清单与本机当前数据不符，请重新预览');
  need(await confirm() === true, '未确认，已取消');
  const store = Store.open(ctx.root);
  try {
    const current = await historyFormatContext(tool, runtime);
    need(isDeepStrictEqual(current.installationProof, ctx.installationProof) &&
      isDeepStrictEqual(await backupAnchor(current), anchor), '维护期间安装或配置已经变化，请重新预览');
    const data = snapshot(current);
    need(isDeepStrictEqual(before, data) && isDeepStrictEqual(store.state, data.state), '维护期间登记、锁或凭据已经变化，请重新预览');
    await offline(current, data, checkFiles, true);
    need(isDeepStrictEqual(snapshot(current), data), '维护期间登记、锁或凭据已经变化，请重新预览');
    // 原字节备份、持久凭据和断点续做均由独占的 Store 统一完成。
    const operationId = data.receipt?.operationId ?? randomUUID();
    store.migrateFormat({ kind: 'maintenance', operationId, identity: data.identity });
    store.assertStartable();
    need(isDeepStrictEqual(store.state, { ...data.state, format: 2 }), '格式迁移后的登记核验失败，请保持停机');
    log(`已核验登记格式 2，原始登记备份：${BACKUP_PREFIX}${operationId}.json。服务仍停止，请按配套版本手动启动并核验。`);
  } finally { store.close(); }
}
