import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { watchDraftIdentityRemoval, clearStoredDeviceDrafts, clearStoredDrafts, DRAFT_MAX_AGE_MS, DRAFT_MAX_CHARS, DRAFT_MAX_ENTRIES, DRAFT_STORAGE_KEY, draftBelongsToDevice, persistSessionDraftMigration, readStoredDrafts, readStoredDraftMetadata, readStoredDraftSnapshot, resetDraftStorageForTest, writeDraftChanges, writeStoredDrafts } from "./draft-storage";
import { sessionDraftKey } from "./session-draft-key";

const key = (device: string, session = "session-1") => sessionDraftKey(device, "endpoint", session);

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (name: string) => values.get(name) ?? null,
      setItem: (name: string, value: string) => { values.set(name, value); },
      removeItem: (name: string) => { values.delete(name); },
    },
  });
  resetDraftStorageForTest();
});
afterEach(() => { vi.unstubAllGlobals(); });

test.each(['device', 'all'] as const)('revokes %s delivery before the storage lock settles or fails', async mode => {
  const lock = Promise.withResolvers<void>();
  vi.stubGlobal('navigator', { locks: { request: () => lock.promise } });
  const revoked = vi.fn();
  const unsubscribe = watchDraftIdentityRemoval(revoked);
  try {
    const pending = mode === 'device' ? clearStoredDeviceDrafts('a') : clearStoredDrafts();
    expect(revoked.mock.calls).toEqual([[mode === 'device' ? 'a' : undefined]]);
    lock.reject(new Error('lock unavailable'));
    await pending;
    expect(revoked).toHaveBeenCalledTimes(1);
  } finally { unsubscribe(); }
});

test("drafts round-trip, and an emptied draft is removed", () => {
  writeStoredDrafts({ [key("a")]: "half written", [key("b")]: "second" }, 1000);
  expect(readStoredDrafts(2000)).toEqual({ [key("a")]: "half written", [key("b")]: "second" });
  writeStoredDrafts({ [key("a")]: "", [key("b")]: "second" }, 3000);
  expect(readStoredDrafts(4000)).toEqual({ [key("b")]: "second" });
  writeStoredDrafts({}, 5000);
  expect(window.localStorage.getItem(DRAFT_STORAGE_KEY)).toBeNull();
});

test("an unchanged draft keeps its time and expires from it; an edited draft is refreshed", () => {
  writeStoredDrafts({ [key("a")]: "old", [key("b")]: "edited v1" }, 0);
  writeStoredDrafts({ [key("a")]: "old", [key("b")]: "edited v2" }, DRAFT_MAX_AGE_MS);
  expect(readStoredDrafts(DRAFT_MAX_AGE_MS + 1)).toEqual({ [key("b")]: "edited v2" });
});

test("only the most recently updated drafts are kept, and oversized drafts are not stored", () => {
  const many = Object.fromEntries(Array.from({ length: DRAFT_MAX_ENTRIES }, (_, index) => [key("a", `old-${index}`), "text"]));
  writeStoredDrafts(many, 0);
  writeStoredDrafts({ ...many, [key("a", "fresh")]: "newest", [key("a", "huge")]: "x".repeat(DRAFT_MAX_CHARS + 1) }, 10);
  const stored = readStoredDrafts(20);
  expect(Object.keys(stored)).toHaveLength(DRAFT_MAX_ENTRIES);
  expect(stored[key("a", "fresh")]).toBe("newest");
  expect(stored[key("a", "huge")]).toBeUndefined();
});

test("malformed storage reads as empty and unusable storage is tolerated", () => {
  window.localStorage.setItem(DRAFT_STORAGE_KEY, "{not json");
  expect(readStoredDrafts()).toEqual({});
  window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify({ [key("a")]: { text: 5, at: "x" }, [key("b")]: { text: "ok", at: Date.now() }, [key("c")]: null }));
  expect(readStoredDrafts()).toEqual({ [key("b")]: "ok" });
  window.localStorage.setItem = () => { throw new Error("quota"); };
  expect(() => writeStoredDrafts({ [key("a")]: "text" })).not.toThrow();
});

test("clearing removes stored drafts and blocks later writes until the page reloads", () => {
  writeStoredDrafts({ [key("a")]: "secret" }, 0);
  clearStoredDrafts();
  expect(readStoredDrafts(1)).toEqual({});
  writeStoredDrafts({ [key("a")]: "secret" }, 2);
  expect(readStoredDrafts(3)).toEqual({});
});

test("legacy source metadata survives text edits and reload, then clears with the shared draft", () => {
  const shared = JSON.stringify(["new-session"]);
  const source = JSON.stringify(["a", "new", "p"]);
  writeStoredDrafts({ [shared]: "restored", [source]: "original" }, 1000, { [shared]: { sourceLegacyKey: source } });
  expect(readStoredDraftMetadata(1001)).toEqual({ [shared]: { sourceLegacyKey: source } });
  writeStoredDrafts({ [shared]: "edited", [source]: "original" }, 2000);
  expect(readStoredDraftMetadata(2001)[shared]?.sourceLegacyKey).toBe(source);
  writeStoredDrafts({ [shared]: "" }, 3000, {});
  expect(readStoredDraftMetadata(3001)).toEqual({});
  expect(readStoredDrafts(3001)).toEqual({});
});

