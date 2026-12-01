import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DeckError,
  LOCK_FILE,
  PRIVATE_FILE_MODE,
  asDeckError,
} from "./store-types.js";
import { assertPrivateFile, isErrno, lstatOrNull } from "./store-files.js";

export type LockHandle = {
  root: string;
  db: DatabaseSync;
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
    if (!stat) throw new DeckError("lock_invalid");
    assertPrivateFile(stat, "lock_invalid");
    return stat;
  } catch (error) {
    throw asDeckError(error, "lock_error");
  }
}

function isSqliteBusy(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const errcode = (error as { errcode?: unknown }).errcode;
  return errcode === 5 || errcode === 6;
}

export function acquireLock(root: string): LockHandle {
  if (activeRoots.has(root)) throw new DeckError("lock_busy");

  const before = ensureLockFile(root);
  let db: DatabaseSync | undefined;
  try {
    const target = path.join(root, LOCK_FILE);
    db = new DatabaseSync(target, { timeout: 0 });
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("PRAGMA journal_mode = OFF");
    // BEGIN EXCLUSIVE 在事务结束或进程退出时由内核释放；不记 PID 猜测。
    db.exec("BEGIN EXCLUSIVE");

    let after: fs.Stats | null;
    try {
      after = lstatOrNull(target);
    } catch {
      throw new DeckError("lock_invalid");
    }
    if (!after) throw new DeckError("lock_invalid");
    assertPrivateFile(after, "lock_invalid");
    if (after.dev !== before.dev || after.ino !== before.ino) {
      throw new DeckError("lock_invalid");
    }

    activeRoots.add(root);
    return { root, db };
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
    if (error instanceof DeckError) throw error;
    if (isSqliteBusy(error)) throw new DeckError("lock_busy");
    throw new DeckError("lock_error");
  }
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
