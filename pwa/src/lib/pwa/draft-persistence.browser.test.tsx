import { useState } from "react";
import { expect, test } from "vitest";
import { render } from "vitest-browser-react";
import { DRAFT_STORAGE_KEY, readStoredDrafts, readStoredDraftSnapshot } from "./draft-storage";
import { useDraftPersistence } from "./use-draft-persistence";

const SESSION = JSON.stringify(["computer", "slot", "runtime", "session"]);
const OTHER = JSON.stringify(["computer", "slot", "runtime", "other"]);

function Editor({ name, draftKey = SESSION }: { name: string; draftKey?: string }) {
  const [restored] = useState(readStoredDraftSnapshot);
  const [drafts, setDrafts] = useState(restored.drafts);
  const record = useDraftPersistence(drafts, restored.metadata, restored.revisions);
  const change = (text: string, mode: "edit" | "settle") => {
    const next = { ...drafts, [draftKey]: text };
    record(next, restored.metadata, mode);
    setDrafts(next);
  };
  return <>
    <textarea aria-label={name} value={drafts[draftKey] ?? ""} onChange={(event) => change(event.currentTarget.value, "edit")} />
    <button type="button" onClick={() => change("", "settle")}>Submit {name}</button>
  </>;
}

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
