import { isDeepStrictEqual } from 'node:util';
import type { WorkspaceKind, WorktreeRemoval, WorktreeSummary } from '@pi-air/protocol/control';

/** 本机持久层的共享类型与常量；不依赖 SDK 或 Pi profile。 */
export type SlotState =
  | "starting"
  | "ready"
  | "running"
  | "stopping"
  | "stopped"
  | "failed"
  | "crashed"
  | "unknown";

export type OperationKind = "start_slot" | "resume_slot";
export type OperationStatus = "intent" | "started" | "failed";
export type OperationError = "shell_init_failed" | "shell_init_timeout" | "missing_credentials" | "runtime_error" | "slot_unknown";

export type Owner = {
  publicKey: string;
  permissions: Record<string, never>;
};

export type PersistentIdentity = {
  volumeUuid: string;
  ino: string;
  birthtimeNs: string;
};

export type Project = {
  project_id: string;
  modelDefault?: { choice: import('@pi-air/protocol/control').ProjectModelChoice; route: string };
  name: string;
  cwd: string;
  dev: string;
  ino: string;
  persistentIdentity?: PersistentIdentity;
};

export type Workspace = {
  kind: WorkspaceKind;
  worktreeId?: string;
  removed?: boolean;
  branchStatus?: WorktreeRemoval['branch_status'];
  cleanupError?: boolean;
  root: string;
  cwd: string;
  dev: string;
  ino: string;
  birthtimeNs: string;
  persistentIdentity?: PersistentIdentity;
};

export type WorkspaceLease = { operationId: string; workspace: Workspace } & (
  | { action: 'remove' }
  | { action: 'reserve'; sessionId: string; sessionDir: string }
  | { action: 'open'; sessionId: string; sessionPath: string; fileIdentity: string; birthtimeNs: string }
);

export type Slot = {
  slot_id: string;
  project_id: string;
  session_id: string;
  sourceSessionId?: string;
  /** 只绑定当前原生会话，运行代变化不影响置顶。 */
  pinnedAt?: number;
  runtime_instance_id?: string;
  state: SlotState;
  /** 用户停止实例与 Host 整体停机都会变成 stopped，只有前者要求保持离线。 */
  stopRequested?: true;
  lastOwnerId?: string;
  workerGroup?: { bootId: string; pgid: number; runtimeId: string };
  workspace?: Workspace;
  workspaceLease?: WorkspaceLease;
  sessionPath?: string;
  fileIdentity?: string;
  persistentFileIdentity?: PersistentIdentity;
};

/** 置顶只影响列表展示，不改变槽位的历史或恢复资格。 */
export function sameSlotIgnoringPin(left: Slot, right: Slot): boolean {
  const { pinnedAt: _leftPin, ...leftSlot } = left;
  const { pinnedAt: _rightPin, ...rightSlot } = right;
  return isDeepStrictEqual(leftSlot, rightSlot);
}

export type Operation = {
  ownerId: string;
  requestId: string;
  operation: OperationKind;
  params: string;
  slotId: string;
  status: OperationStatus;
  error?: OperationError;
};

export type WorktreeOperation = {
  ownerId: string;
  requestId: string;
  operation: 'create_worktree' | 'remove_worktree';
  params: string;
  result?: WorktreeRemoval | WorktreeSummary;
  error?: string;
};

export type State = {
  format: 1 | 2;
  deviceId: string;
  aclRevision: number;
  owners: Owner[];
  projects: Project[];
  slots: Slot[];
  operations: (Operation | WorktreeOperation)[];
};

export const VOLUME_UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const STATE_FORMAT = 2 as const;
export const IDENTITY_FORMAT = 1 as const;
export const STATE_MAX_BYTES = 4 * 1024 * 1024;
export const MAX_OPERATIONS = 4096;
export const MAX_IDENTITY_BYTES = 64 * 1024;
export const ROOT_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;
export const IDENTITY_FILE = "identity.json";
export const STATE_FILE = "state.json";
export const LOCK_FILE = "lock.db";

export class AirError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "AirError";
    this.code = code;
  }
}

/** 对外错误只保留稳定 code；系统错误信息可能包含路径，不能带出。 */
export function asAirError(error: unknown, fallback: string): AirError {
  return error instanceof AirError ? error : new AirError(fallback);
}
