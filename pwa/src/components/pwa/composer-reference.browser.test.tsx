import { useState, type ComponentProps } from "react";
import type { WireCommand } from "@pi-deck/protocol/session";
import { beforeEach, expect, test, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { isAppleKeyboard } from "@/lib/pwa/keyboard-shortcuts";
import { renderPwa } from "@/test/browser/render";
import type { ComposerAttachmentItem } from "./attachment-cards";
import { MessageComposer } from "./message-composer";
import { PwaUiProvider } from "./pwa-ui-provider";

const review = { name: "skill:review", source: "skill", description: "Review the proposed changes." } as const;
const audit = { name: "skill:audit", source: "skill" } as const;
const daily = { name: "daily", source: "prompt" } as const;
const report = { name: "report", source: "extension" } as const;
const commands = [review, audit, daily, report] as const satisfies readonly WireCommand[];
const reviewPrefix = "/skill:review ";
const body = "正文";
const noop = () => {};

type ComposerProps = ComponentProps<typeof MessageComposer>;
type Catalog = Pick<ComposerProps, "commands" | "commandsStatus" | "showSessionNameCommand">;
type HarnessProps = Catalog & {
  initialDraft?: string;
  onSend: ComposerProps["onSend"];
  onSubmitDraft: (draft: string) => void;
  onAddFiles: (files: File[]) => void;
  onCommandMenuOpen: () => void;
};

function ReferenceHarness({ initialDraft = "", onSend, onSubmitDraft, onAddFiles, onCommandMenuOpen, ...catalog }: HarnessProps) {
  const [draft, setDraft] = useState(initialDraft);
  const [attachments, setAttachments] = useState<ComposerAttachmentItem[]>([]);
  return <div style={{ position: "fixed", inset: "auto 0 0" }}>
    <MessageComposer {...catalog} hideBuiltins enterSends={false} modelSettingsEnabled={false}
      draft={draft} onDraftChange={setDraft} onSend={(...args) => { onSubmitDraft(draft); return onSend(...args); }}
      attachments={attachments} canAttach sendingAttachments={false} isOnline isWorking={false} stopping={false}
      onAddFiles={files => {
        onAddFiles(files);
        const items = files.map(file => ({ id: crypto.randomUUID(), fileName: file.name, byteLength: file.size, status: "draft" as const }));
        setAttachments(current => [...current, ...items]);
      }}
      onRemoveAttachment={id => setAttachments(current => current.filter(item => item.id !== id))}
      onRetryAttachment={noop} onStop={noop} commandModels={[]} commandCurrentModel={null} commandCurrentModelFallback={null}
      commandThinking={null} commandPendingAction={null} onSetModel={noop} onSetThinking={noop} onCommandsOpen={noop}
      onCommandMenuOpen={onCommandMenuOpen} onCompactSession={noop} />
  </div>;
}

async function setup(initialDraft = "", catalog: Catalog = { commands, commandsStatus: "success" }) {
  const onSend = vi.fn<ComposerProps["onSend"]>();
  const onSubmitDraft = vi.fn<(draft: string) => void>();
  const onAddFiles = vi.fn<(files: File[]) => void>();
  const onCommandMenuOpen = vi.fn();
  const view = (next: Catalog) => <ReferenceHarness {...next} initialDraft={initialDraft}
    onSend={onSend} onSubmitDraft={onSubmitDraft} onAddFiles={onAddFiles} onCommandMenuOpen={onCommandMenuOpen} />;
  const screen = await renderPwa(view(catalog));
  const textbox = screen.getByRole("textbox");
  const input = textbox.element() as HTMLTextAreaElement;
  const menu = screen.getByRole("region", { name: "Pi commands", exact: true });
  const choice = (name: string) => menu.getByRole("button", { name: `/${name}`, exact: true });
  const openMenu = async () => {
    await screen.getByRole("button", { name: "Pi commands", exact: true }).click();
    await expect.element(menu).toBeVisible();
  };
  const reference = () => document.querySelector<HTMLButtonElement>("button.pwa-draft-reference");
  const assertDraft = async (raw: string, label?: string) => {
    await expect.element(textbox).toHaveValue(raw);
    if (label === undefined) await expect.poll(reference).toBeNull();
    else {
      await expect.poll(() => reference()?.textContent?.trim()).toBe(label);
      await expect.element(page.elementLocator(reference()!)).toBeVisible();
    }
  };
  const openDetails = async () => {
    await page.elementLocator(reference()!).click();
    const dialog = screen.getByRole("dialog");
    await expect.element(dialog).toBeVisible();
    return dialog;
  };
  const send = () => screen.getByRole("button", { name: "Send message" }).click();
  const addAttachment = screen.getByRole("button", { name: "Add attachments" });
  const replaceCatalog = (next: Catalog) => screen.rerender(<PwaUiProvider><div className="pwa-root">{view(next)}</div></PwaUiProvider>);
  return { screen, textbox, input, menu, choice, openMenu, assertDraft, openDetails, addAttachment, send, replaceCatalog,
    onSend, onSubmitDraft, onAddFiles, onCommandMenuOpen };
}

function insertText(input: HTMLTextAreaElement, value: string) {
  input.focus();
  expect(document.execCommand("insertText", false, value)).toBe(true);
}

function fileTransfer(file: File) {
  const data = new DataTransfer();
  data.items.add(file);
  return data;
}

function selectFile(input: HTMLTextAreaElement, file: File) {
  const chooser = input.form!.querySelector<HTMLInputElement>('input[type="file"]')!;
  chooser.files = fileTransfer(file).files;
  chooser.dispatchEvent(new Event("change", { bubbles: true }));
}

function pasteFile(input: HTMLTextAreaElement, file: File) {
  input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: fileTransfer(file), bubbles: true, cancelable: true }));
}