test("delayed changes merge other keys but cannot overwrite a later edit or clear", async () => {
  const first = key("a"); const other = key("b");
  await writeDraftChanges([{ key: first, text: "newer" }], 3000, "edit");
  await writeDraftChanges([{ key: other, text: "another session" }], 2000, "edit");
  await writeDraftChanges([{ key: first, text: "older" }], 1000, "edit");
  expect(readStoredDrafts(3000, true)).toEqual({ [first]: "newer", [other]: "another session" });

  await writeDraftChanges([{ key: first, text: "" }], 4000, "edit");
  await writeDraftChanges([{ key: first, text: "late" }], 3500, "edit");
  expect(readStoredDrafts(4000, true)).toEqual({ [other]: "another session" });
});

test("submission only settles the observed revision, including after a same-text re-edit", async () => {
  const first = key("a");
  writeStoredDrafts({ [first]: "same text" }, 1000);
  const basis = readStoredDraftSnapshot(1000).revisions.get(first);
  await writeDraftChanges([{ key: first, text: "intermediate text" }], 2000, "edit");
  await writeDraftChanges([{ key: first, text: "same text" }], 3000, "edit");
  await writeDraftChanges([{ key: first, text: "", basis }], 4000, "settle");
  expect(readStoredDrafts(4000)).toEqual({ [first]: "same text" });

  const latest = readStoredDraftSnapshot(4000).revisions.get(first);
  await writeDraftChanges([{ key: first, text: "", basis: latest }], 5000, "settle");
  expect(readStoredDrafts(5000)).toEqual({});
  await writeDraftChanges([{ key: first, text: "actually edited before the receipt" }], 4500, "edit");
  expect(readStoredDrafts(5000)).toEqual({ [first]: "actually edited before the receipt" });
});

test("the receipt cannot clear a different editing revision with the same clock value", async () => {
  const first = key("a");
  await writeDraftChanges([{ key: first, text: "first" }], 1000, "edit", "first stamp");
  const basis = readStoredDraftSnapshot(1000).revisions.get(first);
  await writeDraftChanges([{ key: first, text: "second" }], 1000, "edit", "second stamp");
  await writeDraftChanges([{ key: first, text: "", basis }], 2000, "settle");
  expect(readStoredDrafts(2000)).toEqual({ [first]: "second" });
});

test("rejected two-key migration retains the source instead of replacing a more recent target", async () => {
  const source = JSON.stringify(["a", "endpoint", "runtime", null]); const target = key("a");
  writeStoredDrafts({ [source]: "pending" }, 1000);
  const { revisions } = readStoredDraftSnapshot(1000);
  await writeDraftChanges([{ key: target, text: "local to another window" }], 2000, "edit");
  await writeDraftChanges([{ key: source, text: "", basis: revisions.get(source) }, { key: target, text: "pending" }], 3000, "settle");
  expect(readStoredDrafts(3000)).toEqual({ [source]: "pending", [target]: "local to another window" });
});

test("automatic recovery can fill a key whose previous text has already expired", async () => {
  const target = key("a"); const source = key("a", "legacy");
  const now = DRAFT_MAX_AGE_MS + 1;
  // 模拟尚未有写入触发过期清扫的存储。
  window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify({ [target]: { text: "expired", at: 0 }, [source]: { text: "original", at: now - 1 } }));
  const { revisions } = readStoredDraftSnapshot(now);
  await writeDraftChanges([{ key: target, text: "original" }, { key: source, text: "", basis: revisions.get(source) }], now, "settle");
  expect(readStoredDrafts(now)).toEqual({ [target]: "original" });
});

test("an evicted deletion marker still prevents older writes from restoring the key", async () => {
  const first = key("a");
  await writeDraftChanges([{ key: first, text: "" }], 1000, "edit");
  const changes = Array.from({ length: DRAFT_MAX_ENTRIES }, (_, index) => ({ key: key("a", `deleted-${index}`), text: "" }));
  await writeDraftChanges(changes, 2000, "edit");
  await writeDraftChanges([{ key: first, text: "late" }], 900, "edit");
  expect(readStoredDrafts(3000, true)).toEqual({});
  expect(readStoredDraftSnapshot(3000).revisions.size).toBe(DRAFT_MAX_ENTRIES);
});

test("unpair and cache clear suppress pre-removal writes from other windows", async () => {
  const now = Date.now(); const unknown = key("a", "elsewhere"); const other = key("b");
  writeStoredDrafts({ [key("a")]: "a", [unknown]: "other tab", [other]: "b" }, now);
  await clearStoredDeviceDrafts("a");
  await writeDraftChanges([{ key: unknown, text: "old queued edit" }], now - 100, "edit");
  expect(readStoredDrafts(now)).toEqual({ [other]: "b" });

  await clearStoredDrafts();
  resetDraftStorageForTest(); // 模拟不是执行清理的窗口。
  await writeDraftChanges([{ key: other, text: "cleared in another window" }], now - 100, "edit");
  expect(readStoredDrafts(now, true)).toEqual({});
});

