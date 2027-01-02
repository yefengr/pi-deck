import { useState } from "react";
import { expect, test } from "vitest";
import { render } from "vitest-browser-react";
import { DRAFT_STORAGE_KEY, readStoredDrafts, readStoredDraftSnapshot, watchDraftIdentityRemoval, writeStoredDrafts } from "./draft-storage";
import { sessionDraftKey } from "./session-draft-key";
import { useDraftPersistence } from "./use-draft-persistence";

const SESSION = sessionDraftKey("computer", "slot", "session");
const OTHER = sessionDraftKey("computer", "slot", "other");

function Editor({ name, draftKey = SESSION, check }: { name: string; draftKey?: string; check?: (safe: boolean) => void }) {
  const [restored] = useState(readStoredDraftSnapshot);
  const [drafts, setDrafts] = useState(restored.drafts);
  const { recordDraftChanges: record, draftsSaved } = useDraftPersistence(drafts, restored.metadata, restored.revisions);
  const change = (text: string, mode: "edit" | "settle") => {
    const next = { ...drafts, [draftKey]: text };
    record(next, restored.metadata, mode);
    setDrafts(next);
  };
  return <>
    <textarea aria-label={name} value={drafts[draftKey] ?? ""} onChange={(event) => change(event.currentTarget.value, "edit")} />
    <button type="button" onClick={() => change("", "settle")}>Submit {name}</button>
    {check && <button type="button" onClick={() => check(draftsSaved(drafts))}>Check {name}</button>}
  </>;
}

test('更新只放行可恢复的草稿，写锁未释放或本地版本已被替换时拒绝', async () => {
  writeStoredDrafts({ [SESSION]: 'saved' });
  const results: boolean[] = [];
  const editor = await render(<Editor name="editor" check={safe => results.push(safe)} />);
  const check = editor.getByRole('button', { name: 'Check editor' });
  const release = Promise.withResolvers<void>();
  const locked = Promise.withResolvers<void>();
  const done = navigator.locks.request(DRAFT_STORAGE_KEY, () => { locked.resolve(); return release.promise; });
  try {
    await locked.promise;
    await check.click();
    await editor.getByRole('textbox').fill('new draft');
    await check.click();
    release.resolve();
    await expect.poll(readStoredDrafts).toEqual({ [SESSION]: 'new draft' });
    await check.click();
    writeStoredDrafts({ [SESSION]: 'another tab' });
    await check.click();
    expect(results).toEqual([true, false, true, false]);
  } finally {
    release.resolve(); await done; await editor.unmount(); localStorage.removeItem(DRAFT_STORAGE_KEY);
  }
});

test("windows keep their own input while reload restores the latest edit, not the last page to hide", async () => {
  const a = await render(<Editor name="A" />);
  const b = await render(<Editor name="B" />);
  const other = await render(<Editor name="Other" draftKey={OTHER} />);
  const inputA = a.getByRole("textbox", { name: "A", exact: true });
  const inputB = b.getByRole("textbox", { name: "B", exact: true });
  try {
    await inputA.fill("A typed first");
    await other.getByRole("textbox", { name: "Other" }).fill("another session");
    await inputB.fill("B typed last");
    await expect.poll(readStoredDrafts).toEqual({ [SESSION]: "B typed last", [OTHER]: "another session" });
    await expect.element(inputA).toHaveValue("A typed first");

    window.dispatchEvent(new PageTransitionEvent("pagehide"));
    document.dispatchEvent(new Event("visibilitychange"));
    const reloaded = await render(<Editor name="Reloaded" />);
    await expect.element(reloaded.getByRole("textbox", { name: "Reloaded" })).toHaveValue("B typed last");
    await reloaded.unmount();

    await a.getByRole("button", { name: "Submit A" }).click();
    await expect.element(inputA).toHaveValue("");
    await expect.element(inputB).toHaveValue("B typed last");
    await inputB.fill("");
    await expect.poll(readStoredDrafts).toEqual({ [OTHER]: "another session" });
    window.dispatchEvent(new PageTransitionEvent("pagehide"));
    expect(readStoredDrafts()).toEqual({ [OTHER]: "another session" });
  } finally {
    await a.unmount();
    await b.unmount();
    await other.unmount();
  }
});