function dropFile(input: HTMLTextAreaElement, file: File) {
  const dataTransfer = fileTransfer(file);
  for (const type of ["dragenter", "dragover", "drop"]) {
    input.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
  }
}

beforeEach(async () => { await page.viewport(1280, 900); });

test.each([390, 1280])("keeps /name editable until selection, then shows just name at %ipx", async width => {
  await page.viewport(width, 844);
  const h = await setup("", { commands, commandsStatus: "success", showSessionNameCommand: true });
  try {
    h.input.focus();
    await userEvent.keyboard("/name");
    await h.assertDraft("/name");
    const choice = h.menu.getByRole("button", { name: /^\/name / });
    await expect.element(choice).toBeVisible();
    expect(choice.element().querySelector("code")?.textContent).toBe("name");
    await choice.click();
    await h.assertDraft("/name ", "name");
    await expect.element(h.menu).not.toBeInTheDocument();
    expect(h.input.selectionStart).toBe("/name ".length);
    insertText(h.input, body);
    await h.assertDraft(`/name ${body}`, "name");
    const dialog = await h.openDetails();
    expect(dialog.element().querySelector(".pwa-confirm-title")?.textContent).toBe("name");
    expect(dialog.element().querySelector(".pwa-confirm-title .lucide-pencil")).not.toBeNull();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    await h.send();
    expect(h.onSubmitDraft.mock.calls).toEqual([[`/name ${body}`]]);
  } finally { await h.screen.unmount(); }
});

