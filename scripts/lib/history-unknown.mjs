import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { PersistentIdentities, samePersistentIdentity } from '../../host/dist/daemon/filesystem-identity.js';
import { firstLine } from '../../host/dist/daemon/session-header.js';

export class HistoryCheckError extends Error {
  constructor(reason, issues = []) {
    super(reason);
    this.issues = issues;
  }
}

const RULES_VERSION = 'history-unknown/v2';
const LEGACY_ID = /^(?:0|[1-9][0-9]{0,39}):([1-9][0-9]{0,39})$/;
const TOKEN_HEX_LENGTH = 24;
const FILE_CHANGED = '核对时原件发生变化';
const DIRECTORY_INVALID = '原件目录不存在或不规范';
const HEADER_INVALID = '原件会话头不一致';
const NO_ENTRY = { bigint: true, throwIfNoEntry: false };

function check(ok, reason) {
  if (!ok) throw new HistoryCheckError(reason);
}

function canonicalPath(path) {
  return typeof path === 'string' && isAbsolute(path) && resolve(path) === path;
}

function directoryStamp(path) {
  const stat = lstatSync(path, NO_ENTRY);
  check(stat?.isDirectory() && realpathSync.native(path) === path, DIRECTORY_INVALID);
  return [stat.dev, stat.ino, stat.birthtimeNs].map(String);
}

function fileStamp(stat) {
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].map(String);
}

function ownSingleFile(stat) {
  return stat?.isFile() && stat.nlink === 1n && stat.uid === BigInt(process.getuid());
}

function sameFile(stamp, stat) {
  return ownSingleFile(stat) && isDeepStrictEqual(stamp, fileStamp(stat));
}

function checkHeader(fd, size, sessionId) {
  const bytes = firstLine(fd, size);
  check(bytes !== undefined, HEADER_INVALID);
  let header;
  try {
    header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new HistoryCheckError(HEADER_INVALID);
  }
  check(header?.type === 'session' && header.id === sessionId, HEADER_INVALID);
  return header;
}

// 沿用 project rebind 的旧登记证明：目录和原件 inode、原生头 cwd、当前 APFS 身份。
// 只把证据绑定到本批停止操作，不把新身份写回登记，也不赋予重新打开文件的权限。
function proveDirectory(directory, volumes) {
  check(directory && !directory.removed, '项目或工作区已移除');
  const [dev, ino, birth] = directoryStamp(directory.cwd);
  check(ino === directory.ino && (!directory.birthtimeNs || birth === directory.birthtimeNs), '项目或工作区目录身份不符');
  const proof = volumes.read(directory.cwd, `${dev}:${ino}`, 'directory', 'stale');
  check(proof && proof.ino === ino && proof.birthtimeNs === birth &&
    (!directory.persistentIdentity || samePersistentIdentity(directory.persistentIdentity, proof)), '项目或工作区 APFS 身份无法核实');
  return proof;
}

function legacyProof(row, project, opened, header, volumes) {
  check(LEGACY_ID.exec(row.fileIdentity)?.[1] === String(opened.ino), '原件身份已变化');
  const projectProof = proveDirectory(project, volumes);
  const workspaceProof = row.workspace && proveDirectory(row.workspace, volumes);
  check(typeof header.cwd === 'string' && isAbsolute(header.cwd) &&
    realpathSync.native(header.cwd) === (row.workspace?.cwd ?? project.cwd), '原件会话头工作目录不符');
  const file = volumes.read(row.sessionPath, `${opened.dev}:${opened.ino}`, 'file', 'stale');
  check(file && file.ino === String(opened.ino) && file.birthtimeNs === String(opened.birthtimeNs), '无法核实原件的 APFS 身份');
  return { project, projectProof, workspaceProof, file };
}

