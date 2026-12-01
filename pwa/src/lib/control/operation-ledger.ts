import { identitySchema, tokenSchema, uuidSchema } from "@pi-deck/protocol/outer";

/**
 * 启动/恢复意图的本地记录：请求 ID 由第一次 begin 生成并持久化，
 * 之后同身份重入必须复用同一 ID，避免在结果未知时用新 ID 重复执行。
 */
export type PendingOperation = {
  deviceId: string;
  requestId: string;
  operation: "start_slot" | "resume_slot";
  projectId?: string;
  slotId?: string;
  sessionId?: string;
};

export type OperationLedgerInput = Omit<PendingOperation, "requestId">;

const STORAGE_KEY = "pi-deck-control-operations";
const STORAGE_VERSION = 1;
const MAX_OPERATIONS = 128;

type StoredLedger = {
  version: typeof STORAGE_VERSION;
  operations: PendingOperation[];
};

function isUuid(value: unknown): value is string {
  return typeof value === "string" && uuidSchema.safeParse(value).success;
}

function isIdentity(value: unknown): value is string {
  return typeof value === "string" && identitySchema.safeParse(value).success;
}

function isToken(value: unknown): value is string {
  return typeof value === "string" && tokenSchema.safeParse(value).success;
}

function identityKey(operation: {
  deviceId: string;
  operation: string;
  projectId?: string;
  slotId?: string;
  sessionId?: string;
}): string {
  return operation.operation === "start_slot"
    ? JSON.stringify([operation.deviceId, operation.operation, operation.projectId])
    : JSON.stringify([operation.deviceId, operation.operation, operation.slotId, operation.sessionId]);
}

/** 严格校验并归一化调用方输入，拒绝路径/环境等多余字段进入记录。 */
function normalizeInput(input: OperationLedgerInput): OperationLedgerInput {
  if (typeof input !== "object" || input === null) {
    throw new Error("operation ledger input must be an object");
  }
  if (!isIdentity(input.deviceId)) throw new Error("deviceId must be a canonical Base64 identity");
  if (input.operation === "start_slot") {
    if (!isUuid(input.projectId)) throw new Error("start_slot requires a projectId UUID");
    if (input.slotId !== undefined || input.sessionId !== undefined) {
      throw new Error("start_slot must not carry slotId or sessionId");
    }
    return { deviceId: input.deviceId, operation: "start_slot", projectId: input.projectId };
  }
  if (input.operation === "resume_slot") {
    if (!isUuid(input.slotId) || !isUuid(input.sessionId)) {
      throw new Error("resume_slot requires slotId and sessionId UUIDs");
    }
    if (input.projectId !== undefined) throw new Error("resume_slot must not carry projectId");
    return {
      deviceId: input.deviceId,
      operation: "resume_slot",
      slotId: input.slotId,
      sessionId: input.sessionId,
    };
  }
  throw new Error(`unsupported operation: ${String(input.operation)}`);
}

/** 恢复只接受结构完整的记录；损坏、非法 ID 或字段错配一律丢弃。 */
function normalizeStored(value: unknown): PendingOperation | null {
  if (typeof value !== "object" || value === null) return null;
  const entry = value as Record<string, unknown>;
  if (!isIdentity(entry.deviceId) || !isToken(entry.requestId)) return null;
  if (entry.operation === "start_slot") {
    if (!isUuid(entry.projectId)) return null;
    if (entry.slotId !== undefined || entry.sessionId !== undefined) return null;
    return { deviceId: entry.deviceId, requestId: entry.requestId, operation: "start_slot", projectId: entry.projectId };
  }
  if (entry.operation === "resume_slot") {
    if (!isUuid(entry.slotId) || !isUuid(entry.sessionId)) return null;
    if (entry.projectId !== undefined) return null;
    return {
      deviceId: entry.deviceId,
      requestId: entry.requestId,
      operation: "resume_slot",
      slotId: entry.slotId,
      sessionId: entry.sessionId,
    };
  }
  return null;
}

function parseStored(raw: string | null): PendingOperation[] {
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("operation ledger is corrupt; inspect existing operations before starting again");
  }
  if (typeof parsed !== "object" || parsed === null) throw new Error("operation ledger is corrupt");
  const payload = parsed as { version?: unknown; operations?: unknown };
  if (payload.version !== STORAGE_VERSION || !Array.isArray(payload.operations)) throw new Error("operation ledger is corrupt");
  const operations: PendingOperation[] = [];
  const seen = new Set<string>();
  for (const value of payload.operations) {
    const entry = normalizeStored(value);
    if (entry === null) throw new Error("operation ledger contains an invalid intent");
    const key = identityKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    operations.push(entry);
    if (operations.length >= MAX_OPERATIONS) break;
  }
  return operations;
}

/**
 * 纯本地操作台账：默认只在内存中；上层可传入 sessionStorage 实现同标签刷新恢复。
 * 它不代表在线状态，也不会自行调用启动/恢复；settle 只由拿到明确业务结果的上层触发。
 */
export class OperationLedger {
  private readonly storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  /** 仅在未提供 storage 时保存内存记录；有 storage 时始终以存储为真源。 */
  private memory: PendingOperation[] = [];

  constructor(storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">) {
    this.storage = storage ?? null;
  }

  begin(input: OperationLedgerInput): { entry: PendingOperation; fresh: boolean } {
    const identity = normalizeInput(input);
    const entries = this.read();
    const existing = entries.find((entry) => identityKey(entry) === identityKey(identity));
    if (existing !== undefined) return { entry: { ...existing }, fresh: false };
    if (entries.length >= MAX_OPERATIONS) {
      throw new Error(`operation ledger is full (${MAX_OPERATIONS})`);
    }
    const entry: PendingOperation = { ...identity, requestId: `op_${crypto.randomUUID()}` };
    const next = [...entries, entry];
    // 先持久化成功，再返回 fresh，避免“已发请求但没留证据”。
    this.write(next);
    return { entry: { ...entry }, fresh: true };
  }

  list(deviceId: string): PendingOperation[] {
    // 损坏记录必须向上暴露，不能伪装成空台账而悄悄允许重复启动。
    return this.read()
      .filter((entry) => entry.deviceId === deviceId)
      .map((entry) => ({ ...entry }));
  }

  settle(requestId: string): void {
    const entries = this.read();
    const next = entries.filter((entry) => entry.requestId !== requestId);
    if (next.length === entries.length) return;
    this.write(next);
  }

  private read(): PendingOperation[] {
    return this.storage === null ? this.memory : parseStored(this.storage.getItem(STORAGE_KEY));
  }

  private write(entries: PendingOperation[]): void {
    if (this.storage === null) {
      this.memory = entries;
      return;
    }
    if (entries.length === 0) {
      this.storage.removeItem(STORAGE_KEY);
      return;
    }
    const payload: StoredLedger = { version: STORAGE_VERSION, operations: entries };
    this.storage.setItem(STORAGE_KEY, JSON.stringify(payload));
  }
}
