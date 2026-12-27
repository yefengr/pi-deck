import { spawnSync } from 'node:child_process';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Store } from '../../host/dist/daemon/store.js';
import { assertEntryPresent, readPrivateFile, resolveExistingRoot } from '../../host/dist/daemon/store-files.js';
import { parseStateBytes } from '../../host/dist/daemon/store-state.js';
import { LOCK_FILE, STATE_FILE, STATE_MAX_BYTES } from '../../host/dist/daemon/store-types.js';
import { backup, backupAnchor, HostReleaseError, noOtherWriter, noUploads, requireSettled } from './release-host.mjs';
import { HistoryCheckError, unknownPlan } from './history-unknown.mjs';

function requireSafe(condition, message) {
  if (!condition) throw new HostReleaseError(message);
}

function readState(root) {
  return readPrivateFile(root, STATE_FILE, STATE_MAX_BYTES, 'state_missing', 'state_corrupt', 'state_too_large');
}

function planFor(state, sessions) {
  try { return unknownPlan(state, sessions); }
  catch (error) {
    const reason = error instanceof HistoryCheckError ? error.message : '无法核实历史原件';
    const issues = error instanceof HistoryCheckError ? error.issues : [];
    if (!issues.length) throw new HostReleaseError(`${reason}。整批中止，请核对 pi-air ps 与本机原件。`);
    const count = state.slots.filter(row => row.state === 'unknown').length;
    const groups = Map.groupBy(issues, issue => issue.reason);
    const details = Array.from(groups, ([message, rows]) =>
      `${message}（${rows.length} 条）：${rows.map(row => row.slotId).join('、')}`);
    throw new HostReleaseError([`共 ${count} 条 unknown，${issues.length} 条核验受阻：`, ...details,
      '整批中止，未写入。以上为槽位 ID，不是清单码。'].join('\n'));
  }
}

// lsof 对部分文件无人打开也会返回 1。每批必须只看见本进程持有的阳性对照，不能把空输出当作安全。
export function checkOpenFiles(files, sentinel) {
  const fd = openSync(sentinel, 'r');
  try {
    const batchSize = 64;
    for (let i = 0; i < Math.max(1, files.length); i += batchSize) {
      const result = spawnSync('/usr/sbin/lsof', ['-nP', '-Fpn', '--', sentinel, ...files.slice(i, i + batchSize)], {
        encoding: 'utf8', timeout: 15_000, env: { LC_ALL: 'C', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
      });
      requireSafe(!result.error && [0, 1].includes(result.status) && !result.stderr &&
        result.stdout.trim() === `p${process.pid}\nf${fd}\nn${sentinel}`, '登记或会话仍被打开，或 lsof 无法核实');
    }
  } finally { closeSync(fd); }
}

async function offline(ctx, state, plan, checkFiles) {
  const job = await ctx.cli(ctx.pkg, 'service', 'status');
  requireSafe(job.installed === true && job.loaded === false && job.pid === undefined &&
    !lstatSync(join(ctx.root, 'air.sock'), { throwIfNoEntry: false }), '请确认任务结束并正常停止 Host，等待服务和控制 socket 退出');
  requireSafe(state.slots.every(row => ['unknown', 'failed', 'stopped', 'crashed'].includes(row.state) &&
    !row.runtime_instance_id && !row.workerGroup), '有未退出的实例或残留进程组');
  requireSettled(state);
  await noUploads(ctx);
  const commands = (await noOtherWriter(ctx)).join('\n');
  requireSafe(!plan.rows.some(row => [row.slot_id, row.session_id, row.sessionPath].some(value => value && commands.includes(value))),
    '有进程仍在引用待处理会话');
  checkFiles(plan.files, join(ctx.root, STATE_FILE));
}

function verifyCopies(ctx, directory, files) {
  for (const path of files) {
    const copy = lstatSync(join(directory, 'sessions', relative(ctx.sessions, path)), { bigint: true });
    const source = lstatSync(path, { bigint: true });
    requireSafe(copy.isFile() && copy.size === source.size && (copy.dev !== source.dev || copy.ino !== source.ino),
      '会话备份不完整或与原件共用文件身份');
  }
}

// 用户先扫描、再停机。跨命令只绑定目标清单；进入写入阶段后，整份登记与配置都不能再变。
export async function maintainUnknown(ctx, { token, confirm, log, checkFiles = checkOpenFiles, command = 'node maintain-history.mjs' }) {
  const root = resolveExistingRoot(ctx.root);
  const bytes = readState(root);
  let state;
  try { state = parseStateBytes(bytes); }
  catch { throw new HostReleaseError('登记格式不受本版规则支持或数据已损坏，请核对对应版本的迁移说明'); }
  const plan = planFor(state, ctx.sessions);
  const count = plan.rows.length;
  log(`Host ${ctx.version}，登记格式 ${state.format}：共 ${state.slots.length} 条，unknown ${count} 条，原件存在 ${plan.files.length}，原件缺失且未登记身份 ${plan.missing}。`);
  if (!count) return;
  if (!token) {
    log(`只读预览：以下 ${count} 条将标为 stopped 并禁止自动重开。请对照 pi-air ps 复核槽位：`);
    const files = new Set(plan.files);
    const drifted = new Set(plan.drifted);
    for (const row of plan.rows) {
      const label = !files.has(row.sessionPath) ? '（原件缺失）' : drifted.has(row.slot_id) ? '（旧设备号变化，已补充核验）' : '';
      log(`  ${row.slot_id}${label}`);
    }
    if (drifted.size) log(`${drifted.size} 条旧登记仅核验本次停止，不改绑文件身份。`);
    log('确认写入者均已退出、Host 已正常停止后，在当前目录执行下面的完整命令（不要把 --apply 加到 service stop）：');
    log(`${command} unknown --apply ${plan.token}`);
    return;
  }
  requireSafe(token === plan.token, '清单与本机当前数据不符，请重新预览并核实变动，尤其是停机新增的 unknown');
  assertEntryPresent(root, LOCK_FILE, 'lock_invalid');
  await offline(ctx, state, plan, checkFiles);
  const anchor = await backupAnchor(ctx);
  requireSafe(await confirm(count), '未确认，已取消');

  const store = Store.open(root);
  try {
    const recheck = async () => {
      await offline(ctx, store.state, plan, checkFiles);
      requireSafe(isDeepStrictEqual(await backupAnchor(ctx), anchor) && isDeepStrictEqual(store.state, state) &&
        readState(root).equals(bytes) && planFor(store.state, ctx.sessions).token === token, '维护期间登记、原件或配置发生变化，请重新核实');
    };
    await recheck();
    const directory = await mkdtemp(join(ctx.home, '.pi-air-before-history-'));
    log(`私有备份目录：~/${basename(directory)}（以核验成功为准；含本机配置与凭据，请勿转发）`);
    await backup(ctx, directory, { ...anchor, bytes: bytes.toString('utf8') });
    verifyCopies(ctx, directory, plan.files);
    log('备份已核验，正在复查写入者与清单。');
    const targets = new Set(plan.rows.map(row => row.slot_id));
    const expected = structuredClone(state);
    for (const row of expected.slots) {
      if (!targets.has(row.slot_id)) continue;
      row.state = 'stopped';
      row.stopRequested = true;
    }
    await recheck();
    store.update(draft => { draft.slots = expected.slots; });
    requireSafe(isDeepStrictEqual(JSON.parse(readState(root)), expected), '落盘核验失败，请保持停机并检查原始备份');
  } finally { store.close(); }
  log(`已核验 ${count} 条显式停止，unknown=0。服务保持停止，请按配套版本升级或手动启动并核验。`);
}