test("legacy live and stopped text merge once without moving temporary or independent new drafts", async () => {
  const now = Date.now();
  const legacy = JSON.stringify(["a", "endpoint", "old runtime", "session-1"]);
  const duplicate = JSON.stringify(["a", "endpoint", "newer runtime", "session-1"]);
  const provisional = JSON.stringify(["a", "endpoint", "runtime", null]);
  const newTree = JSON.stringify(["a", "new-worktree", "project", "tree"]);
  const stable = key("a");
  writeStoredDrafts({ [legacy]: "  running text  ", [duplicate]: "  running text  ",
    [stable]: "stopped text", [provisional]: "not yet associated", [newTree]: "new session" }, now);
  const expected = { [stable]: "stopped text\n\n  running text  ", [provisional]: "not yet associated", [newTree]: "new session" };
  const before = readStoredDraftSnapshot(now);
  expect(before.drafts).toEqual(expected);
  await persistSessionDraftMigration();
  const physical = JSON.parse(window.localStorage.getItem(DRAFT_STORAGE_KEY)!);
  expect(physical[legacy]).toBeUndefined();
  expect(physical[duplicate]).toBeUndefined();
  expect(readStoredDraftSnapshot(now)).toEqual(before);
  await persistSessionDraftMigration();
  expect(readStoredDrafts(now)).toEqual(expected);
});

test("a late migration or submit receipt cannot overwrite an editing revision made in a different window", async () => {
  const now = Date.now();
  const stable = key("a");
  const legacy = JSON.stringify(["a", "endpoint", "old runtime", "session-1"]);
  writeStoredDrafts({ [legacy]: "original" }, now);
  const before = readStoredDraftSnapshot(now);
  await writeDraftChanges([{ key: stable, text: "kept newer edit" }], now + 1, "edit");
  await persistSessionDraftMigration();
  await writeDraftChanges([{ key: stable, text: "", basis: before.revisions.get(stable) }], now + 2, "settle");
  await writeDraftChanges([{ key: legacy, text: "late old key" }], now + 3, "edit");
  expect(readStoredDrafts(now + 3)).toEqual({ [stable]: "kept newer edit" });
});

test("same-text legacy merging still invalidates stale settlement and retains its new revision", async () => {
  const now = Date.now();
  const stable = key("a");
  const legacy = JSON.stringify(["a", "endpoint", "old runtime", "session-1"]);
  writeStoredDrafts({ [stable]: "same" }, now);
  const before = readStoredDraftSnapshot(now);
  writeStoredDrafts({ [stable]: "same", [legacy]: "same" }, now + 1);
  await writeDraftChanges([{ key: stable, text: "", basis: before.revisions.get(stable) }], now + 2, "settle");
  expect(readStoredDrafts(now + 2)).toEqual({ [stable]: "same" });
  expect(readStoredDraftSnapshot(now + 2).revisions.get(stable)?.at).toBe(now + 1);
});

test("settlement can move a long merged draft but cannot erase its inputs for new oversized content", async () => {
  const now = Date.now();
  const stable = key("a");
  const legacy = JSON.stringify(["a", "endpoint", "old runtime", "session-1"]);
  const destination = key("a", "workspace");
  writeStoredDrafts({ [stable]: "x".repeat(DRAFT_MAX_CHARS), [legacy]: "another stored draft" }, now);
  const merged = readStoredDraftSnapshot(now);
  const text = merged.drafts[stable];
  const source = { key: stable, text: "", basis: merged.revisions.get(stable) };
  await writeDraftChanges([source, { key: destination, text: text + "new content" }], now + 1, "settle");
  expect(readStoredDrafts(now + 1)).toEqual({ [stable]: text });
  await writeDraftChanges([source, { key: destination, text }], now + 2, "settle");
  expect(readStoredDrafts(now + 2)).toEqual({ [destination]: text });
});

test("expired sources and a stable clear do not revive an older legacy draft", async () => {
  const now = Date.now();
  const stable = key("a");
  const legacy = JSON.stringify(["a", "endpoint", "old runtime", "session-1"]);
  const expired = JSON.stringify(["b", "endpoint", "old runtime", "session-1"]);
  window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify({
    [legacy]: { text: "old", at: now - 1 }, [stable]: { text: "", at: now },
    [expired]: { text: "expired", at: now - DRAFT_MAX_AGE_MS - 1 },
  }));
  await persistSessionDraftMigration();
  expect(readStoredDrafts(now)).toEqual({});
  expect(readStoredDraftSnapshot(now).revisions.has(stable)).toBe(true);
});

test("draft keys are matched to their computer by device id only", () => {
  expect(draftBelongsToDevice(key("device-a"), "device-a")).toBe(true);
  expect(draftBelongsToDevice(key("device-b"), "device-a")).toBe(false);
  expect(draftBelongsToDevice("", "device-a")).toBe(false);
  expect(draftBelongsToDevice("not json", "device-a")).toBe(false);
});
