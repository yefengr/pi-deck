import { randomUUID, type KeyObject } from "node:crypto";
import { join } from "node:path";
import {
  AirError,
  IDENTITY_FILE,
  MAX_OPERATIONS,
  STATE_FILE,
  STATE_FORMAT,
  STATE_MAX_BYTES,
  asAirError,
  type Project,
  type State,
} from "./store-types.js";
import {
  assertDirectoryEmpty,
  assertEntryPresent,
  assertInitStillEmpty,
  lstatOrNull,
  prepareInitRoot,
  readPrivateFile,
  resolveExistingRoot,
  writePrivateFileAtomic,
} from "./store-files.js";
import { acquireLock, releaseLock, type LockHandle } from "./store-lock.js";
import { createIdentity, loadIdentity, writeIdentity } from "./store-identity.js";
import { assertNoMigration, checkStartable, migrateStore, type MigrationInput } from "./store-migration.js";
import {
  deepFreeze,
  emptyState,
  parseState,
  parseStateBytes,
  serializeState,
} from "./store-state.js";

export { AirError };
export type {
  Operation,
  OperationError,
  OperationKind,
  OperationStatus,
  Owner,
  Project,
  Slot,
  SlotState,
  State,
} from "./store-types.js";

function hasPersistentIdentity(state: State): boolean {
  return state.projects.some((project) => project.persistentIdentity !== undefined)
    || state.slots.some((slot) => slot.persistentFileIdentity !== undefined);
}

export class Store {
  readonly root: string;
  readonly privateKey: KeyObject;

  private _state: State;
  private readonly lock: LockHandle;
  private closed = false;
  private poisoned = false;
  private readonly projectListeners = new Set<(previous: readonly Project[], current: readonly Project[]) => void>();

  private constructor(root: string, state: State, privateKey: KeyObject, lock: LockHandle, private stateBytes: Buffer) {
    this.root = root;
    this._state = state;
    this.privateKey = privateKey;
    this.lock = lock;
  }

  /** 只读快照；每次更新都会替换为新的深冻结对象。 */
  get state(): Readonly<State> {
    if (this.closed || this.poisoned) throw new AirError('state_unavailable');
    return this._state;
  }

  static init(root: string): Store {
    try {
      return Store.initInternal(root);
    } catch (error) {
      throw asAirError(error, "io_error");
    }
  }

  static open(root: string): Store {
    try {
      return Store.openInternal(root);
    } catch (error) {
      throw asAirError(error, "io_error");
    }
  }

  assertStartable(): void {
    if (this.state.format !== STATE_FORMAT) throw new AirError("state_migration_required");
    try {
      checkStartable(this.lock, this.stateBytes);
    } catch {
      throw new AirError("state_migration_invalid");
    }
  }

  migrateFormat(input: MigrationInput): void {
    const snapshot = this.state;
    try {
      const bytes = migrateStore(this.lock, snapshot, this.stateBytes, input);
      if (!bytes) return;
      this._state = deepFreeze(parseStateBytes(bytes));
      this.stateBytes = bytes;
    } catch {
      // 不能假定失败发生在 rename 前。必须关闭并重新持锁，以磁盘登记和凭据判断下一步。
      this.poisoned = true;
      throw new AirError("state_migration_invalid");
    }
  }

  /** 授权变更在持久化成功后同步通知内存目录绑定；不参与状态事务。 */
  onProjectsChanged(listener: (previous: readonly Project[], current: readonly Project[]) => void): () => void {
    this.projectListeners.add(listener);
    return () => { this.projectListeners.delete(listener); };
  }

