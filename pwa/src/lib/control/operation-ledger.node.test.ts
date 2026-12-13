import { expect, test } from "vitest";
import { OperationLedger, type PendingOperation } from "./operation-ledger";

const STORAGE_KEY = "pi-deck-control-operations";

class FakeStorage {
  readonly values = new Map<string, string>();
  failGet = false;
  failSet = false;
  failRemove = false;
  writes = 0;

  getItem(key: string): string | null {
    if (this.failGet) throw new Error("read blocked");
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.failSet) throw new Error("write blocked");
    this.writes += 1;
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    if (this.failRemove) throw new Error("remove blocked");
    this.values.delete(key);
  }
}

function uuid(): string {
  return crypto.randomUUID();
}

function identity(byte: number): string {
  return btoa(String.fromCharCode(...new Uint8Array(32).fill(byte)));
}

function storedOperations(storage: FakeStorage): PendingOperation[] {
  const raw = storage.values.get(STORAGE_KEY);
  if (raw === undefined) return [];
  const parsed = JSON.parse(raw) as { version: number; operations: PendingOperation[] };
  expect(parsed.version).toBe(1);
  return parsed.operations;
}

test("generates one stable request id per operation identity and persists it first", () => {
  const storage = new FakeStorage();
  const ledger = new OperationLedger(storage);
  const deviceId = identity(1);
  const projectId = uuid();

  const first = ledger.begin({ deviceId, operation: "start_slot", projectId });
  expect(first.fresh).toBe(true);
  expect(first.entry.requestId).toMatch(/^[A-Za-z0-9_:-]{1,96}$/);
  expect(storedOperations(storage)).toEqual([first.entry]);

  const repeat = ledger.begin({ deviceId, operation: "start_slot", projectId });
  expect(repeat).toEqual({ entry: first.entry, fresh: false });
  expect(storedOperations(storage)).toHaveLength(1);

  const otherProject = ledger.begin({ deviceId, operation: "start_slot", projectId: uuid() });
  expect(otherProject.fresh).toBe(true);
  expect(otherProject.entry.requestId).not.toBe(first.entry.requestId);
});

test("keeps main and worktree intents separate across reload and never turns a corrupt target into main", () => {
  const storage = new FakeStorage();
  const ledger = new OperationLedger(storage);
  const base = { deviceId: identity(1), operation: "start_slot" as const, projectId: uuid() };
  const first = { ...base, worktreeId: "a".repeat(64) };
  const entry = ledger.begin(first).entry;
  expect(ledger.begin(base).fresh).toBe(true);
  expect(ledger.begin({ ...base, worktreeId: "b".repeat(64) }).fresh).toBe(true);
  expect(new OperationLedger(storage).begin(first)).toEqual({ entry, fresh: false });
  expect(() => ledger.begin({ ...base, worktreeId: "bad" })).toThrow(/worktreeId/);
  storage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, operations: [{ ...entry, worktreeId: null }] }));
  expect(() => ledger.begin(base)).toThrow(/invalid intent/);
});

test("keys resume operations by slot and session, not by request id", () => {
  const ledger = new OperationLedger();
  const deviceId = identity(1);
  const slotId = uuid();
  const sessionId = uuid();

  const first = ledger.begin({ deviceId, operation: "resume_slot", slotId, sessionId });
  expect(first.fresh).toBe(true);
  expect(ledger.begin({ deviceId, operation: "resume_slot", slotId, sessionId })).toEqual({
    entry: first.entry,
    fresh: false,
  });
  const otherSession = ledger.begin({ deviceId, operation: "resume_slot", slotId, sessionId: uuid() });
  expect(otherSession.fresh).toBe(true);
  expect(otherSession.entry.requestId).not.toBe(first.entry.requestId);
  expect(ledger.list(deviceId)).toEqual([first.entry, otherSession.entry]);
});

test("rejects malformed identities before touching storage", () => {
  const storage = new FakeStorage();
  const ledger = new OperationLedger(storage);
  const deviceId = identity(1);
  const projectId = uuid();
  const slotId = uuid();
  const sessionId = uuid();

  expect(() => ledger.begin({ deviceId: "not-an-identity", operation: "start_slot", projectId })).toThrow(/deviceId/);
  expect(() => ledger.begin({ deviceId, operation: "start_slot" })).toThrow(/projectId/);
  expect(() => ledger.begin({ deviceId, operation: "start_slot", projectId, slotId })).toThrow(/slotId/);
  expect(() => ledger.begin({ deviceId, operation: "resume_slot", slotId })).toThrow(/sessionId/);
  expect(() => ledger.begin({ deviceId, operation: "resume_slot", slotId, sessionId, projectId })).toThrow(/projectId/);
  expect(() =>
    ledger.begin({ deviceId, operation: "delete_slot" as "start_slot", projectId }),
  ).toThrow(/unsupported operation/);
  expect(storage.writes).toBe(0);
  expect(storage.values.size).toBe(0);
});

test("throws on a failed write and leaves no half-written intent", () => {
  const storage = new FakeStorage();
  const ledger = new OperationLedger(storage);
  const deviceId = identity(1);
  const input = { deviceId, operation: "start_slot" as const, projectId: uuid() };

  storage.failSet = true;
  expect(() => ledger.begin(input)).toThrow("write blocked");
  expect(ledger.list(deviceId)).toEqual([]);
  expect(storage.values.size).toBe(0);

  storage.failSet = false;
  const recovered = ledger.begin(input);
  expect(recovered.fresh).toBe(true);
  expect(storedOperations(storage)).toEqual([recovered.entry]);
});