test("mount restores the one stable draft and settlement cannot clear a later edit", async () => {
  const legacy = JSON.stringify(["computer", "slot", "previous-runtime", "session"]);
  writeStoredDrafts({ [legacy]: "old live draft", [SESSION]: "stopped draft" });
  const a = await render(<Editor name="existing" />);
  const b = await render(<Editor name="editing" />);
  const input = b.getByRole("textbox", { name: "editing", exact: true });
  try {
    await expect.element(input).toHaveValue("stopped draft\n\nold live draft");
    await expect.poll(() => JSON.parse(localStorage.getItem(DRAFT_STORAGE_KEY)!)[legacy]).toBeUndefined();
    await input.fill("new version");
    await expect.poll(readStoredDrafts).toEqual({ [SESSION]: "new version" });
    await a.getByRole("button", { name: "Submit existing" }).click();
    const reloaded = await render(<Editor name="reloaded" />);
    await expect.element(reloaded.getByRole("textbox", { name: "reloaded" })).toHaveValue("new version");
    await reloaded.unmount();
  } finally {
    await a.unmount();
    await b.unmount();
    localStorage.removeItem(DRAFT_STORAGE_KEY);
  }
});

test("identity removal in another browsing context invalidates only the relevant in-memory drafts", async () => {
  const frame = document.body.appendChild(document.createElement("iframe"));
  const frameWindow = frame.contentWindow as Window & typeof globalThis;
  const storageUrl = new URL("./draft-storage.ts", import.meta.url).href;
  const otherStorage = await frameWindow.eval(`import(${JSON.stringify(storageUrl)})`) as typeof import("./draft-storage");
  const removals: Array<string | undefined> = [];
  const stop = watchDraftIdentityRemoval((deviceId) => removals.push(deviceId));
  try {
    await otherStorage.clearStoredDeviceDrafts("computer");
    await expect.poll(() => removals).toEqual(["computer"]);
    await otherStorage.clearStoredDrafts();
    await expect.poll(() => removals).toEqual(["computer", undefined]);
  } finally {
    stop();
    frame.remove();
    localStorage.removeItem(DRAFT_STORAGE_KEY);
  }
});

test("an origin lock held in another browsing context serializes competing edits and clearing", async () => {
  const frame = document.body.appendChild(document.createElement("iframe"));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const frameWindow = frame.contentWindow as Window & typeof globalThis;
  const storageUrl = new URL("./draft-storage.ts", import.meta.url).href;
  const otherStorage = await frameWindow.eval(`import(${JSON.stringify(storageUrl)})`) as typeof import("./draft-storage");
  const oldEdit = otherStorage.draftEditTime();
  const blocking = frameWindow.navigator.locks.request(DRAFT_STORAGE_KEY, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const a = await render(<Editor name="first" />);
  const b = await render(<Editor name="second" />);
  const other = await render(<Editor name="other" draftKey={OTHER} />);
  try {
    await a.getByRole("textbox", { name: "first", exact: true }).fill("pending old edit");
    const inputB = b.getByRole("textbox", { name: "second", exact: true });
    await inputB.fill("pending newer edit");
    await inputB.fill("");
    await other.getByRole("textbox", { name: "other", exact: true }).fill("keep this");
    expect(readStoredDrafts()).toEqual({});
    release.resolve();
    await expect.poll(readStoredDrafts).toEqual({ [OTHER]: "keep this" });
    // 独立浏览上下文中积压的旧改动直到清空后才请求写入。
    await otherStorage.writeDraftChanges([{ key: SESSION, text: "must not come back" }], oldEdit, "edit");
    expect(readStoredDrafts()).toEqual({ [OTHER]: "keep this" });
    expect(otherStorage.readStoredDrafts()).toEqual({ [OTHER]: "keep this" });
    await expect.element(a.getByRole("textbox", { name: "first", exact: true })).toHaveValue("pending old edit");
    const reloaded = await render(<Editor name="after clear" />);
    await expect.element(reloaded.getByRole("textbox", { name: "after clear" })).toHaveValue("");
    await reloaded.unmount();
  } finally {
    release.resolve();
    await blocking;
    frame.remove();
    await a.unmount();
    await b.unmount();
    await other.unmount();
  }
});