function originalEvidence(row, sessions, volumes, projects) {
  const path = row.sessionPath;
  check(canonicalPath(path), '原件路径或名称不匹配');
  const rel = relative(sessions, path);
  const name = basename(path);
  check(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) &&
    name.endsWith('.jsonl') && name.includes(row.session_id), '原件路径或名称不匹配');
  const parent = dirname(path);
  const parentStamp = directoryStamp(parent);
  const before = lstatSync(path, NO_ENTRY);
  if (!before) {
    check(row.fileIdentity === undefined && row.persistentFileIdentity === undefined &&
      row.lastOwnerId === undefined && row.workspace === undefined, '有身份的原件缺失');
    check(isDeepStrictEqual(parentStamp, directoryStamp(parent)) && !lstatSync(path, NO_ENTRY), FILE_CHANGED);
    return [parentStamp, null];
  }

  check(ownSingleFile(before), '原件并非本用户的普通独占文件');
  check(realpathSync.native(path) === path, '原件路径或名称不匹配');
  const stamp = fileStamp(before);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    check(sameFile(stamp, opened), FILE_CHANGED);
    const id = `${opened.dev}:${opened.ino}`;
    const header = checkHeader(fd, opened.size, row.session_id);
    let proof;
    if (row.persistentFileIdentity !== undefined) {
      const current = volumes.read(path, id, 'file', '原件持久身份无法核对');
      check(samePersistentIdentity(row.persistentFileIdentity, current) && current.ino === String(opened.ino) &&
        current.birthtimeNs === String(opened.birthtimeNs), '原件持久身份不一致');
    } else if (row.fileIdentity !== undefined && row.fileIdentity !== id) {
      proof = legacyProof(row, projects.get(row.project_id), opened, header, volumes);
    }
    check(isDeepStrictEqual(parentStamp, directoryStamp(parent)) && sameFile(stamp, lstatSync(path, NO_ENTRY)) &&
      sameFile(stamp, fstatSync(fd, { bigint: true })), FILE_CHANGED);
    return [parentStamp, stamp, proof];
  } finally {
    closeSync(fd);
  }
}

function stableObjectKeys(_key, value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
}

/** 只读核对严格解析的 Store 中的 unknown；调用方负责离线约束及持锁重算。 */
export function unknownPlan(state, sessions) {
  const rows = state.slots.filter((slot) => slot.state === 'unknown');
  const files = [];
  const records = [];
  const drifted = [];
  const issues = [];
  let missing = 0;
  if (rows.length > 0) {
    check(canonicalPath(sessions), DIRECTORY_INVALID);
    directoryStamp(sessions);
    const sessionCounts = new Map();
    const pathCounts = new Map();
    for (const { session_id, sessionPath } of state.slots) {
      sessionCounts.set(session_id, (sessionCounts.get(session_id) ?? 0) + 1);
      if (sessionPath !== undefined) pathCounts.set(sessionPath, (pathCounts.get(sessionPath) ?? 0) + 1);
    }
    const volumes = new PersistentIdentities().withVolumeCache();
    const projects = new Map(state.projects.map(project => [project.project_id, project]));
    for (const row of rows) {
      try {
        check(!row.workerGroup && !row.runtime_instance_id && !row.workspaceLease, '目标有进程组、运行代或租约');
        check(sessionCounts.get(row.session_id) === 1 && (pathCounts.get(row.sessionPath) ?? 0) < 2, '存在会话或原件别名');
        const evidence = originalEvidence(row, sessions, volumes, projects);
        if (evidence[1] === null) missing += 1;
        else files.push(row.sessionPath);
        if (evidence[2]) drifted.push(row.slot_id);
        records.push([row, evidence]);
      } catch (error) {
        const reason = error instanceof HistoryCheckError ? error.message : '无法读取或核对原件或工作目录';
        issues.push({ slotId: row.slot_id, reason });
      }
    }
    if (issues.length) throw new HistoryCheckError(issues[0].reason, issues);
  }
  const token = createHash('sha256').update(JSON.stringify([RULES_VERSION, state.deviceId, records], stableObjectKeys))
    .digest('hex').slice(0, TOKEN_HEX_LENGTH);
  return { rows, files, missing, drifted, token };
}