test("undoes and redoes text and reference edits in native order in one draft", async () => {
  const h = await setup();
  try {
    insertText(h.input, body);
    await h.assertDraft(body);
    await h.openMenu();
    await expect.element(h.choice(daily.name)).toBeDisabled();
    await expect.element(h.choice(report.name)).toBeDisabled();
    await h.choice(review.name).click();
    await h.assertDraft(reviewPrefix + body, "review");

    h.input.focus();
    h.input.setSelectionRange(h.input.value.length, h.input.value.length);
    await userEvent.keyboard("!");
    const continued = `${body}!`;
    await h.assertDraft(reviewPrefix + continued, "review");
    await h.openMenu();
    await h.choice(audit.name).click();
    const auditPrefix = "/skill:audit ";
    await h.assertDraft(auditPrefix + continued, "audit");
    h.input.focus();
    h.input.setSelectionRange(auditPrefix.length, auditPrefix.length);
    await userEvent.keyboard("{Backspace}");
    await h.assertDraft(continued);
    expect([h.input.selectionStart, h.input.selectionEnd]).toEqual([0, 0]);

    // 菜单改动和键入共用同一个浏览器事务序列，不能只撤正文或把两次菜单操作合并。
    const stages: [raw: string, label?: string][] = [
      [""], [body], [reviewPrefix + body, "review"], [reviewPrefix + continued, "review"], [auditPrefix + continued, "audit"],
    ];
    const modifier = isAppleKeyboard() ? "Meta" : "Control";
    await userEvent.keyboard(`{${modifier}>}z{/${modifier}}`);
    await h.assertDraft(auditPrefix + continued, "audit");
    for (const stage of stages.slice(0, -1).reverse()) {
      expect(document.execCommand("undo")).toBe(true);
      await h.assertDraft(...stage);
    }
    for (const stage of stages.slice(1)) {
      expect(document.execCommand("redo")).toBe(true);
      await h.assertDraft(...stage);
    }
    await userEvent.keyboard(`{${modifier}>}{Shift>}z{/Shift}{/${modifier}}`);
    await h.assertDraft(continued);
    expect([h.input.selectionStart, h.input.selectionEnd]).toEqual([0, 0]);
    expect(h.onSend).not.toHaveBeenCalled();
  } finally { await h.screen.unmount(); }
});

test('copies the original invocation and cuts and pastes only the selected text', async () => {
  const h = await setup(reviewPrefix + body);
  const modifier = isAppleKeyboard() ? 'Meta' : 'Control';
  const shortcut = (key: string) => userEvent.keyboard(`{${modifier}>}${key}{/${modifier}}`);
  try {
    h.input.focus();
    h.input.setSelectionRange(reviewPrefix.length, reviewPrefix.length + 1);
    await shortcut('x');
    await h.assertDraft(reviewPrefix + '文', 'review');
    await shortcut('v');
    await h.assertDraft(reviewPrefix + body, 'review');
    await shortcut('a');
    await shortcut('c');
    await userEvent.keyboard('{Backspace}');
    await h.assertDraft('');
    await shortcut('v');
    await h.assertDraft(reviewPrefix + body, 'review');
    expect(h.input.selectionStart).toBe(h.input.value.length);
  } finally { await h.screen.unmount(); }
});

test('keeps a long reference on the first line and scrolls with the text at narrow width and extra large size', async () => {
  await page.viewport(320, 640);
  const long = { name: `skill:${'very-long-'.repeat(11)}review`, source: 'skill' } as const;
  const prefix = `/${long.name} `;
  const h = await setup(prefix + '首段正文', { commands: [long], commandsStatus: 'success' });
  try {
    document.documentElement.setAttribute('data-pwa-text-size', 'xlarge');
    await h.assertDraft(prefix + '首段正文', long.name.slice(6));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const style = getComputedStyle(h.input);
    const line = parseFloat(style.lineHeight);
    const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const opener = document.querySelector<HTMLButtonElement>('.pwa-draft-reference')!;
    expect(opener.clientHeight).toBeGreaterThanOrEqual(44);
    expect(opener.getBoundingClientRect().right).toBeLessThan(h.input.getBoundingClientRect().right);
    expect(h.input.scrollWidth).toBe(h.input.clientWidth);
    expect(Math.round((h.input.scrollHeight - padding) / line)).toBe(2);
    h.input.focus();
    h.input.setSelectionRange(h.input.value.length, h.input.value.length);
    insertText(h.input, '\n正文'.repeat(12));
    await expect.poll(() => h.input.scrollHeight > h.input.clientHeight).toBe(true);
    h.input.scrollTop = h.input.scrollHeight;
    await expect.poll(() => opener.getBoundingClientRect().bottom <= h.input.getBoundingClientRect().top).toBe(true);
    h.input.scrollTop = 0;
    await expect.poll(() => opener.getBoundingClientRect().bottom > h.input.getBoundingClientRect().top).toBe(true);
  } finally { document.documentElement.removeAttribute('data-pwa-text-size'); await h.screen.unmount(); }
});

