import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  DeckError,
  LOCK_FILE,
  PRIVATE_FILE_MODE,
  ROOT_MODE,
  asDeckError,
} from "./store-types.js";

export function currentUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : -1;
}

export function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}

export function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  }
}

function assertRootArgument(root: string): void {
  if (
    typeof root !== "string" ||
    root.length === 0 ||
    root.includes("\u0000") ||
    !path.isAbsolute(root) ||
    path.resolve(root) !== root ||
    path.basename(root).length === 0
  ) {
    throw new DeckError("invalid_root");
  }
}

export function assertRootDir(stat: fs.Stats): void {
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new DeckError("invalid_root");
  if (stat.uid !== currentUid()) throw new DeckError("invalid_root");
  if ((stat.mode & 0o7777) !== ROOT_MODE) throw new DeckError("invalid_root");
}

function canonicalRootOrThrow(root: string): void {
  let real: string;
  try {
    real = fs.realpathSync(root);
  } catch {
    throw new DeckError("invalid_root");
  }
  if (real !== root) throw new DeckError("invalid_root");
}

export function resolveExistingRoot(root: string): string {
  assertRootArgument(root);
  let stat: fs.Stats | null;
  try {
    stat = lstatOrNull(root);
  } catch {
    throw new DeckError("io_error");
  }
  if (!stat) throw new DeckError("not_initialized");
  assertRootDir(stat);
  canonicalRootOrThrow(root);
  return root;
}

export function prepareInitRoot(root: string): string {
  assertRootArgument(root);
  let stat: fs.Stats | null;
  try {
    stat = lstatOrNull(root);
  } catch {
    throw new DeckError("io_error");
  }

  if (stat) {
    assertRootDir(stat);
    canonicalRootOrThrow(root);
    return root;
  }

  const parent = path.dirname(root);
  let parentStat: fs.Stats | null;
  try {
    parentStat = lstatOrNull(parent);
  } catch {
    throw new DeckError("io_error");
  }
  if (!parentStat || !parentStat.isDirectory() || parentStat.isSymbolicLink()) {
    throw new DeckError("invalid_root");
  }
  let parentReal: string;
  try {
    parentReal = fs.realpathSync(parent);
  } catch {
    throw new DeckError("invalid_root");
  }
  if (parentReal !== parent) throw new DeckError("invalid_root");

  try {
    fs.mkdirSync(root, { mode: ROOT_MODE });
    fs.chmodSync(root, ROOT_MODE);
  } catch {
    throw new DeckError("invalid_root");
  }

  let created: fs.Stats | null;
  try {
    created = lstatOrNull(root);
  } catch {
    throw new DeckError("io_error");
  }
  if (!created) throw new DeckError("invalid_root");
  assertRootDir(created);
  return root;
}

export function assertDirectoryEmpty(root: string): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    throw new DeckError("io_error");
  }
  if (entries.length !== 0) throw new DeckError("state_exists");
}

export function assertInitStillEmpty(root: string): void {
  const allowed = new Set([
    LOCK_FILE,
    `${LOCK_FILE}-journal`,
    `${LOCK_FILE}-wal`,
    `${LOCK_FILE}-shm`,
  ]);
  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    throw new DeckError("io_error");
  }
  if (entries.some((entry) => !allowed.has(entry))) throw new DeckError("state_exists");
}

export function assertPrivateFile(stat: fs.Stats, code: string): void {
  if (stat.isSymbolicLink() || !stat.isFile()) throw new DeckError(code);
  if (stat.uid !== currentUid()) throw new DeckError(code);
  if ((stat.mode & 0o7777) !== PRIVATE_FILE_MODE) throw new DeckError(code);
  if (stat.nlink !== 1) throw new DeckError(code);
}

export function assertEntryPresent(root: string, name: string, missingCode: string): void {
  let stat: fs.Stats | null;
  try {
    stat = lstatOrNull(path.join(root, name));
  } catch {
    throw new DeckError("io_error");
  }
  if (!stat) throw new DeckError(missingCode);
}

export function readPrivateFile(
  root: string,
  name: string,
  maxBytes: number,
  missingCode: string,
  invalidCode: string,
  tooLargeCode: string = invalidCode,
): Buffer {
  const target = path.join(root, name);
  let listed: fs.Stats | null;
  try {
    listed = lstatOrNull(target);
  } catch {
    throw new DeckError(invalidCode);
  }
  if (!listed) throw new DeckError(missingCode);
  assertPrivateFile(listed, invalidCode);
  if (listed.size > maxBytes) throw new DeckError(tooLargeCode);

  let fd: number | undefined;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const opened = fs.fstatSync(fd);
    assertPrivateFile(opened, invalidCode);
    if (opened.dev !== listed.dev || opened.ino !== listed.ino || opened.size !== listed.size) {
      throw new DeckError(invalidCode);
    }
    if (opened.size > maxBytes) throw new DeckError(tooLargeCode);

    const data = fs.readFileSync(fd);
    const after = fs.fstatSync(fd);
    if (data.length > maxBytes) throw new DeckError(tooLargeCode);
    if (after.size !== data.length || after.ino !== opened.ino || after.dev !== opened.dev) {
      throw new DeckError(invalidCode);
    }
    return data;
  } catch (error) {
    if (error instanceof DeckError) throw error;
    throw new DeckError(invalidCode);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 关闭失败不影响已经得到的读取结果，锁与后续打开会重新验证。
      }
    }
  }
}

export function fsyncDirectory(root: string): void {
  const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function writePrivateFileAtomic(
  root: string,
  name: string,
  bytes: Buffer,
  invalidTargetCode = "io_error",
): void {
  const target = path.join(root, name);
  let existing: fs.Stats | null;
  try {
    existing = lstatOrNull(target);
  } catch {
    throw new DeckError(invalidTargetCode);
  }
  if (existing) assertPrivateFile(existing, invalidTargetCode);

  const temporary = path.join(
    root,
    `.${name}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  let fd: number | undefined;
  let renamed = false;
  try {
    fd = fs.openSync(
      temporary,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      PRIVATE_FILE_MODE,
    );
    fs.fchmodSync(fd, PRIVATE_FILE_MODE);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);

    const written = fs.fstatSync(fd);
    assertPrivateFile(written, "io_error");
    if (written.size !== bytes.length) throw new DeckError("io_error");
    fs.closeSync(fd);
    fd = undefined;

    let currentTarget: fs.Stats | null;
    try {
      currentTarget = lstatOrNull(target);
    } catch {
      throw new DeckError(invalidTargetCode);
    }
    if (currentTarget) assertPrivateFile(currentTarget, invalidTargetCode);

    fs.renameSync(temporary, target);
    renamed = true;
    fsyncDirectory(root);

    let placed: fs.Stats | null;
    try {
      placed = lstatOrNull(target);
    } catch {
      throw new DeckError("io_error");
    }
    if (!placed || placed.dev !== written.dev || placed.ino !== written.ino) {
      throw new DeckError("io_error");
    }
  } catch (error) {
    throw asDeckError(error, "io_error");
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 临时文件会被删除；关闭失败不应掩盖原始错误。
      }
    }
    if (!renamed) {
      try {
        fs.unlinkSync(temporary);
      } catch {
        // 失败时保留原始错误；残留临时文件不会参与身份或状态读取。
      }
    }
  }
}
