import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AirError,
  LOCK_FILE,
  PRIVATE_FILE_MODE,
  asAirError,
} from "./store-types.js";
import { assertPrivateFile, isErrno, lstatOrNull, resolveExistingRoot } from "./store-files.js";

export type LockHandle = {
  root: string;
  db: DatabaseSync;
  file: fs.Stats;
};

/** 同一进程里 POSIX 锁不会互相排斥，额外用模块级集合先拒绝重复实例。 */
const activeRoots = new Set<string>();

function ensureLockFile(root: string): fs.Stats {
  const target = path.join(root, LOCK_FILE);
  try {
    let stat = lstatOrNull(target);
    if (!stat) {
      let fd: number | undefined;
      try {
        fd = fs.openSync(
          target,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
          PRIVATE_FILE_MODE,
        );
        fs.fchmodSync(fd, PRIVATE_FILE_MODE);
      } catch (error) {
        if (!isErrno(error, "EEXIST")) throw error;
      } finally {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd);
          } catch {
            // 权限已经设置，后续 lstat 会判断最终文件是否可用。
          }
        }
      }
      stat = lstatOrNull(target);
    }
    if (!stat) throw new AirError("lock_invalid");
    assertPrivateFile(stat, "lock_invalid");
    return stat;
  } catch (error) {
    throw asAirError(error, "lock_error");
  }
}

function isSqliteBusy(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const errcode = (error as { errcode?: unknown }).errcode;
  return errcode === 5 || errcode === 6;
}

export function acquireLock(root: string): LockHandle {
  if (activeRoots.has(root)) throw new AirError("lock_busy");

  // 正常的锁库关闭日志且不写业务数据。先拦截残留，不能让 SQLite 在核验停稳前恢复或删除证据。
  for (const suffix of ['journal', 'wal', 'shm']) {
    if (fs.lstatSync(path.join(root, `${LOCK_FILE}-${suffix}`), { throwIfNoEntry: false })) {
      throw new AirError("lock_invalid");
    }
  }
  const before = ensureLockFile(root);
  let db: DatabaseSync | undefined;
  try {
    const target = path.join(root, LOCK_FILE);
    db = new DatabaseSync(target, { timeout: 0 });
    db.exec("PRAGMA busy_timeout = 0");
    // Node 启用 SQLite defensive 时 OFF 会静默退回 DELETE，导致正常持锁也产生迁移禁止的磁盘日志。
    const journal = db.prepare("PRAGMA journal_mode = MEMORY").get();
    if (journal?.journal_mode !== 'memory') throw new AirError('lock_invalid');
    // BEGIN EXCLUSIVE 在事务结束或进程退出时由内核释放；不记 PID 猜测。
    db.exec("BEGIN EXCLUSIVE");

    let after: fs.Stats | null;
    try {
      after = lstatOrNull(target);
    } catch {
      throw new AirError("lock_invalid");
    }
    if (!after) throw new AirError("lock_invalid");
    assertPrivateFile(after, "lock_invalid");
    if (after.dev !== before.dev || after.ino !== before.ino) {
      throw new AirError("lock_invalid");
    }

    activeRoots.add(root);
    return { root, db, file: after };
  } catch (error) {
    if (db) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // 事务可能已经失败或被关闭。
      }
      try {
        db.close();
      } catch {
        // 关闭失败时进程退出仍会释放内核锁，但当前调用必须失败。
      }
    }
    if (error instanceof AirError) throw error;
    if (isSqliteBusy(error)) throw new AirError("lock_busy");
    throw new AirError("lock_error");
  }
}

/** 不能另开再关 lock.db；POSIX 会同时释放本进程在该文件上的 SQLite 锁。 */
export function assertLockHeld(lock: LockHandle): void {
  const root = resolveExistingRoot(lock.root);
  const current = lstatOrNull(path.join(root, LOCK_FILE));
  if (!activeRoots.has(root) || !lock.db.isTransaction || !current ||
    current.dev !== lock.file.dev || current.ino !== lock.file.ino) throw new AirError("lock_invalid");
  assertPrivateFile(current, "lock_invalid");
}

export function releaseLock(lock: LockHandle): void {
  try {
    lock.db.exec("ROLLBACK");
  } catch {
    // 正常关闭时回滚失败不影响释放内核锁。
  }
  try {
    lock.db.close();
  } catch {
    // close 幂等；进程退出兜底释放。
  }
  activeRoots.delete(lock.root);
}