test("removes only the reference on beforeinput backward deletion at the start of the body", async () => {
  await page.viewport(390, 844);
  const h = await setup("/skill:review");
  try {
    h.input.focus();
    h.input.setSelectionRange(h.input.value.length, h.input.value.length);
    await userEvent.keyboard(" ");
    await h.assertDraft(reviewPrefix, "review");
    insertText(h.input, body);
    await h.assertDraft(reviewPrefix + body, "review");
    h.input.setSelectionRange(reviewPrefix.length, reviewPrefix.length);
    const deletion = new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true });
    h.input.dispatchEvent(deletion);
    expect(deletion.defaultPrevented).toBe(true);
    await h.assertDraft(body);
    expect([h.input.selectionStart, h.input.selectionEnd]).toEqual([0, 0]);
    expect(h.onSend).not.toHaveBeenCalled();
  } finally { await h.screen.unmount(); }
});

test("confirms an exact invocation after IME commits, not while it is composing", async () => {
  const h = await setup("/skill:review");
  try {
    const cursor = h.input.value.length;
    h.input.focus();
    h.input.setSelectionRange(cursor, cursor);
    await cdp().send("Input.imeSetComposition", { text: " ", selectionStart: 1, selectionEnd: 1 });
    await h.assertDraft(reviewPrefix);
    expect([h.input.selectionStart, h.input.selectionEnd]).toEqual([reviewPrefix.length, reviewPrefix.length]);
    expect(h.onSend).not.toHaveBeenCalled();
    await cdp().send("Input.insertText", { text: " " });
    await h.assertDraft(reviewPrefix, "review");
    await cdp().send('Input.imeSetComposition', { text: 'zhengwen', selectionStart: 8, selectionEnd: 8 });
    await h.assertDraft(reviewPrefix + 'zhengwen', 'review');
    await cdp().send("Input.insertText", { text: body });
    await h.assertDraft(reviewPrefix + body, "review");
    await h.send();
    expect(h.onSubmitDraft.mock.calls).toEqual([[reviewPrefix + body]]);
    expect(h.onSend.mock.calls).toEqual([[{ name: review.name, source: review.source }]]);
  } finally { await h.screen.unmount(); }
});

test.each([
  { scenario: "Tab", prefix: "/skill:review", separator: "\t" },
  { scenario: "newline", prefix: "/skill:review", separator: "\n" },
  { scenario: "non-ASCII space", prefix: "/skill:review", separator: "\u3000" },
  { scenario: "name prefix", prefix: "/skill:rev", separator: " " },
  { scenario: "different case", prefix: "/skill:Review", separator: " " },
])("does not confirm a reference for $scenario", async ({ prefix, separator }) => {
  const h = await setup(prefix);
  try {
    h.input.focus();
    h.input.setSelectionRange(prefix.length, prefix.length);
    if (separator === "\n") await userEvent.keyboard("{Enter}");
    else if (separator === " ") await userEvent.keyboard(" ");
    else {
      if (separator === "\t") {
        await userEvent.keyboard("{Tab}");
        await h.assertDraft(prefix);
      }
      insertText(h.input, separator);
    }
    await h.assertDraft(prefix + separator);
    expect(h.onSend).not.toHaveBeenCalled();
  } finally { await h.screen.unmount(); }
});