test("shares one request id across instances that read the same storage", () => {
  const storage = new FakeStorage();
  const first = new OperationLedger(storage);
  const second = new OperationLedger(storage);
  const deviceId = identity(1);
  const input = { deviceId, operation: "start_slot" as const, projectId: uuid() };

  const started = first.begin(input);
  expect(started.fresh).toBe(true);
  expect(second.begin(input)).toEqual({ entry: started.entry, fresh: false });
  expect(second.list(deviceId)).toEqual([started.entry]);
});

test("restores persisted identities across instances and never trusts a missing store", () => {
  const storage = new FakeStorage();
  const deviceId = identity(1);
  const projectId = uuid();
  const first = new OperationLedger(storage).begin({ deviceId, operation: "start_slot", projectId });

  const reloaded = new OperationLedger(storage);
  expect(reloaded.list(deviceId)).toEqual([first.entry]);
  expect(reloaded.begin({ deviceId, operation: "start_slot", projectId })).toEqual({
    entry: first.entry,
    fresh: false,
  });

  storage.failGet = true;
  expect(() => new OperationLedger(storage).list(deviceId)).toThrow("read blocked");
  expect(() => new OperationLedger(storage).begin({ deviceId, operation: "start_slot", projectId })).toThrow(
    "read blocked",
  );
});

test("lists only the requested device and returns defensive copies", () => {
  const ledger = new OperationLedger();
  const deviceA = identity(1);
  const deviceB = identity(2);
  const operation = ledger.begin({ deviceId: deviceA, operation: "start_slot", projectId: uuid() });
  ledger.begin({ deviceId: deviceB, operation: "start_slot", projectId: uuid() });

  const listed = ledger.list(deviceA);
  expect(listed).toEqual([operation.entry]);
  listed[0].requestId = "tampered";
  expect(ledger.list(deviceA)).toEqual([operation.entry]);
  expect(operation.entry.requestId).not.toBe("tampered");
  expect(ledger.list(identity(3))).toEqual([]);
});

test("settle removes exactly one request id and clears the key when empty", () => {
  const storage = new FakeStorage();
  const ledger = new OperationLedger(storage);
  const deviceId = identity(1);
  const first = ledger.begin({ deviceId, operation: "start_slot", projectId: uuid() }).entry;
  const second = ledger.begin({ deviceId, operation: "start_slot", projectId: uuid() }).entry;

  ledger.settle("unknown-request");
  expect(storedOperations(storage)).toHaveLength(2);

  ledger.settle(first.requestId);
  expect(ledger.list(deviceId)).toEqual([second]);
  expect(storedOperations(storage)).toEqual([second]);

  ledger.settle(second.requestId);
  expect(ledger.list(deviceId)).toEqual([]);
  expect(storage.values.has(STORAGE_KEY)).toBe(false);
});

test("corrupt persisted intents fail closed instead of permitting a second start", () => {
  const storage = new FakeStorage();
  const deviceId = identity(1);
  const projectId = uuid();
  const slotId = uuid();
  const sessionId = uuid();
  const validStart: PendingOperation = {
    deviceId,
    requestId: "request-valid",
    operation: "start_slot",
    projectId,
  };
  storage.values.set(
    STORAGE_KEY,
    JSON.stringify({
      version: 1,
      operations: [
        validStart,
        validStart,
        { ...validStart, requestId: "bad token" },
        { ...validStart, projectId: "not-a-uuid" },
        { deviceId, requestId: "request-missing-project", operation: "start_slot" },
        { deviceId, requestId: "request-resume-wrong", operation: "resume_slot", slotId, sessionId, projectId },
        { deviceId, requestId: "request-unknown", operation: "delete_slot" },
        null,
        "garbage",
      ],
    }),
  );
  const ledger = new OperationLedger(storage);
  expect(() => ledger.list(deviceId)).toThrow("invalid intent");
  expect(() => ledger.begin({ deviceId, operation: "start_slot", projectId })).toThrow("invalid intent");

  storage.values.set(STORAGE_KEY, "{not json");
  expect(() => new OperationLedger(storage).list(deviceId)).toThrow("corrupt");
  expect(() => ledger.begin({ deviceId, operation: "start_slot", projectId })).toThrow("corrupt");
  storage.values.set(STORAGE_KEY, JSON.stringify({ version: 2, operations: [validStart] }));
  expect(() => new OperationLedger(storage).list(deviceId)).toThrow("corrupt");
  expect(() => ledger.begin({ deviceId, operation: "start_slot", projectId })).toThrow("corrupt");
  // 损坏记录保持原样，不自动清空或绕过。
  expect(storage.values.get(STORAGE_KEY)).toBe(JSON.stringify({ version: 2, operations: [validStart] }));
});

test("caps stored operations at 128", () => {
  const storage = new FakeStorage();
  const ledger = new OperationLedger(storage);
  const deviceId = identity(1);
  let last: PendingOperation | undefined;
  for (let index = 0; index < 128; index += 1) {
    last = ledger.begin({ deviceId, operation: "start_slot", projectId: uuid() }).entry;
  }
  expect(storedOperations(storage)).toHaveLength(128);
  expect(() => ledger.begin({ deviceId, operation: "start_slot", projectId: uuid() })).toThrow(/full/);
  expect(storedOperations(storage)).toHaveLength(128);
  expect(last).toBeDefined();
});