  update<T>(change: (draft: State) => T): T {
    if (this.closed || this.poisoned) throw new AirError("state_unavailable");

    let draft: State;
    try {
      draft = structuredClone(this._state) as State;
    } catch {
      throw new AirError("invalid_state");
    }

    // 回调错误原样抛给调用方；只有持久层自身的失败统一转成 AirError。
    const result = change(draft);
    if (this.closed) throw new AirError("closed");
    if (this.poisoned) throw new AirError("state_unavailable");
    // 离线 status 可查看中断现场，普通写入不能使凭据绑定的源或目标失效。
    try {
      assertNoMigration(this.root);
    } catch {
      throw new AirError("state_migration_invalid");
    }

    if (draft === null || typeof draft !== "object") throw new AirError("invalid_state");
    const operations = (draft as { operations?: unknown }).operations;
    if (!Array.isArray(operations)) throw new AirError("invalid_state");
    if (operations.length > MAX_OPERATIONS) throw new AirError("operations_full");

    let next: State;
    try {
      next = parseState(draft, "invalid_state");
    } catch (error) {
      throw asAirError(error, "invalid_state");
    }
    if (next.format !== this._state.format || next.deviceId !== this._state.deviceId || next.aclRevision < this._state.aclRevision) {
      throw new AirError("invalid_state");
    }
    if (next.aclRevision === this._state.aclRevision && JSON.stringify(next.owners) !== JSON.stringify(this._state.owners)) {
      throw new AirError('invalid_state');
    }

    let bytes: Buffer;
    try {
      bytes = serializeState(next);
    } catch (error) {
      throw asAirError(error, "state_too_large");
    }
    // 两种持久身份字段都会让旧 Host 拒绝读取；首次写入前保留磁盘上的精确旧字节。
    if (hasPersistentIdentity(next) && !hasPersistentIdentity(this._state)) {
      try {
        const previous = readPrivateFile(
          this.root, STATE_FILE, STATE_MAX_BYTES, "state_missing", "state_corrupt", "state_too_large",
        );
        const backup = `state.before-apfs-${randomUUID()}.json`;
        if (lstatOrNull(join(this.root, backup))) throw new AirError("io_error");
        writePrivateFileAtomic(this.root, backup, previous);
      } catch (error) {
        // 尚未改写主状态，保留当前内存快照。
        throw asAirError(error, "io_error");
      }
    }
    try {
      writePrivateFileAtomic(this.root, STATE_FILE, bytes, "state_corrupt");
    } catch (error) {
      // rename 后的 fsync 失败可能已改磁盘，禁止再用旧内存 ACL 准入。
      this.poisoned = true;
      throw asAirError(error, "io_error");
    }

    const previousProjects = this._state.projects;
    this._state = deepFreeze(next);
    this.stateBytes = bytes;
    if (JSON.stringify(previousProjects) !== JSON.stringify(next.projects)) {
      for (const listener of this.projectListeners) listener(previousProjects, this._state.projects);
    }
    return result;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.projectListeners.clear();
    releaseLock(this.lock);
  }

  private static initInternal(rootArg: string): Store {
    const root = prepareInitRoot(rootArg);
    assertDirectoryEmpty(root);

    const lock = acquireLock(root);
    try {
      // 拿到锁后再次确认没有其他初始化者在空目录检查与加锁之间完成写入。
      assertInitStillEmpty(root);
      const identity = createIdentity();
      const state = emptyState(identity.record.deviceId);
      const bytes = serializeState(state);

      writeIdentity(root, identity.record);
      writePrivateFileAtomic(root, STATE_FILE, bytes, "state_corrupt");
      return new Store(root, deepFreeze(state), identity.privateKey, lock, bytes);
    } catch (error) {
      releaseLock(lock);
      throw error;
    }
  }

  private static openInternal(rootArg: string): Store {
    const root = resolveExistingRoot(rootArg);
    // 缺失文件时不要创建 lock.db，否则空目录会被运行时锁文件污染。
    assertEntryPresent(root, IDENTITY_FILE, "identity_missing");
    assertEntryPresent(root, STATE_FILE, "state_missing");
    const lock = acquireLock(root);
    try {
      const identity = loadIdentity(root);
      const bytes = readPrivateFile(
        root, STATE_FILE, STATE_MAX_BYTES, "state_missing", "state_corrupt", "state_too_large",
      );
      const state = parseStateBytes(bytes);
      if (state.deviceId !== identity.record.deviceId) throw new AirError("identity_mismatch");
      return new Store(root, deepFreeze(state), identity.privateKey, lock, bytes);
    } catch (error) {
      releaseLock(lock);
      throw error;
    }
  }
}