test("a late catalog neither confirms the draft nor changes its selection, and the original command still sends", async () => {
  const h = await setup("", { commands: [], commandsStatus: "idle" });
  try {
    const raw = reviewPrefix + body;
    insertText(h.input, raw);
    await h.assertDraft(raw);
    expect(h.onCommandMenuOpen).toHaveBeenCalledOnce();
    await h.replaceCatalog({ commands: [], commandsStatus: "loading" });
    h.input.setSelectionRange(reviewPrefix.length, raw.length);
    await h.replaceCatalog({ commands, commandsStatus: "success" });
    await h.assertDraft(raw);
    await expect.element(h.textbox).toHaveFocus();
    expect([h.input.selectionStart, h.input.selectionEnd]).toEqual([reviewPrefix.length, raw.length]);
    expect(h.onCommandMenuOpen).toHaveBeenCalledOnce();
    expect(h.onSend).not.toHaveBeenCalled();
    await h.send();
    expect(h.onSubmitDraft.mock.calls).toEqual([[raw]]);
    expect(h.onSend.mock.calls).toEqual([[]]);
  } finally { await h.screen.unmount(); }
});

test('Escape closes the reference dialog and restores focus and scroll without changing the draft', async () => {
  const h = await setup(reviewPrefix + body);
  try {
    const details = await h.openDetails();
    expect(details.element().closest('.pwa-root')?.contains(h.input)).toBe(true);
    expect(details.element().closest('.pwa-composer')).toBeNull();
    await expect.poll(() => document.body.hasAttribute('data-scroll-locked')).toBe(true);
    await userEvent.keyboard('{Escape}');
    await expect.element(details).not.toBeInTheDocument();
    await expect.poll(() => document.body.hasAttribute('data-scroll-locked')).toBe(false);
    await expect.poll(() => document.activeElement?.classList.contains('pwa-draft-reference')).toBe(true);
    await h.assertDraft(reviewPrefix + body, 'review');
  } finally { await h.screen.unmount(); }
});

test('touch removal from details returns to commands without requesting a keyboard and is undoable', async () => {
  await page.viewport(390, 844);
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true });
  const h = await setup(reviewPrefix + body);
  const modes: string[] = [];
  h.input.addEventListener('focus', () => modes.push(h.input.inputMode));
  try {
    const details = await h.openDetails();
    await details.getByRole('button', { name: 'Remove reference' }).click();
    await h.assertDraft(body);
    await expect.element(h.screen.getByRole('button', { name: 'Pi commands', exact: true })).toHaveFocus();
    expect(modes).toEqual(['none']);
    expect(h.input.hasAttribute('inputmode')).toBe(false);
    h.input.focus();
    expect(document.execCommand('undo')).toBe(true);
    await h.assertDraft(reviewPrefix + body, 'review');
  } finally {
    await h.screen.unmount();
    await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
  }
});

test.each([390, 1280])('undoes insertion over an existing body from the toolbar at %ipx', async width => {
  await page.viewport(width, 844);
  const h = await setup();
  try {
    insertText(h.input, body);
    await h.openMenu();
    await h.choice(review.name).click();
    await h.assertDraft(reviewPrefix + body, 'review');
    h.input.focus();
    expect(document.execCommand('undo')).toBe(true);
    await h.assertDraft(body);
    expect(document.execCommand('redo')).toBe(true);
    await h.assertDraft(reviewPrefix + body, 'review');
  } finally { await h.screen.unmount(); }
});

test("opens reference details, removes only the reference, and changes it through the command menu", async () => {
  const h = await setup("/skill:review");
  try {
    h.input.focus();
    h.input.setSelectionRange(h.input.value.length, h.input.value.length);
    await userEvent.keyboard(" ");
    await h.assertDraft(reviewPrefix, "review");
    insertText(h.input, body);
    await h.assertDraft(reviewPrefix + body, "review");
    const removeDetails = await h.openDetails();
    await expect.element(removeDetails.getByText(review.description)).toBeVisible();
    await removeDetails.getByRole("button", { name: "Remove reference", exact: true }).click();
    await expect.element(removeDetails).not.toBeInTheDocument();
    await h.assertDraft(body);

    await h.openMenu();
    await h.choice(review.name).click();
    await h.assertDraft(reviewPrefix + body, "review");
    const changeDetails = await h.openDetails();
    await changeDetails.getByRole("button", { name: "Change reference", exact: true }).click();
    await expect.element(changeDetails).not.toBeInTheDocument();
    await expect.element(h.menu).toBeVisible();
    await h.choice(report.name).click();
    await h.assertDraft(`/report ${body}`, "report");
    expect(h.onSend).not.toHaveBeenCalled();
    await h.send();
    expect(h.onSubmitDraft.mock.calls).toEqual([[`/report ${body}`]]);
    expect(h.onSend.mock.calls).toEqual([[{ name: report.name, source: report.source }]]);
  } finally { await h.screen.unmount(); }
});

test.each([daily, report])("blocks file selection, paste and drop while a $source is confirmed", async command => {
  const h = await setup();
  try {
    await h.openMenu();
    await h.choice(command.name).click();
    const prefix = `/${command.name} `;
    await h.assertDraft(prefix, command.name);
    insertText(h.input, body);
    await h.assertDraft(prefix + body, command.name);
    await expect.element(h.addAttachment).toBeDisabled();
    // 模拟系统选择器迟来的 change，以及绕过加号按钮的文件输入。
    selectFile(h.input, new File(["chosen"], "selected.txt"));
    pasteFile(h.input, new File(["pasted"], "pasted.txt"));
    dropFile(h.input, new File(["dropped"], "dropped.txt"));
    expect(h.onAddFiles).not.toHaveBeenCalled();
    await h.assertDraft(prefix + body, command.name);
    expect(h.onSend).not.toHaveBeenCalled();
    await h.send();
    expect(h.onSubmitDraft.mock.calls).toEqual([[prefix + body]]);
    expect(h.onSend.mock.calls).toEqual([[{ name: command.name, source: command.source }]]);
  } finally { await h.screen.unmount(); }
});

test("keeps existing and new files with a skill while blocking changes to a template or extension", async () => {
  const h = await setup();
  const selected = new File(["chosen"], "selected.txt");
  const pasted = new File(["pasted"], "pasted.txt");
  const dropped = new File(["dropped"], "dropped.txt");
  const removeFile = (file: File) => h.screen.getByRole("button", { name: `Remove ${file.name}`, exact: true });
  try {
    selectFile(h.input, selected);
    await expect.element(removeFile(selected)).toBeVisible();
    await h.openMenu();
    await expect.element(h.choice(daily.name)).toBeDisabled();
    await expect.element(h.choice(report.name)).toBeDisabled();
    await h.choice(review.name).click();
    await h.assertDraft(reviewPrefix, "review");
    insertText(h.input, body);
    await h.assertDraft(reviewPrefix + body, "review");
    await expect.element(h.addAttachment).toBeEnabled();
    pasteFile(h.input, pasted);
    dropFile(h.input, dropped);
    expect(h.onAddFiles.mock.calls).toEqual([[[selected]], [[pasted]], [[dropped]]]);

    await h.openMenu();
    await expect.element(h.choice(daily.name)).toBeDisabled();
    await expect.element(h.choice(report.name)).toBeDisabled();
    await h.choice(audit.name).click();
    await h.assertDraft(`/skill:audit ${body}`, "audit");
    for (const file of [selected, pasted, dropped]) await expect.element(removeFile(file)).toBeVisible();
    expect(h.onSend).not.toHaveBeenCalled();
  } finally { await h.screen.unmount(); }
});
