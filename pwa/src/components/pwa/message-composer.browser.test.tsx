import { useLayoutEffect, useState, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { finishCssTransitions } from "@/test/browser/motion";
import { Drawer, Menu, Modal } from "@mantine/core";
import { useComposerOverlay } from "./composer-overlay";
import type { WireCommand } from "@pi-deck/protocol/session";
import { ENTER_SENDS_STORAGE_KEY, isAppleKeyboard, useEnterSends } from "@/lib/pwa/keyboard-shortcuts";
import { cdp, page, userEvent } from "vitest/browser";
import { renderPwa } from "@/test/browser/render";
import { MOBILE_LAYOUT_QUERY, TOUCH_INPUT_QUERY } from "@/lib/ui/viewport-queries";
import { PwaUiProvider } from "./pwa-ui-provider";
import { PwaAppShell } from "./pwa-app-shell";
import type { ThinkingLevel, WireModel } from "@/lib/pi-deck/types";
import { MessageComposer } from "./message-composer";
import type { ModelListStatus } from "./composer-command-menu";
import type { ComposerAttachmentItem } from "./attachment-cards";
import type { OperationHint } from "@/lib/pwa/operation-feedback";

const model: WireModel = {
  id: "claude-sonnet-4",
  name: "Claude Sonnet 4",
  provider: "anthropic",
  reasoning: true,
  context_window: 200_000,
  vision: true,
};

const commands = [
  { name: "skill:FrontEnd", source: "skill" },
  { name: "skill:Test", source: "skill" },
  { name: "Daily", source: "prompt" },
] as const satisfies readonly WireCommand[];

type ComposerHarnessProps = {
  initialDraft?: string;
  initialWorking?: boolean;
  canAttach?: boolean;
  sendReady?: boolean;
  keyboardPreferences?: boolean;
  enterSends?: boolean;
  attachmentNotice?: string;
  operationHint?: OperationHint | null;
  commandModels?: WireModel[];
  commandModelsStatus?: ModelListStatus;
  commandCurrentModel?: WireModel | null;
  commandCurrentModelFallback?: string | null;
  commands?: readonly WireCommand[];
  onCommandsOpen?: () => void;
  onCompactSession?: (prefix?: string) => boolean | void;
  onSend?: () => void | Promise<void>;
  /** 与正式应用一样在发送成功后清空草稿。 */
  clearOnSend?: boolean;
  onStop?: () => void;
  onAddFiles?: (files: File[]) => void;
  onSetModel?: (nextModel: WireModel) => void;
  onSetThinking?: (level: ThinkingLevel) => void;
};

function attachmentFrom(source: File): ComposerAttachmentItem {
  return { id: crypto.randomUUID(), fileName: source.name, byteLength: source.size, status: "draft" };
}

function ComposerHarness({
  initialDraft = "",
  initialWorking = false,
  canAttach = true,
  sendReady = true,
  keyboardPreferences = false,
  enterSends,
  attachmentNotice,
  operationHint,
  commandModels = [model],
  commandModelsStatus,
  commandCurrentModel = model,
  commandCurrentModelFallback = null,
  commands,
  onCommandsOpen = () => {},
  onCompactSession = () => {},
  onSend = () => {},
  clearOnSend = false,
  onStop = () => {},
  onAddFiles = () => {},
  onSetModel = () => {},
  onSetThinking = () => {},
}: ComposerHarnessProps) {
  const [draft, setDraft] = useState(initialDraft);
  const [ready, setReady] = useState(sendReady);
  const [attachments, setAttachments] = useState<ComposerAttachmentItem[]>([]);
  const [isOnline, setIsOnline] = useState(true);
  const [isWorking, setIsWorking] = useState(initialWorking);
  const [stopping, setStopping] = useState(false);
  const [sendingImage, setSendingImage] = useState(false);
  const [pendingAction, setPendingAction] = useState<"model_set" | null>(null);
  const [thinking, setThinking] = useState<ThinkingLevel>("medium");

  const addFiles = (files: File[]) => {
    onAddFiles(files);
    setAttachments(current => [...current, ...files.map(attachmentFrom)]);
  };

  return (
    <>
      <button type="button">Outside composer</button>
      <button type="button" data-testid="composer-ready" hidden onClick={() => setReady(true)} />
      {keyboardPreferences ? <KeyboardPreferenceControls /> : null}
      <button type="button" data-testid="composer-set-draft" hidden onClick={() => setDraft("Continue this task")} />
      <button type="button" data-testid="composer-toggle-working" hidden onClick={() => setIsWorking((current) => !current)} />
      <button type="button" data-testid="composer-set-stopping" hidden onClick={() => setStopping(true)} />
      <button type="button" data-testid="composer-set-attachment" hidden onClick={() => setAttachments([attachmentFrom(new File(["image"], "Queued image", { type: "image/png" }))])} />
      <button type="button" data-testid="composer-set-sending-image" hidden onClick={() => setSendingImage(true)} />
      <button type="button" data-testid="composer-go-offline" hidden onClick={() => setIsOnline(false)} />
      <button type="button" data-testid="composer-set-command-pending" hidden onClick={() => setPendingAction("model_set")} />
      {/* 和工作区一样停在底部，给只向上打开的菜单留出真实空间。 */}
      <div style={{ position: "fixed", inset: "auto 0 0" }}><MessageComposer
        enterSends={enterSends}
        attachments={attachments}
        canAttach={isOnline && canAttach}
        sendingAttachments={sendingImage}
        attachmentNotice={attachmentNotice ? { text: attachmentNotice, tone: "error", busy: false } : null}
        operationHint={operationHint}
        isOnline={isOnline}
        sendReady={ready}
        isWorking={isWorking}
        stopping={stopping}
        draft={draft}
        onDraftChange={setDraft}
        onSend={clearOnSend ? async () => { await onSend(); setDraft(""); } : onSend}
        onStop={onStop}
        onAddFiles={addFiles}
        onRemoveAttachment={id => setAttachments(current => current.filter(item => item.id !== id))}
        onRetryAttachment={() => {}}
        commandModels={commandModels}
        commandModelsStatus={commandModelsStatus}
        commandCurrentModel={commandCurrentModel}
        commandCurrentModelFallback={commandCurrentModelFallback}
        commandThinking={thinking} commandAvailableThinkingLevels={commandCurrentModel ? ["off", "low", "medium", "high", "xhigh"] : null}
        commandPendingAction={pendingAction}
        commands={commands}
        onCompactSession={prefix => {
          const accepted = onCompactSession(prefix) !== false;
          if (accepted && prefix !== undefined) setDraft(value => value === prefix ? "" : value);
          return accepted;
        }}
        onSetModel={onSetModel}
        onSetThinking={level => { setThinking(level); onSetThinking(level); }}
        onCommandsOpen={onCommandsOpen}
      /></div>
    </>
  );
}

function KeyboardPreferenceControls() {
  const [enterSends, setEnterSends] = useEnterSends();
  return <button type="button" data-testid="composer-toggle-enter-sends" hidden onClick={() => setEnterSends(!enterSends)} />;
}

function dispatchEnter(input: HTMLTextAreaElement, options: KeyboardEventInit = {}, prevented = false) {
  const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...options });
  if (prevented) event.preventDefault();
  input.dispatchEvent(event);
  return event;
}

function ContractTray({ height }: { height: number }) {
  const { opened, setOpened } = useComposerOverlay();
  return <div data-testid="contract-tray" style={{ height }}>
    {(["computer", "project"] as const).map(kind => <Menu key={kind} opened={opened === kind} onChange={open => { if (open || opened === kind) setOpened(open ? kind : null); }} position="top-start" withinPortal portalProps={{ target: ".pwa-root" }}>
      <Menu.Target><button type="button">{kind}</button></Menu.Target>
      <Menu.Dropdown inert={opened !== kind}><Menu.Item>{kind} choice</Menu.Item></Menu.Dropdown>
    </Menu>)}
  </div>;
}

function ContractComposer({ overrides = {} }: { overrides?: Partial<ComponentProps<typeof MessageComposer>> }) {
  const [scope, setScope] = useState("a");
  const [shown, setShown] = useState(true);
  const [height, setHeight] = useState(80);
  const [draft, setDraft] = useState("");
  const noop = () => {};
  return <>
    <button type="button" onClick={() => setScope(value => value === "a" ? "b" : "a")}>Switch scope</button>
    <button type="button" onClick={() => setShown(false)}>Remove composer</button>
    <button type="button" onClick={() => setHeight(120)}>Grow tray</button>
    {shown ? <div style={{ position: "fixed", inset: "auto 0 0" }}><MessageComposer
      enterSends attachments={[]} canAttach sendingAttachments={false} isOnline isWorking={false} stopping={false}
      draft={draft} onDraftChange={setDraft} onSend={noop} onStop={noop} onAddFiles={noop} onRemoveAttachment={noop} onRetryAttachment={noop}
      commandModels={[model]} commandCurrentModel={model} commandCurrentModelFallback={null} commandThinking="medium" commandPendingAction={null}
      onCompactSession={noop} onSetModel={noop} onSetThinking={noop} onCommandsOpen={noop}
      menuScopeKey={scope} topTray={<ContractTray height={height} />} {...overrides}
    /></div> : null}
  </>;
}

beforeEach(async () => { await page.viewport(1280, 900); });

test.each(["/provider", "/provider list", "/provider group"])("sends %s as ordinary text without opening management", async draft => {
  const onSend = vi.fn();
  const onProvider = vi.fn();
  const screen = await renderPwa(<ContractComposer overrides={{ draft, onSend, onProvider }} />);
  try {
    await screen.getByRole("button", { name: "Send message" }).click();
    expect(onSend).toHaveBeenCalledOnce();
    expect(onProvider).not.toHaveBeenCalled();
  } finally { await screen.unmount(); }
});

test.each([1280, 390])("keeps the display channel on the trigger, independent of model selection at %ipx", async width => {
  await page.viewport(width, 900);
  const onSetModel = vi.fn();
  const other = { ...model, id: "older-model", name: "Saved model" };
  const screen = await renderPwa(<ContractComposer overrides={{
    commandModels: [model, other], commandButtonPresentation: { modelName: other.name, thinking: "high" },
    displayChannel: "Confirmed route", onSetModel,
  }} />);
  try {
    const label = "Model and thinking settings, current Saved model, thinking level high, channel Confirmed route";
    const trigger = screen.getByRole("button", { name: label, exact: true });
    await expect.element(trigger).toHaveAttribute("title", label);
    expect(trigger.element().textContent).toBe(other.name);
    const channel = screen.getByText("Confirmed route", { exact: true });
    await expect.element(channel).not.toBeInTheDocument();
    await trigger.click();
    const menu = screen.getByRole("region", { name: "Model and thinking", exact: true });
    await expect.element(menu.getByText("Channel", { exact: true })).not.toBeInTheDocument();
    await expect.element(channel).not.toBeInTheDocument();
    const modelToggle = menu.getByRole("button", { name: `Change model · ${model.name}`, exact: true });
    await modelToggle.click();
    await expect.element(channel).not.toBeInTheDocument();
    const choices = menu.getByRole("group", { name: "Change model", exact: true });
    await expect.element(choices.getByRole("button", { name: /Claude Sonnet 4/ })).toHaveAttribute("aria-pressed", "true");
    await expect.element(choices.getByRole("button", { name: /Saved model/ })).toHaveAttribute("aria-pressed", "false");
    await menu.getByRole("button", { name: "Back", exact: true }).click();
    await expect.element(modelToggle).toHaveFocus();
    await expect.element(channel).not.toBeInTheDocument();
    await expect.element(trigger).toHaveAttribute("title", label);
    await userEvent.keyboard("{Escape}");
    await expect.element(menu).not.toBeInTheDocument();
    await expect.element(trigger).toHaveFocus();
    expect(onSetModel).not.toHaveBeenCalled();
  } finally { await screen.unmount(); await page.viewport(1280, 900); }
});

test.each([1280, 390])("shares four mutually exclusive overlays with the inline panel inside the card at %ipx", async width => {
  await page.viewport(width, 900);
  const screen = await renderPwa(<ContractComposer />);
  try {
    const slash = screen.getByRole("button", { name: "Pi commands", exact: true });
    const modelTrigger = screen.getByRole("button", { name: /^Model and thinking settings/ });
    await screen.getByRole("button", { name: "computer", exact: true }).click();
    await expect.element(screen.getByRole("menuitem", { name: "computer choice" })).toBeVisible();
    await screen.getByRole("button", { name: "Add attachments", exact: true }).click();
    await expect.element(screen.getByRole("menuitem", { name: "computer choice" })).not.toBeInTheDocument();
    expect(document.querySelector(".pwa-composer-panel-slot")).toBeNull();
    await slash.click();
    const commandMenu = screen.getByRole("region", { name: "Pi commands", exact: true });
    const tray = screen.getByTestId("contract-tray").element();
    const card = document.querySelector(".pwa-composer-card")!;
    await expect.poll(() => commandMenu.element().getBoundingClientRect().height).toBeGreaterThan(44);
    expect(card.contains(commandMenu.element())).toBe(true);
    expect(tray.getBoundingClientRect().bottom).toBeLessThanOrEqual(card.getBoundingClientRect().top);
    const input = document.querySelector(".pwa-composer-input")!;
    expect(commandMenu.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(input.getBoundingClientRect().top);
    flushSync(() => (screen.getByRole("button", { name: "Grow tray" }).element() as HTMLButtonElement).click());
    expect(card.contains(commandMenu.element())).toBe(true);
    await screen.getByRole("button", { name: "project", exact: true }).click();
    await expect.element(commandMenu).not.toBeInTheDocument();
    await modelTrigger.click();
    await expect.element(screen.getByRole("menuitem", { name: "project choice" })).not.toBeInTheDocument();
    const modelMenu = screen.getByRole("region", { name: "Model and thinking" });
    await expect.poll(() => modelMenu.element().getBoundingClientRect().height).toBeGreaterThan(44);
    expect(card.contains(modelMenu.element())).toBe(true);
    expect(modelMenu.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(input.getBoundingClientRect().top);
    await userEvent.keyboard("{Escape}");
    await expect.element(modelMenu).not.toBeInTheDocument();
    await expect.element(modelTrigger).toHaveFocus();
  } finally { await screen.unmount(); await page.viewport(1280, 900); }
});

test.each(["Switch scope", "Remove composer"])("hands the command to the original scope exactly once before %s", async control => {
  const action = vi.fn();
  const screen = await renderPwa(<ContractComposer overrides={{ onCompactSession: action }} />);
  try {
    await screen.getByRole("button", { name: "Pi commands", exact: true }).click();
    await expect.element(screen.getByRole("button", { name: /\/new/ })).not.toBeInTheDocument();
    await screen.getByRole("button", { name: /\/compact/ }).click();
    flushSync(() => (screen.getByRole("button", { name: control }).element() as HTMLButtonElement).click());
    await finishCssTransitions();
    await Promise.resolve();
    expect(action).toHaveBeenCalledOnce();
    if (control === "Remove composer") return;
    const trigger = screen.getByRole("button", { name: "Pi commands", exact: true });
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
    // 再切回原 scope 也不复活旧菜单或旧动作；新动作仍可正常交接。
    await screen.getByRole("button", { name: control }).click();
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
    await trigger.click();
    await screen.getByRole("button", { name: /\/compact/ }).click();
    await expect.poll(() => action.mock.calls.length).toBe(2);
  } finally { await screen.unmount(); }
});

function CaptureOverlay({ capture }: { capture: (overlay: ReturnType<typeof useComposerOverlay>) => void }) {
  const overlay = useComposerOverlay();
  useLayoutEffect(() => { capture(overlay); }, [capture, overlay]);
  return null;
}

test("late tray callbacks from an old scope cannot close or reopen the current scope, including A to B to A", async () => {
  const capture = vi.fn();
  const screen = await renderPwa(<ContractComposer overrides={{ topTray: <CaptureOverlay capture={capture} /> }} />);
  try {
    const old = capture.mock.calls[0][0] as ReturnType<typeof useComposerOverlay>;
    const switchScope = () => flushSync(() => (screen.getByRole("button", { name: "Switch scope" }).element() as HTMLButtonElement).click());
    const chip = screen.getByRole("button", { name: /^Model and thinking settings/ });
    for (let index = 0; index < 2; index += 1) {
      switchScope();
      await chip.click();
      flushSync(() => { old.closeIfCurrent("model"); old.setOpened("project"); });
      await expect.element(chip).toHaveAttribute("aria-expanded", "true");
      await expect.element(screen.getByRole("region", { name: "Model and thinking" })).toBeVisible();
    }
  } finally { await screen.unmount(); }
});

test("scope changes synchronously discard the open panel and reset its view without replacing input or tray", async () => {
  const screen = await renderPwa(<ContractComposer />);
  try {
    const input = document.querySelector<HTMLTextAreaElement>(".pwa-composer-input")!;
    const tray = screen.getByTestId("contract-tray").element();
    const chip = screen.getByRole("button", { name: /^Model and thinking settings/ });
    await chip.click();
    await screen.getByRole("button", { name: /Change model/ }).click();
    await expect.element(screen.getByRole("button", { name: "Back", exact: true })).toBeVisible();
    input.focus();
    flushSync(() => (screen.getByRole("button", { name: "Switch scope" }).element() as HTMLButtonElement).click());
    expect(document.querySelector(".pwa-composer-panel-slot")).toBeNull();
    expect(document.querySelector(".pwa-composer-input")).toBe(input);
    expect(screen.getByTestId("contract-tray").element()).toBe(tray);
    expect(document.activeElement).toBe(input);
    await chip.click();
    await expect.element(screen.getByRole("button", { name: /Change model/ })).toBeVisible();
    await expect.element(screen.getByRole("group", { name: "Change model", exact: true })).not.toBeInTheDocument();
  } finally { await screen.unmount(); }
});

test("keeps model pagination and retries inside the opened model chooser", async () => {
  const more = vi.fn();
  const retry = vi.fn();
  const screen = await renderPwa(<ContractComposer overrides={{ commandModelsHasMore: true, onMoreModels: more, onRetryModels: retry, commandModelsStatus: "error" }} />);
  try {
    await screen.getByRole("button", { name: /^Model and thinking settings/ }).click();
    await screen.getByRole("button", { name: /Change model/ }).click();
    await screen.getByRole("button", { name: "Load more models" }).click();
    expect(more).toHaveBeenCalledOnce();
    await expect.element(screen.getByRole("group", { name: "Change model", exact: true })).toBeVisible();
    await screen.getByRole("button", { name: "Retry", exact: true }).click();
    expect(retry).toHaveBeenCalledOnce();
    await expect.element(screen.getByRole("group", { name: "Change model", exact: true })).toBeVisible();
  } finally { await screen.unmount(); }
});

test("chooses the new preset before a first message can submit during list collapse", async () => {
  const select = vi.fn();
  const send = vi.fn();
  const screen = await renderPwa(<ContractComposer overrides={{ newSession: true, draft: "First", onSetModel: select, onSend: send }} />);
  try {
    await screen.getByRole("button", { name: /^Model and thinking settings/ }).click();
    await screen.getByRole("button", { name: /Change model/ }).click();
    const choice = screen.getByRole("group", { name: "Change model", exact: true }).getByRole("button", { name: new RegExp(model.name) }).element() as HTMLButtonElement;
    const input = screen.getByTestId("chat-first-input").element() as HTMLTextAreaElement;
    flushSync(() => choice.click());
    expect(select.mock.calls).toEqual([[model]]);
    await expect.element(screen.getByRole("region", { name: "Model and thinking" })).toBeVisible();
    input.form!.requestSubmit();
    expect(send).toHaveBeenCalledOnce();
    expect(select.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
  } finally { await screen.unmount(); }
});

test.each([
  { sendingAttachments: false, readOnly: false, editable: false },
  { sendingAttachments: true, readOnly: false, editable: true },
  { sendingAttachments: true, readOnly: true, editable: false },
])("launch pending keeps actions locked; draft editable=$editable when uploading=$sendingAttachments and readOnly=$readOnly", async ({ sendingAttachments, readOnly, editable }) => {
  const send = vi.fn();
  const remove = vi.fn();
  const retry = vi.fn();
  const screen = await renderPwa(<ContractComposer overrides={{ launchPending: true, sendingAttachments, readOnly, newSession: true,
    attachments: [{ id: "failed", fileName: "notes.txt", byteLength: 1, status: "failed" }], onSend: send, onRemoveAttachment: remove, onRetryAttachment: retry }} />);
  try {
    const input = screen.getByTestId("chat-first-input").element() as HTMLTextAreaElement;
    const action = screen.getByTestId("chat-first-send");
    await expect.element(action).toBeDisabled();
    await expect.element(action).toHaveAttribute("aria-busy", "true");
    await expect.element(action).toHaveAccessibleName("Starting session and sending message…");
    expect(action.element().querySelector("svg.lucide-arrow-up")?.getAttribute("width")).toBe("20");
    expect(action.element().querySelector(".pwa-spin")).toBeNull();
    expect(input.form!.querySelector(".pwa-composer-hint-line")).toBeNull();
    expect(input.readOnly).toBe(!editable);
    input.focus();
    await userEvent.keyboard("/");
    expect(input.value).toBe(editable ? "/" : "");
    await expect.element(screen.getByRole("region", { name: "Pi commands" })).not.toBeInTheDocument();
    input.form!.requestSubmit();
    (screen.getByRole("button", { name: "Remove notes.txt" }).element() as HTMLButtonElement).click();
    (screen.getByRole("button", { name: "Retry notes.txt" }).element() as HTMLButtonElement).click();
    expect(send).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
  } finally { await screen.unmount(); }
});

const primaryEnter = isAppleKeyboard() ? "{Meta>}{Enter}{/Meta}" : "{Control>}{Enter}{/Control}";
const primaryModifier = isAppleKeyboard() ? { metaKey: true } : { ctrlKey: true };

describe("desktop composer sending shortcuts", () => {
  beforeEach(async () => {
    localStorage.removeItem(ENTER_SENDS_STORAGE_KEY);
    await page.viewport(1280, 900);
  });
  afterEach(async () => {
    localStorage.removeItem(ENTER_SENDS_STORAGE_KEY);
    await page.viewport(1280, 900);
  });

  test.each([true, false])("history recovery blocks mouse, Enter and native submit while keeping the draft editable (Enter=%s)", async enterSends => {
    let sends = 0;
    const screen = await renderPwa(<ComposerHarness initialDraft="Local draft" sendReady={false} enterSends={enterSends} onSend={() => { sends += 1; }} />);
    const textbox = screen.getByRole("textbox");
    const input = textbox.element() as HTMLTextAreaElement;
    await textbox.fill("Edited local draft");
    const send = screen.getByRole("button", { name: "Send message" });
    await expect.element(send).toBeDisabled();
    (send.element() as HTMLButtonElement).click();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(primaryEnter);
    input.form!.requestSubmit();
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    dispatchEnter(input, { isComposing: true });
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    expect(sends).toBe(0);
    expect(input.value.trim()).toBe("Edited local draft");
    expect(input.readOnly).toBe(false);
    screen.getByTestId("composer-ready").element().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await expect.element(send).toBeEnabled();
    await send.click();
    expect(sends).toBe(1);
  });

  test("sends Enter and primary Enter through native submit without inserting a newline", async () => {
    let sends = 0;
    const screen = await renderPwa(<ComposerHarness initialDraft="Ready" onSend={() => { sends += 1; }} />);
    const input = screen.getByRole("textbox").element() as HTMLTextAreaElement;
    let submits = 0;
    input.form!.addEventListener("submit", () => { submits += 1; });
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    await userEvent.keyboard("{Enter}");
    expect(sends).toBe(1);
    expect(submits).toBe(1);
    expect(input.value).toBe("Ready");
    await userEvent.keyboard(primaryEnter);
    expect(sends).toBe(2);
    expect(submits).toBe(2);
    expect(input.value).toBe("Ready");
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    expect(input.value).toBe("Ready\n");
    expect(sends).toBe(2);
  });

  test("reads disabled Enter sending before the first key and keeps primary Enter available", async () => {
    localStorage.setItem(ENTER_SENDS_STORAGE_KEY, "false");
    let sends = 0;
    const screen = await renderPwa(<ComposerHarness initialDraft="Ready" onSend={() => { sends += 1; }} />);
    const input = screen.getByRole("textbox").element() as HTMLTextAreaElement;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    await userEvent.keyboard("{Enter}");
    expect(input.value).toBe("Ready\n");
    expect(sends).toBe(0);
    await userEvent.keyboard(primaryEnter);
    expect(sends).toBe(1);
    expect(input.value).toBe("Ready\n");
  });

  test.each([true, false])("explicit Enter preference %s stays in memory without initializing browser settings", async (enterSends) => {
    let sends = 0;
    const screen = await renderPwa(<ComposerHarness initialDraft="Ready" enterSends={enterSends} onSend={() => { sends += 1; }} />);
    expect(localStorage.getItem(ENTER_SENDS_STORAGE_KEY)).toBeNull();
    const input = screen.getByRole("textbox").element() as HTMLTextAreaElement;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    await userEvent.keyboard("{Enter}");
    expect(sends).toBe(enterSends ? 1 : 0);
    await userEvent.keyboard(primaryEnter);
    expect(sends).toBe(enterSends ? 2 : 1);
    expect(localStorage.getItem(ENTER_SENDS_STORAGE_KEY)).toBeNull();
  });

  test("synchronizes an Enter preference change from another mounted consumer", async () => {
    let sends = 0;
    const screen = await renderPwa(<ComposerHarness keyboardPreferences initialDraft="Ready" onSend={() => { sends += 1; }} />);
    screen.getByTestId("composer-toggle-enter-sends").element().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await expect.poll(() => localStorage.getItem(ENTER_SENDS_STORAGE_KEY)).toBe("false");
    const input = screen.getByRole("textbox").element() as HTMLTextAreaElement;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    await userEvent.keyboard("{Enter}");
    expect(input.value).toBe("Ready\n");
    expect(sends).toBe(0);
    screen.getByTestId("composer-toggle-enter-sends").element().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await expect.poll(() => localStorage.getItem(ENTER_SENDS_STORAGE_KEY)).toBe("true");
    await userEvent.keyboard("{Enter}");
    expect(sends).toBe(1);
    expect(input.value).toBe("Ready\n");
  });

  test("leaves mobile Enter, Shift Enter and primary Enter unchanged", async () => {
    await page.viewport(390, 844);
    let sends = 0;
    const screen = await renderPwa(<ComposerHarness initialDraft="Ready" onSend={() => { sends += 1; }} />);
    const input = screen.getByRole("textbox").element() as HTMLTextAreaElement;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    await userEvent.keyboard("{Enter}{Shift>}{Enter}{/Shift}");
    expect(input.value).toBe("Ready\n\n");
    const event = dispatchEnter(input, primaryModifier);
    expect(event.defaultPrevented).toBe(false);
    await userEvent.keyboard(primaryEnter);
    expect(sends).toBe(0);
  });

  test("sends a working draft for queueing and never maps Enter shortcuts to Stop", async () => {
    let sends = 0;
    let stops = 0;
    const screen = await renderPwa(<ComposerHarness initialWorking initialDraft="Continue" onSend={() => { sends += 1; }} onStop={() => { stops += 1; }} />);
    await expect.element(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    await expect.element(screen.getByRole("button", { name: "Stop current task" })).not.toBeInTheDocument();
    const input = screen.getByRole("textbox").element() as HTMLTextAreaElement;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => sends).toBe(1);
    await userEvent.keyboard(primaryEnter);
    await expect.poll(() => sends).toBe(2);
    expect(input.value).toBe("Continue");
    await userEvent.clear(input);
    await expect.element(screen.getByRole("button", { name: "Stop current task" })).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(primaryEnter);
    expect(sends).toBe(2);
    expect(stops).toBe(0);
    await expect.element(screen.getByRole("button", { name: "Stop current task" })).toBeVisible();
  });

  test.each(["empty", "offline", "uploading", "attachment-permission"] as const)("does not submit an unavailable %s message", async state => {
    let sends = 0;
    const draft = state === "empty" ? "" : "Ready";
    const screen = await renderPwa(<ComposerHarness initialDraft={draft} canAttach={state !== "attachment-permission"} onSend={() => { sends += 1; }} />);
    const actions = { offline: "composer-go-offline", uploading: "composer-set-sending-image", "attachment-permission": "composer-set-attachment" };
    if (state !== "empty") {
      screen.getByTestId(actions[state]).element().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    }
    await expect.element(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    const input = screen.getByRole("textbox").element() as HTMLTextAreaElement;
    let submits = 0;
    input.form!.addEventListener("submit", () => { submits += 1; });
    expect(dispatchEnter(input).defaultPrevented).toBe(false);
    expect(dispatchEnter(input, primaryModifier).defaultPrevented).toBe(false);
    expect(sends).toBe(0);
    expect(submits).toBe(0);
    expect(input.value).toBe(draft);
  });

  test("allows attachment-only Enter and guards concurrent keyboard and button submits", async () => {
    let sends = 0;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const screen = await renderPwa(<ComposerHarness onSend={() => { sends += 1; return pending; }} />);
    screen.getByTestId("composer-set-attachment").element().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await expect.element(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    const input = screen.getByRole("textbox").element() as HTMLTextAreaElement;
    dispatchEnter(input);
    dispatchEnter(input, primaryModifier);
    (screen.getByRole("button", { name: "Send message" }).element() as HTMLButtonElement).click();
    expect(sends).toBe(1);
    finish();
    await pending;
    dispatchEnter(input);
    expect(sends).toBe(2);
    expect(input.value).toBe("");
  });

  test.each([
    { isComposing: true }, { keyCode: 229 }, { repeat: true }, { altKey: true }, { shiftKey: true },
    { ...primaryModifier, altKey: true }, { ...primaryModifier, shiftKey: true },
    { metaKey: true, ctrlKey: true }, isAppleKeyboard() ? { ctrlKey: true } : { metaKey: true },
  ])("ignores unsafe Enter modifiers or IME state %j", async options => {
    let sends = 0;
    const screen = await renderPwa(<ComposerHarness initialDraft="你好" onSend={() => { sends += 1; }} />);
    const input = screen.getByRole("textbox").element() as HTMLTextAreaElement;
    const event = dispatchEnter(input, options);
    expect(event.defaultPrevented).toBe(false);
    expect(sends).toBe(0);
    expect(input.value).toBe("你好");
  });

  test("ignores prevented and AltGraph Enter and the entire composition lifecycle", async () => {
    let sends = 0;
    const screen = await renderPwa(<ComposerHarness initialDraft="你好" onSend={() => { sends += 1; }} />);
    const input = screen.getByRole("textbox").element() as HTMLTextAreaElement;
    dispatchEnter(input, {}, true);
    const altGraph = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    Object.defineProperty(altGraph, "getModifierState", { value: (key: string) => key === "AltGraph" });
    input.dispatchEvent(altGraph);
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "你" }));
    expect(dispatchEnter(input).defaultPrevented).toBe(false);
    expect(dispatchEnter(input, primaryModifier).defaultPrevented).toBe(false);
    expect(sends).toBe(0);
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你好" }));
    expect(dispatchEnter(input).defaultPrevented).toBe(true);
    expect(sends).toBe(1);
  });

  test.each([true, false])("splits the slash menu Enter by focus and respects the desktop send preference (Enter=%s)", async enterSends => {
    const onSend = vi.fn();
    const onCompactSession = vi.fn();
    const screen = await renderPwa(<ComposerHarness enterSends={enterSends} onSend={onSend} onCompactSession={onCompactSession} />);
    const textbox = screen.getByRole("textbox");
    const input = textbox.element() as HTMLTextAreaElement;
    const menu = screen.getByRole("region", { name: "Pi commands" });
    input.focus();
    await userEvent.keyboard("/c");
    await expect.element(menu).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /\/new/ })).not.toBeInTheDocument();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(screen.getByRole("button", { name: /\/compact/ })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(menu).not.toBeInTheDocument();
    await expect.element(textbox).toHaveFocus();
    await expect.element(textbox).toHaveValue("/c");

    await textbox.fill("");
    await userEvent.keyboard("/c{ArrowDown}");
    await expect.element(screen.getByRole("button", { name: /\/compact/ })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => onCompactSession.mock.calls.length).toBe(1);
    expect(onSend).not.toHaveBeenCalled();
    await expect.element(textbox).toHaveValue("");
    await expect.element(textbox).toHaveFocus();

    await userEvent.keyboard("/c");
    await expect.element(menu).toBeVisible();
    if (!enterSends) expect(dispatchEnter(input).defaultPrevented).toBe(false);
    await userEvent.keyboard(enterSends ? "{Enter}" : primaryEnter);
    await expect.element(menu).not.toBeInTheDocument();
    expect(onSend).toHaveBeenCalledOnce();
    expect(onCompactSession).toHaveBeenCalledOnce();
  });

  test("blocks background Enter while the model menu is visible", async () => {
    let sends = 0;
    const screen = await renderPwa(<ComposerHarness initialDraft="Ready" onSend={() => { sends += 1; }} />);
    const trigger = screen.getByRole("button", { name: /^Model and thinking settings, current/ });
    await trigger.click();
    await expect.element(screen.getByRole("region")).toBeVisible();
    const input = screen.getByRole("textbox").element() as HTMLTextAreaElement;
    expect(dispatchEnter(input).defaultPrevented).toBe(false);
    expect(dispatchEnter(input, primaryModifier).defaultPrevented).toBe(false);
    expect(sends).toBe(0);
  });

  test.each([Modal, Drawer])("blocks background sends while a real $displayName overlay is visible", async Overlay => {
    let sends = 0;
    const screen = await renderPwa(<>
      <ComposerHarness initialDraft="Ready" onSend={() => { sends += 1; }} />
      <Overlay opened onClose={() => {}} title="Keyboard overlay" portalProps={{ target: ".pwa-root" }}>Overlay content</Overlay>
    </>);
    await expect.element(screen.getByRole("dialog", { name: "Keyboard overlay" })).toBeVisible();
    const input = screen.getByRole("textbox").element() as HTMLTextAreaElement;
    expect(dispatchEnter(input).defaultPrevented).toBe(false);
    expect(dispatchEnter(input, primaryModifier).defaultPrevented).toBe(false);
    expect(sends).toBe(0);
  });
});

test("keeps the image remove action at a 44px touch target", async () => {
  const screen = await renderPwa(<ComposerHarness />);
  screen.getByTestId("composer-set-attachment").element().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  const remove = screen.getByRole("button", { name: "Remove Queued image" });
  await expect.element(remove).toBeVisible();
  const rect = remove.element().getBoundingClientRect();

  expect(rect.width).toBeGreaterThanOrEqual(44);
  expect(rect.height).toBeGreaterThanOrEqual(44);
});

test.each([[1280, 900], [390, 844]])("keeps a single Composer surface, frameless tools, and an accent Send target at %ix%i", async (width, height) => {
  await page.viewport(width, height);
  const screen = await renderPwa(<ComposerHarness />);
  try {
    const card = document.querySelector<HTMLElement>(".pwa-composer-card")!;
    const input = screen.getByRole("textbox").element() as HTMLTextAreaElement;
    const send = screen.getByRole("button", { name: "Send message" }).element() as HTMLButtonElement;
    const image = screen.getByRole("button", { name: "Add attachments" }).element();
    const commands = screen.getByRole("button", { name: "Pi commands" }).element();
    const cardStyle = getComputedStyle(card);
    const inputStyle = getComputedStyle(input);
    const paletteProbe = document.createElement("span");
    paletteProbe.style.cssText = "color: var(--pwa-accent); background: var(--pwa-surface)";
    card.append(paletteProbe);
    const accent = getComputedStyle(paletteProbe).color;
    const surface = getComputedStyle(paletteProbe).backgroundColor;
    paletteProbe.remove();
    expect(cardStyle.backgroundColor).toBe(surface);
    expect(cardStyle.borderTopWidth).toBe(getComputedStyle(document.documentElement).getPropertyValue("--pwa-hairline").trim());
    expect(cardStyle.paddingTop).toBe("10px");
    expect(cardStyle.paddingLeft).toBe("12px");
    expect(cardStyle.borderRadius).toBe("32px");
    expect(inputStyle.borderTopWidth).toBe("0px");
    expect(inputStyle.backgroundColor).toBe("rgba(0, 0, 0, 0)");
    // 文字在卡片内边距 12 之外再内缩 12，距卡片内缘 24，远离 32 的大圆角。
    expect([inputStyle.paddingLeft, inputStyle.paddingRight]).toEqual(["12px", "12px"]);
    const textLeft = input.getBoundingClientRect().left + Number.parseFloat(inputStyle.paddingLeft);
    expect(Math.round(textLeft - card.getBoundingClientRect().left - Number.parseFloat(cardStyle.borderLeftWidth))).toBe(24);
    for (const tool of [image, commands]) {
      expect(tool.getBoundingClientRect().width).toBeGreaterThanOrEqual(44);
      expect(tool.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      expect(getComputedStyle(tool).backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(getComputedStyle(tool, "::before").borderTopColor).toBe("rgba(0, 0, 0, 0)");
    }
    expect(send.querySelector("svg")?.classList.contains("lucide-arrow-up")).toBe(true);
    expect(send.getBoundingClientRect().width).toBeGreaterThanOrEqual(44);
    expect(send.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    expect(getComputedStyle(send, "::before").width).toBe("36px");
    expect(send.disabled).toBe(true);
    expect(getComputedStyle(send, "::before").backgroundColor).toBe(accent);
    expect(Number(getComputedStyle(send).opacity)).toBeLessThan(1);
    input.focus();
    await expect.element(screen.getByRole("textbox")).toHaveFocus();
    await expect.poll(() => getComputedStyle(card).borderColor).toBe(accent);
    await page.screenshot({ path: `../../../.vitest/screenshots/composer-${width}x${height}.png` });
  } finally {
    await screen.unmount();
    await page.viewport(1280, 900);
  }
});

test.each([320, 390, 1440])("keeps the batch failure above the card and the attachment tiles inside at %ipx", async width => {
  await page.viewport(width, 900);
  const screen = await renderPwa(<ComposerHarness attachmentNotice="Uploads paused" />);
  screen.getByTestId("composer-set-attachment").element().dispatchEvent(new MouseEvent("click", { bubbles: true }));
  screen.getByTestId("composer-go-offline").element().dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await expect.element(screen.getByText("Uploads paused")).toBeVisible();
  const notice = document.querySelector<HTMLElement>(".pwa-composer-hint")!;
  const tiles = document.querySelector<HTMLElement>(".pwa-attachment-tiles")!;
  const surface = document.querySelector<HTMLElement>(".pwa-composer-card")!;
  const input = screen.getByRole("textbox").element();
  expect(surface.contains(notice)).toBe(false);
  expect(notice.getBoundingClientRect().bottom).toBeLessThanOrEqual(surface.getBoundingClientRect().top);
  const icon = notice.querySelector("svg")!;
  const probe = document.createElement("span");
  surface.append(probe);
  probe.style.color = "var(--pwa-error)";
  expect(getComputedStyle(icon).color).toBe(getComputedStyle(probe).color);
  probe.style.color = "var(--pwa-secondary)";
  expect(getComputedStyle(notice).color).toBe(getComputedStyle(probe).color);
  probe.remove();
  expect(surface.contains(tiles)).toBe(true);
  expect(document.querySelectorAll(".pwa-composer-hint")).toHaveLength(1);
  expect(Math.round(notice.getBoundingClientRect().bottom)).toBeLessThanOrEqual(Math.round(tiles.getBoundingClientRect().top));
  expect(Math.round(tiles.getBoundingClientRect().bottom)).toBeLessThanOrEqual(Math.round(input.getBoundingClientRect().top));
  expect(notice.getBoundingClientRect().left).toBe(surface.getBoundingClientRect().left);
  const tile = tiles.querySelector<HTMLElement>(".pwa-attachment-tile")!.getBoundingClientRect();
  expect([Math.round(tile.width), Math.round(tile.height)]).toEqual([72, 72]);
  expect(Math.round(tile.left)).toBe(Math.round(input.getBoundingClientRect().left));
  const remove = screen.getByRole("button", { name: "Remove Queued image" }).element().getBoundingClientRect();
  expect(Math.round(remove.width)).toBeGreaterThanOrEqual(44);
  expect(Math.round(remove.height)).toBeGreaterThanOrEqual(44);
  // 角标越出方块，但仍在附件行的滚动区域内，不被裁切。
  expect(remove.top).toBeGreaterThanOrEqual(tiles.getBoundingClientRect().top - 0.5);
  expect(remove.right).toBeLessThanOrEqual(tiles.getBoundingClientRect().right + 0.5);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  await screen.unmount();
  await page.viewport(1280, 900);
});

test("shows the Stop action with the same accent circle as Send", async () => {
  const screen = await renderPwa(<ComposerHarness initialWorking />);
  const stop = screen.getByRole("button", { name: "Stop current task" }).element();
  const rect = stop.getBoundingClientRect();

  // 与发送按钮同形同色：强调色圆（浅色 #446396、深色 #98B8E6）加 on-accent 图标，点击区 44px，不用错误色。
  expect(["rgb(68, 99, 150)", "rgb(152, 184, 230)"]).toContain(window.getComputedStyle(stop, "::before").backgroundColor);
  expect(["rgb(255, 255, 255)", "rgb(23, 38, 56)"]).toContain(window.getComputedStyle(stop).color);
  expect(rect.width).toBeGreaterThanOrEqual(44);
  expect(rect.height).toBeGreaterThanOrEqual(44);
  expect(stop.textContent).toBe("");
  await screen.unmount();
});

test("Send and Stop cross-fade in one icon slot on every swap, not only the first", async () => {
  const screen = await renderPwa(<ComposerHarness initialWorking />);
  const textarea = screen.getByRole("textbox");
  const slot = document.querySelector<HTMLElement>(".pwa-composer-action-icons")!;
  const send = slot.querySelector<HTMLElement>(".pwa-composer-action-send")!;
  const stop = slot.querySelector<HTMLElement>(".pwa-composer-action-stop")!;
  // 首次挂载不播放：停止图标直接可见，发送图标隐去并缩到 --pwa-swap-scale。
  expect(getComputedStyle(stop).opacity).toBe("1");
  expect(getComputedStyle(send).opacity).toBe("0");
  expect(new DOMMatrix(getComputedStyle(send).transform).a).toBe(0.8);
  expect(slot.getAnimations({ subtree: true })).toHaveLength(0);
  for (const draft of ["a", "", "b", ""]) {
    if (draft) await textarea.fill(draft);
    else await userEvent.clear(textarea);
    const [shown, hidden] = draft ? [send, stop] : [stop, send];
    await expect.element(screen.getByRole("button", { name: draft ? "Send message" : "Stop current task" })).toBeVisible();
    // 两个图标留在同一个槽里，每次互换都有过渡在播放，而不是只有第一次。
    expect(document.querySelector(".pwa-composer-action-icons")).toBe(slot);
    expect(slot.getAnimations({ subtree: true }).length).toBeGreaterThan(0);
    await expect.poll(() => getComputedStyle(shown).opacity).toBe("1");
    await expect.poll(() => getComputedStyle(hidden).opacity).toBe("0");
    expect(getComputedStyle(shown).transform).toBe("none");
  }
  await screen.unmount();
});

function getFileInput(): HTMLInputElement {
  const inputs = document.querySelectorAll<HTMLInputElement>('input[type="file"]');
  expect(inputs).toHaveLength(1);
  return inputs[0];
}

function closePopoverFromOutside() {
  document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
  document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  document.body.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

async function settleOverlayFocus() {
  await new Promise<void>((resolve) => window.setTimeout(resolve, 30));
}

test("opens commands only when / is typed into a truly empty draft; preserves the caret and Escape focus", async () => {
  let opens = 0;
  const screen = await renderPwa(<ComposerHarness onCommandsOpen={() => { opens += 1; }} />);
  const textbox = screen.getByRole("textbox");
  const input = textbox.element() as HTMLTextAreaElement;
  input.focus();
  await userEvent.keyboard("notes/inside");
  expect(input.value).toBe("notes/inside");
  expect(opens).toBe(0);
  await expect.element(screen.getByRole("region", { name: "Pi commands" })).not.toBeInTheDocument();

  input.setSelectionRange(0, 0);
  await userEvent.keyboard("/");
  expect(input.value).toBe("/notes/inside");
  expect(input.selectionStart).toBe(1);
  expect(input.selectionEnd).toBe(1);
  expect(opens).toBe(0);
  await expect.element(screen.getByRole("region", { name: "Pi commands" })).not.toBeInTheDocument();

  await textbox.fill("");
  await userEvent.keyboard("/");
  await expect.element(screen.getByRole("region", { name: "Pi commands" })).toBeVisible();
  await expect.element(textbox).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(screen.getByRole("button", { name: /\/compact/ })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("region", { name: "Pi commands" })).not.toBeInTheDocument();
  await expect.element(textbox).toHaveFocus();
  expect(input.value).toBe("/");
  expect(input.selectionStart).toBe(1);
  expect(input.selectionEnd).toBe(1);

  await userEvent.keyboard("name/");
  expect(input.value).toBe("/name/");
  await expect.element(screen.getByRole("region", { name: "Pi commands" })).not.toBeInTheDocument();
  expect(opens).toBe(0);
});

test("filters Skill and Prompt commands by name, and inserts with exact case and a trailing space without sending", async () => {
  const onSend = vi.fn();
  const screen = await renderPwa(<ComposerHarness commands={commands} onSend={onSend} />);
  const textbox = screen.getByRole("textbox");
  const input = textbox.element() as HTMLTextAreaElement;
  input.focus();
  await userEvent.keyboard("/");
  await expect.element(screen.getByRole("button", { name: "/skill:FrontEnd", exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "/Daily", exact: true })).toBeVisible();
  await userEvent.keyboard("SKILL:f");
  const skill = screen.getByRole("button", { name: "/skill:FrontEnd", exact: true });
  await expect.element(skill).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "/skill:Test", exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: /^\/compact/ })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "/Daily", exact: true })).not.toBeInTheDocument();
  await skill.click();
  await expect.element(textbox).toHaveValue("/skill:FrontEnd ");
  await expect.element(textbox).toHaveFocus();
  expect(input.selectionStart).toBe(input.value.length);
  expect(input.selectionEnd).toBe(input.value.length);
  expect(onSend).not.toHaveBeenCalled();
});

test("skill detail is a separate modal: Escape returns to the match, Use inserts without sending", async () => {
  const onSend = vi.fn();
  const description = "第一段说明\n".repeat(50) + "检查 CSS <style>";
  const screen = await renderPwa(<ComposerHarness commands={[{ name: "skill:FrontEnd", source: "skill", description }]} onSend={onSend} />);
  const textbox = screen.getByRole("textbox");
  textbox.element().focus();
  await userEvent.keyboard("/css");
  const info = screen.getByRole("button", { name: "View full description of FrontEnd" });
  const item = screen.getByRole("button", { name: "/skill:FrontEnd", exact: true });
  await expect.element(info).toBeVisible();
  expect(item.element().querySelector("mark")?.textContent).toBe("CSS");
  for (const target of [info, item]) expect(target.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  await info.click();
  const dialog = screen.getByRole("dialog", { name: "FrontEnd" });
  await expect.element(dialog).toBeVisible();
  await expect.poll(() => document.body.hasAttribute("data-scroll-locked")).toBe(true);
  expect(dialog.element().closest(".pwa-root")).not.toBeNull();
  expect(dialog.element().closest(".pwa-composer")).toBeNull();
  const body = dialog.element().querySelector<HTMLElement>(".pwa-skill-description")!;
  expect(body.textContent).toBe(description);
  expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(info).toHaveFocus();
  await expect.poll(() => document.body.hasAttribute("data-scroll-locked")).toBe(false);
  await expect.element(textbox).toHaveValue("/css");
  await info.click();
  await dialog.getByRole("button", { name: "Use skill" }).click();
  await expect.element(textbox).toHaveValue("/skill:FrontEnd ");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(textbox).toHaveFocus();
  expect(onSend).not.toHaveBeenCalled();
});

test("selecting a discovered extension command inserts the exact name without sending", async () => {
  const onSend = vi.fn();
  const screen = await renderPwa(<ComposerHarness commands={[...commands, { name: "ReviewNow", source: "extension" }]} onSend={onSend} />);
  const textbox = screen.getByRole("textbox");
  const input = textbox.element() as HTMLTextAreaElement;
  input.focus();
  await userEvent.keyboard("/reVIEW");
  await screen.getByRole("button", { name: "/ReviewNow", exact: true }).click();
  await expect.element(textbox).toHaveValue("/ReviewNow ");
  await expect.element(textbox).toHaveFocus();
  expect(input.selectionStart).toBe(input.value.length);
  expect(input.selectionEnd).toBe(input.value.length);
  expect(onSend).not.toHaveBeenCalled();
});

test.each([" ", "{Shift>}{Enter}{/Shift}", "{ArrowLeft}", "{Shift>}{ArrowLeft}{/Shift}"])("closes the typed menu when leaving the prefix via %s", async keys => {
  const screen = await renderPwa(<ComposerHarness commands={commands} />);
  const textbox = screen.getByRole("textbox");
  const menu = screen.getByRole("region", { name: "Pi commands" });
  textbox.element().focus();
  await userEvent.keyboard("/dai");
  await expect.element(screen.getByRole("button", { name: "/Daily", exact: true })).toBeVisible();
  await userEvent.keyboard(keys);
  await expect.element(menu).not.toBeInTheDocument();
  await expect.element(textbox).toHaveFocus();
});

test.each(["text", "attachment"])("button menu disables dynamic insertion with an existing %s and preserves built-in handoff", async existing => {
  const draft = existing === "text" ? "  existing draft" : "";
  const onCompactSession = vi.fn();
  const screen = await renderPwa(<ComposerHarness commands={commands} onCompactSession={onCompactSession} initialDraft={draft} />);
  if (existing === "attachment") (screen.getByTestId("composer-set-attachment").element() as HTMLButtonElement).click();
  await screen.getByRole("button", { name: "Pi commands" }).click();
  await expect.element(screen.getByRole("button", { name: "/Daily", exact: true })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: /\/new/ })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: /\/compact/ }).click();
  await expect.poll(() => onCompactSession.mock.calls.length).toBe(1);
  await expect.element(screen.getByRole("textbox")).toHaveValue(draft);
  if (existing === "attachment") await expect.element(screen.getByRole("button", { name: "Remove Queued image" })).toBeVisible();
});

test("keeps slash menu typing, button entry and model settings actions isolated", async () => {
  let opens = 0;
  let thinking: ThinkingLevel | null = null;
  const screen = await renderPwa(<ComposerHarness onCommandsOpen={() => { opens += 1; }} onSetThinking={(value) => { thinking = value; }} />);
  const textbox = screen.getByRole("textbox");
  const input = textbox.element() as HTMLTextAreaElement;
  input.focus();
  await userEvent.keyboard("/");
  // 键入「/」只打开会话命令，不请求模型列表，也不提供模型或思考级别入口。
  expect(opens).toBe(0);
  await expect.element(screen.getByRole("button", { name: /\/compact/ })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /\/thinking/ })).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await expect.element(textbox).toHaveFocus();
  expect(input.value).toBe("/");
  expect(input.selectionStart).toBe(1);

  // 思考级别只能从输入区模型标签进入，打开设置菜单时请求一次模型列表。
  const chip = screen.getByRole("button", { name: /^Model and thinking settings, current/ });
  await chip.click();
  expect(opens).toBe(1);
  const slider = screen.getByRole("slider", { name: "Thinking level" });
  slider.element().focus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.poll(() => thinking).toBe("high");
  await expect.element(slider).toHaveFocus();

  const trigger = screen.getByRole("button", { name: "Pi commands" });
  trigger.element().focus();
  await trigger.click();
  await expect.element(screen.getByRole("region", { name: "Pi commands" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveFocus();

});

test("only matching editable slash prefixes use the accent and rejection keeps the original prefix", async () => {
  const run = vi.fn(() => false);
  const screen = await renderPwa(<ComposerHarness onCompactSession={run} />);
  const textbox = screen.getByRole("textbox");
  const input = textbox.element() as HTMLTextAreaElement;
  const ink = getComputedStyle(input).color;
  input.focus();
  await userEvent.keyboard("/");
  const accent = getComputedStyle(input).color;
  expect(accent).not.toBe(ink);
  await userEvent.keyboard("xyz");
  expect(getComputedStyle(input).color).toBe(ink);
  await userEvent.keyboard("{Backspace}{Backspace}{Backspace}com");
  expect(getComputedStyle(input).color).toBe(accent);
  await screen.getByRole("button", { name: /^\/compact/ }).click();
  expect(run).toHaveBeenCalledWith("/com");
  await expect.element(textbox).toHaveValue("/com");
  await userEvent.keyboard("pact ");
  expect(getComputedStyle(input).color).toBe(ink);
});

test("does not open commands for pasted slash or when offline", async () => {
  let opens = 0;
  const screen = await renderPwa(<ComposerHarness onCommandsOpen={() => { opens += 1; }} />);
  const textbox = screen.getByRole("textbox");
  const input = textbox.element() as HTMLTextAreaElement;
  input.focus();
  // Vitest Browser 的 userEvent.paste 无剪贴板写权限时只发 paste 事件；模拟浏览器粘贴的 insertFromPaste 输入。
  input.setRangeText("/pasted");
  input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: "/pasted" }));
  await expect.element(textbox).toHaveValue("/pasted");
  expect(opens).toBe(0);
  await expect.element(screen.getByRole("region", { name: "Pi commands" })).not.toBeInTheDocument();
  screen.getByTestId("composer-go-offline").element().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  input.setSelectionRange(0, 0);
  await userEvent.keyboard("/");
  expect(input.value).toBe("//pasted");
  expect(opens).toBe(0);
});

test.each([
  { width: 390, touch: true, typed: false, keepsFocus: false },
  { width: 1280, touch: true, typed: false, keepsFocus: false },
  { width: 390, touch: true, typed: true, keepsFocus: true },
  { width: 1280, touch: false, typed: false, keepsFocus: true },
])("skill insertion at $width px (touch=$touch, typed=$typed) keeps the right focus", async ({ width, touch, typed, keepsFocus }) => {
  await page.viewport(width, 900);
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: touch });
  const screen = await renderPwa(<ComposerHarness commands={commands} />);
  const textbox = screen.getByRole("textbox");
  const input = textbox.element() as HTMLTextAreaElement;
  const focusModes: string[] = [];
  const captureFocus = () => focusModes.push(input.inputMode);
  input.addEventListener('focus', captureFocus);
  try {
    if (typed) {
      input.focus();
      await userEvent.keyboard("/");
    } else await screen.getByRole("button", { name: "Pi commands", exact: true }).click();
    focusModes.length = 0;
    await screen.getByRole("button", { name: "/skill:FrontEnd", exact: true }).click();
    await expect.element(textbox).toHaveValue("/skill:FrontEnd ");
    await expect.poll(() => document.querySelector(".pwa-composer-panel-slot")).toBeNull();
    if (keepsFocus) {
      await expect.element(textbox).toHaveFocus();
      expect(input.selectionStart).toBe(input.value.length);
      expect(input.selectionEnd).toBe(input.value.length);
    } else {
      await expect.element(textbox).not.toHaveFocus();
      // 触控点击不请求键盘；一次禁用键盘的临时聚焦让空稿插入也进入系统撤销历史。
      expect(focusModes).toEqual(['none']);
      expect(input.hasAttribute('inputmode')).toBe(false);
      input.focus();
      expect(document.execCommand('undo')).toBe(true);
      await expect.element(textbox).toHaveValue('');
      expect(document.execCommand('redo')).toBe(true);
      await expect.element(textbox).toHaveValue('/skill:FrontEnd ');
    }
  } finally {
    input.removeEventListener('focus', captureFocus);
    await screen.unmount();
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
  }
});

test("returns focus to the narrow command trigger when dismissed without another focus target", async () => {
  await page.viewport(390, 844);
  const screen = await renderPwa(<ComposerHarness />);
  const trigger = screen.getByRole("button", { name: "Pi commands", exact: true });
  await trigger.click();
  const compactCommand = screen.getByRole("button", { name: /\/compact/ });
  await expect.element(compactCommand).toBeVisible();
  compactCommand.element().focus();
  await expect.element(compactCommand).toHaveFocus();
  closePopoverFromOutside();
  await expect.element(compactCommand).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
});

test("reopens commands after committing and opening the system chooser, without stealing outside focus", async () => {
  await page.viewport(390, 844);
  const screen = await renderPwa(<ComposerHarness />);
  const image = screen.getByRole("button", { name: "Add attachments" });
  const commands = screen.getByRole("button", { name: "Pi commands" });
  for (let cycle = 0; cycle < 2; cycle += 1) {
    commands.element().focus();
    await commands.click();
    await screen.getByRole("button", { name: /\/compact/ }).click();
    // 退场后仍可从同一卡片打开系统选择器。
    await expect.poll(() => document.querySelector(".pwa-composer-panel-slot")).toBeNull();
    image.element().focus();
    await image.click();
    await settleOverlayFocus();
    await expect.element(screen.getByRole("region", { name: "Pi commands" })).not.toBeInTheDocument();
    await expect.element(image).toHaveFocus();
    commands.element().focus();
    await commands.click();
    await settleOverlayFocus();
    await expect.element(commands).toHaveFocus();
    await expect.element(screen.getByRole("region", { name: "Pi commands" })).toBeVisible();
    const outside = screen.getByRole("button", { name: "Outside composer" });
    await outside.click();
    await settleOverlayFocus();
    await expect.element(outside).toHaveFocus();
    await expect.element(screen.getByRole("region", { name: "Pi commands" })).not.toBeInTheDocument();
  }
});

test("navigates slash command keys and the model settings subviews without requesting models again", async () => {
  let opens = 0;
  const screen = await renderPwa(<ComposerHarness commands={commands} onCommandsOpen={() => { opens += 1; }} />);
  const trigger = screen.getByRole("button", { name: "Pi commands" });
  trigger.element().focus();
  await userEvent.keyboard("{ArrowDown}");
  const compact = screen.getByRole("button", { name: /\/compact/ });
  const lastCommand = screen.getByRole("button", { name: "/Daily", exact: true });
  await expect.element(screen.getByRole("button", { name: /\/new/ })).not.toBeInTheDocument();
  await expect.element(compact).toHaveFocus();
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(lastCommand).toHaveFocus();
  await userEvent.keyboard("{Home}");
  await expect.element(compact).toHaveFocus();
  await userEvent.keyboard("{End}");
  await expect.element(lastCommand).toHaveFocus();
  expect(opens).toBe(0);
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveFocus();

  // 设置列表收起时回焦模型入口；切换列表不重复请求模型。
  const chip = screen.getByRole("button", { name: /^Model and thinking settings, current/ });
  chip.element().focus();
  await userEvent.keyboard("{ArrowDown}");
  expect(opens).toBe(1);
  const modelEntry = screen.getByRole("button", { name: /Change model/ });
  await expect.element(modelEntry).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  const collapse = screen.getByRole("button", { name: "Back", exact: true });
  await expect.element(collapse).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  const choice = screen.getByRole("group", { name: "Change model", exact: true }).getByRole("button", { name: /Claude Sonnet 4/ });
  await expect.element(choice).toHaveFocus();
  await userEvent.keyboard("{Home}{Enter}");
  await expect.element(modelEntry).toHaveFocus();
  await userEvent.tab();
  await expect.element(screen.getByRole("slider")).toHaveFocus();
  expect(opens).toBe(1);
  await userEvent.keyboard("{Escape}");
  await expect.element(chip).toHaveFocus();
  await chip.click();
  expect(opens).toBe(2);
});

test("uses 16px action text in composer menus and keeps the current model and thinking level marked", async () => {
  await page.viewport(390, 844);
  const other: WireModel = { ...model, id: "other-model", name: "Other Model" };
  const screen = await renderPwa(<ComposerHarness commandModels={[model, other]} commands={commands} />);
  const probe = document.createElement("span");
  // 当前项用中性 selected 底与 ink 文字，不用主色。
  probe.style.color = "var(--pwa-ink)";
  probe.style.backgroundColor = "var(--pwa-selected)";
  document.querySelector(".pwa-root")!.append(probe);
  const ink = getComputedStyle(probe).color;
  const selectedBackground = getComputedStyle(probe).backgroundColor;

  await screen.getByRole("button", { name: "Pi commands", exact: true }).click();
  const skill = screen.getByRole("button", { name: "/skill:FrontEnd", exact: true });
  await expect.element(skill).toBeVisible();
  expect(getComputedStyle(skill.element()).fontSize).toBe("16px");
  await userEvent.keyboard("{Escape}");

  await screen.getByRole("button", { name: /^Model and thinking settings, current/ }).click();
  const modelEntry = screen.getByRole("button", { name: /Change model/ });
  await expect.element(modelEntry).toBeVisible();
  expect(getComputedStyle(modelEntry.element()).fontSize).toBe("16px");
  expect(modelEntry.element().textContent).toBe(model.name);
  const activeTick = document.querySelector<HTMLElement>(".pwa-composer-effort-ticks [data-current]")!;
  expect(activeTick.textContent).toBe("Medium");
  expect(getComputedStyle(activeTick).fontSize).toBe("13px");
  expect(getComputedStyle(activeTick).color).toBe(ink);
  await modelEntry.click();
  const list = screen.getByRole("group", { name: "Change model", exact: true });
  const selected = list.getByRole("button", { name: /Claude Sonnet 4/ }).element() as HTMLElement;
  const unselected = list.getByRole("button", { name: /Other Model/ }).element() as HTMLElement;
  await expect.poll(() => getComputedStyle(selected, "::before").backgroundColor).toBe(selectedBackground);
  expect(getComputedStyle(selected.querySelector(".pwa-command-copy > span")!).color).toBe(ink);
  expect(getComputedStyle(selected.querySelector(".pwa-command-copy > span")!).fontSize).toBe("16px");
  expect(selected.querySelector(".pwa-command-copy > small")).toBeNull();
  expect(selected.title).toContain("anthropic · claude-sonnet-4");
  expect(getComputedStyle(unselected, "::before").backgroundColor).not.toBe(selectedBackground);
  await userEvent.hover(unselected);
  unselected.focus();
  await expect.poll(() => getComputedStyle(selected, "::before").backgroundColor).toBe(selectedBackground);
  expect(getComputedStyle(unselected, "::before").backgroundColor).not.toBe(selectedBackground);
  await screen.getByRole("button", { name: "Back", exact: true }).click();
  probe.remove();
});

test("retrying a failed model list keeps the open panel through loading and recovery", async () => {
  const loaded = Promise.withResolvers<void>();
  function Models() {
    const [status, setStatus] = useState<ModelListStatus>("error");
    const retry = async () => {
      setStatus("loading");
      await loaded.promise;
      setStatus("success");
    };
    return <ContractComposer overrides={{ commandModelsStatus: status, commandModels: status === "success" ? [model] : [], onRetryModels: retry }} />;
  }
  const screen = await renderPwa(<Models />);
  await screen.getByRole("button", { name: /^Model and thinking settings, current/ }).click();
  await screen.getByRole("button", { name: /Change model/ }).click();
  const panel = document.querySelector('[data-composer-inline-panel="open"]')!;
  await screen.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.poll(() => panel.querySelector(".pwa-operation-list-status .pwa-spin")).not.toBeNull();
  expect(getComputedStyle(panel.querySelector(".pwa-operation-list-status")!).gap).toBe("6px");
  expect(panel.querySelector(".pwa-command-choice")).toBeNull();
  loaded.resolve();
  await expect.poll(() => panel.querySelector(".pwa-command-choice")).not.toBeNull();
  expect(document.querySelector('[data-composer-inline-panel="open"]')).toBe(panel);
});

test("uses standard row spacing and keeps Retry inside the model error menu", async () => {
  await page.viewport(390, 844);
  const onCommandsOpen = vi.fn();
  const screen = await renderPwa(<ComposerHarness commandModels={[]} commandModelsStatus="error" onCommandsOpen={onCommandsOpen} />);
  try {
    await screen.getByRole("button", { name: /^Model and thinking settings, current/ }).click();
    const models = screen.getByRole("button", { name: /Change model/ });
    await models.click();
    const rowStyle = getComputedStyle(screen.getByRole("button", { name: "Back", exact: true }).element());
    const spacing = [rowStyle.columnGap, rowStyle.paddingInlineStart, rowStyle.paddingBlockStart];
    const retry = screen.getByRole("button", { name: "Retry" });
    await expect.element(screen.getByText("Could not load models.")).toBeVisible();
    const retryStyle = getComputedStyle(retry.element());
    expect([retryStyle.columnGap, retryStyle.paddingInlineStart, retryStyle.paddingBlockStart]).toEqual(spacing);
    await retry.click();
    expect(onCommandsOpen).toHaveBeenCalledTimes(2);
    await expect.element(retry).toBeVisible();
  } finally {
    await screen.unmount();
    await page.viewport(1280, 900);
  }
});

test.each([[1280, 900], [390, 844], [390, 500], [756, 413]])("keeps the Composer model menu usable at %ix%i", async (width, height) => {
  await page.viewport(width, height);
  const models = Array.from({ length: 24 }, (_, index) => ({ ...model, id: `composer-${index}`, name: `Model ${index} ${"Long name ".repeat(15)}` }));
  const screen = await renderPwa(<ComposerHarness commandModels={models} initialDraft={"Unsent draft line\n".repeat(8)} />);
  try {
    const chip = screen.getByRole("button", { name: /^Model and thinking settings, current/ });
    chip.element().focus();
    await chip.click();
    await screen.getByRole("button", { name: /Change model/ }).click();
    const menu = screen.getByRole("region", { name: "Model and thinking" });
    await expect.poll(() => menu.element().getBoundingClientRect().top >= 0).toBe(true);
    const dropdown = menu.element().querySelector<HTMLElement>(".pwa-composer-inline-panel-scroll")!;
    const clip = menu.element().querySelector(".pwa-composer-inline-panel-clip")!;
    await Promise.allSettled(clip.getAnimations().map(animation => animation.finished));
    expect(dropdown.querySelector("input[type=range]")).toBeNull();
    const box = dropdown.getBoundingClientRect();
    const card = document.querySelector(".pwa-composer-card")!.getBoundingClientRect();
    expect(box.top).toBeGreaterThanOrEqual(card.top);
    expect(box.bottom).toBeLessThanOrEqual(document.querySelector(".pwa-composer-input")!.getBoundingClientRect().top);
    expect(box.left).toBeGreaterThanOrEqual(card.left);
    expect(box.right).toBeLessThanOrEqual(card.right);
    expect(box.right).toBeLessThanOrEqual(width);
    expect(dropdown.scrollWidth).toBeLessThanOrEqual(dropdown.clientWidth);
    expect(dropdown.scrollHeight).toBeGreaterThan(dropdown.clientHeight);
    expect(getComputedStyle(dropdown).overflowY).toBe("auto");
    expect(getComputedStyle(dropdown).zIndex).toBe("auto");
    expect(dropdown.clientHeight).toBeLessThanOrEqual(Math.min(288, height * 0.36));
    for (const item of dropdown.querySelectorAll<HTMLElement>('[data-composer-panel-item]')) {
      expect(Math.round(item.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    }
    dropdown.scrollTop = dropdown.scrollHeight;
    const last = dropdown.querySelector<HTMLElement>('[data-composer-panel-item]:last-child')!;
    const lastBox = last.getBoundingClientRect();
    expect(lastBox.bottom).toBeLessThanOrEqual(box.bottom + 1);
    const visibleTop = Math.max(lastBox.top, box.top);
    expect(last.contains(document.elementFromPoint(lastBox.x + lastBox.width / 2, (visibleTop + lastBox.bottom) / 2))).toBe(true);
    await page.screenshot({ path: `../../../.vitest/screenshots/menu-composer-${width}x${height}.png` });
    await userEvent.keyboard("{Escape}");
    await settleOverlayFocus();
    await expect.element(chip).toHaveFocus();
  } finally {
    await screen.unmount();
    await page.viewport(1280, 900);
  }
});

test("accepts dragged files on the composer, leaves text drags native and blocks file drops elsewhere", async () => {
  const attachments: File[][] = [];
  const screen = await renderPwa(<PwaAppShell runtimeNotice={null}><ComposerHarness onAddFiles={files => attachments.push(files)} /></PwaAppShell>);
  const form = document.querySelector<HTMLFormElement>(".pwa-composer")!;
  const card = form.querySelector<HTMLElement>(".pwa-composer-card")!;
  const textarea = screen.getByRole("textbox").element() as HTMLTextAreaElement;
  const file = new File(["image"], "dropped.png", { type: "image/png" });
  const withFiles = () => { const data = new DataTransfer(); data.items.add(file); return data; };
  const drag = (target: Element, type: string, dataTransfer: DataTransfer) => {
    const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer });
    target.dispatchEvent(event);
    return event;
  };
  const accent = () => { const probe = document.createElement("span"); probe.style.color = "var(--pwa-accent)"; form.append(probe); const color = getComputedStyle(probe).color; probe.remove(); return color; };
  try {
    const files = withFiles();
    drag(textarea, "dragenter", files);
    const over = drag(textarea, "dragover", files);
    expect(over.defaultPrevented).toBe(true);
    await expect.poll(() => form.hasAttribute("data-file-drag")).toBe(true);
    await expect.poll(() => getComputedStyle(card).borderTopColor).toBe(accent());
    expect(drag(textarea, "drop", files).defaultPrevented).toBe(true);
    expect(attachments).toEqual([[file]]);
    expect(attachments[0][0]).toBe(file);
    await expect.poll(() => form.hasAttribute("data-file-drag")).toBe(false);

    // 子元素之间移动时 dragenter／dragleave 成对出现，指针仍在输入区内就不撤销提示；离开最外层才撤销。
    const moving = withFiles();
    drag(form, "dragenter", moving);
    drag(textarea, "dragenter", moving);
    drag(form, "dragleave", moving);
    // 等两帧让状态提交，确认中间的 dragleave 没有撤销提示。
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(form.hasAttribute("data-file-drag")).toBe(true);
    drag(textarea, "dragleave", moving);
    await expect.poll(() => form.hasAttribute("data-file-drag")).toBe(false);

    // 拖动文字不接管，仍由浏览器插入输入框。
    const text = new DataTransfer();
    text.setData("text/plain", "dragged words");
    drag(textarea, "dragenter", text);
    expect(drag(textarea, "dragover", text).defaultPrevented).toBe(false);
    await expect.poll(() => form.hasAttribute("data-file-drag")).toBe(false);

    // 输入区之外的文件拖放被拦截，浏览器不会离开应用打开文件。
    const outside = screen.getByRole("button", { name: "Outside composer" }).element();
    const elsewhere = withFiles();
    expect(drag(outside, "dragover", elsewhere).defaultPrevented).toBe(true);
    expect(drag(outside, "drop", elsewhere).defaultPrevented).toBe(true);
    expect(attachments).toHaveLength(1);

    // 不能添加附件时（如断线）不提示、不加入，拖放同样被拦截。
    screen.getByTestId("composer-go-offline").element().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await expect.poll(() => (screen.getByRole("button", { name: "Add attachments" }).element() as HTMLButtonElement).disabled).toBe(true);
    const offline = withFiles();
    drag(textarea, "dragenter", offline);
    expect(drag(textarea, "dragover", offline).defaultPrevented).toBe(true);
    await expect.poll(() => form.hasAttribute("data-file-drag")).toBe(false);
    expect(drag(textarea, "drop", offline).defaultPrevented).toBe(true);
    expect(attachments).toHaveLength(1);
  } finally {
    await screen.unmount();
  }
});

test("passes selected originals and pasted files without converting them", async () => {
  await page.viewport(390, 844);
  const attachments: File[][] = [];
  const screen = await renderPwa(<ComposerHarness onAddFiles={files => attachments.push(files)} />);
  const imageInput = getFileInput();
  expect(imageInput.accept).toBe("");
  expect(imageInput.multiple).toBe(true);
  expect(imageInput.hasAttribute("capture")).toBe(false);

  const textarea = screen.getByRole("textbox").element() as HTMLTextAreaElement;
  const imageFile = new File(["image"], "clipboard.webp", { type: "image/webp" });
  const imageClipboard = new DataTransfer();
  imageClipboard.items.add(imageFile);
  const imagePaste = new ClipboardEvent("paste", {
    bubbles: true,
    cancelable: true,
    clipboardData: imageClipboard,
  });
  textarea.dispatchEvent(imagePaste);
  expect(imagePaste.defaultPrevented).toBe(true);
  expect(attachments).toEqual([[imageFile]]);
  expect(attachments[0][0]).toBe(imageFile);

  const textFile = new File(["plain text"], "notes.txt", { type: "text/plain" });
  const textClipboard = new DataTransfer();
  textClipboard.items.add(textFile);
  const textPaste = new ClipboardEvent("paste", {
    bubbles: true,
    cancelable: true,
    clipboardData: textClipboard,
  });
  textarea.dispatchEvent(textPaste);
  expect(textPaste.defaultPrevented).toBe(true);
  expect(attachments[1][0]).toBe(textFile);

  const selected = new DataTransfer();
  selected.items.add(imageFile);
  selected.items.add(textFile);
  const captured = new File(["camera original"], "camera.heic", { type: "image/heic" });
  selected.items.add(captured);
  imageInput.files = selected.files;
  imageInput.dispatchEvent(new Event("change", { bubbles: true }));
  expect(attachments[2]).toHaveLength(3);
  expect(attachments[2][0]).toBe(imageFile);
  expect(attachments[2][1]).toBe(textFile);
  expect(attachments[2][2]).toBe(captured);
  expect(imageInput.value).toBe("");
});

test.each([1280, 390])("keeps the file input mounted after menu close and resets repeated selections at %ipx", async (width) => {
  await page.viewport(width, 844);
  const attachments: File[][] = [];
  const screen = await renderPwa(<ComposerHarness onAddFiles={files => attachments.push(files)} />);
  try {
    const imageInput = getFileInput();
    const trigger = screen.getByRole("button", { name: "Add attachments" });
    let chooserOpens = 0;
    imageInput.addEventListener("click", (event) => {
      event.preventDefault();
      chooserOpens += 1;
    });
    expect(getComputedStyle(imageInput).display).toBe("none");
    expect(imageInput.closest('.pwa-composer-panel-slot')).toBeNull();

    const openChooser = async () => {
      trigger.element().focus();
      await trigger.click();
      expect(document.querySelector(".pwa-composer-panel-slot")).toBeNull();
      await expect.element(trigger).toHaveFocus();
      expect(getFileInput()).toBe(imageInput);
    };

    await openChooser();
    imageInput.dispatchEvent(new Event("cancel", { bubbles: true }));
    imageInput.files = new DataTransfer().files;
    imageInput.dispatchEvent(new Event("change", { bubbles: true }));
    expect(attachments).toEqual([]);

    const file = new File(["image"], "chosen.webp", { type: "image/webp" });
    for (let selection = 0; selection < 2; selection += 1) {
      await openChooser();
      const transfer = new DataTransfer();
      transfer.items.add(file);
      imageInput.files = transfer.files;
      expect(imageInput.value).toContain("chosen.webp");
      imageInput.dispatchEvent(new Event("change", { bubbles: true }));
      await expect.poll(() => attachments.length).toBe(selection + 1);
      expect(attachments[selection][0]).toBe(file);
      expect(imageInput.value).toBe("");
      expect(imageInput.files).toHaveLength(0);
      await screen.getByRole("button", { name: "Remove chosen.webp" }).click();
    }
    expect(chooserOpens).toBe(3);
  } finally {
    await screen.unmount();
    await page.viewport(1280, 900);
  }
});

test("collapses the list after choosing a model, then adjusts thinking without closing the panel", async () => {
  let commandOpens = 0;
  const selectedModels: WireModel[] = [];
  const selectedThinking: ThinkingLevel[] = [];
  const screen = await renderPwa(
    <ComposerHarness
      onCommandsOpen={() => { commandOpens += 1; }}
      onSetModel={(nextModel) => selectedModels.push(nextModel)}
      onSetThinking={(level) => selectedThinking.push(level)}
    />,
  );
  const chip = screen.getByRole("button", { name: /^Model and thinking settings, current/ });

  await chip.click();
  expect(commandOpens).toBe(1);
  await screen.getByRole("button", { name: /Change model/ }).click();
  const modelGroup = screen.getByRole("group", { name: "Change model" });
  await expect.element(modelGroup).toBeVisible();
  await modelGroup.getByRole("button", { name: /^Claude Sonnet 4 anthropic · claude-sonnet-4/ }).click();
  await expect.poll(() => selectedModels).toEqual([model]);
  await expect.element(modelGroup).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: /Change model/ })).toHaveFocus();
  await expect.element(chip).toHaveAttribute("aria-expanded", "true");
  expect(commandOpens).toBe(1);
  const slider = screen.getByRole("slider", { name: "Thinking level" });
  slider.element().focus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.poll(() => selectedThinking).toEqual(["high"]);
  await expect.element(slider).toHaveAttribute("aria-valuetext", "high");
  await expect.element(slider).toHaveFocus();
});

test("resets a closing model settings subview even when reopened before the fade completes", async () => {
  const screen = await renderPwa(<ComposerHarness />);
  const chip = screen.getByRole("button", { name: /^Model and thinking settings, current/ });
  await chip.click();
  await screen.getByRole("button", { name: /Change model/ }).click();
  await expect.element(screen.getByRole("button", { name: "Back", exact: true })).toBeVisible();
  (chip.element() as HTMLElement).click();
  await expect.element(chip).toHaveAttribute("aria-expanded", "false");
  (chip.element() as HTMLElement).click();
  await expect.element(screen.getByRole("button", { name: /Change model/ })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Back", exact: true })).not.toBeInTheDocument();
  await screen.unmount();
});

test.each([false, true])("hands off once before menu exit even on parent destruction (unmount=%s)", async unmount => {
  const menusAtCallback: Array<Element | null> = [];
  const screen = await renderPwa(<ComposerHarness onCompactSession={() => { menusAtCallback.push(document.querySelector(".pwa-composer-panel-slot")); }} />);
  const trigger = screen.getByRole("button", { name: "Pi commands" });
  await trigger.click();
  const item = screen.getByRole("button", { name: /\/compact/ }).element();
  item.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  item.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  if (unmount) await screen.unmount();
  else (trigger.element() as HTMLElement).click(); // 重新展开不依赖退出完成，也不能重复执行。
  expect(menusAtCallback).toHaveLength(1);
  expect(menusAtCallback[0]).not.toBeNull();
  await finishCssTransitions();
  expect(menusAtCallback).toHaveLength(1);
  if (!unmount) {
    await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByRole("button", { name: /\/compact/ })).toBeVisible();
    await screen.unmount();
  }
});

test("gates session commands while working and disables model settings actions when an action is pending", async () => {
  const screen = await renderPwa(<ComposerHarness initialWorking />);
  await screen.getByRole("button", { name: "Pi commands" }).click();
  await expect.element(screen.getByRole("button", { name: /\/new/ })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: /\/compact/ })).toBeDisabled();
  await userEvent.keyboard("{Escape}");

  const chip = screen.getByRole("button", { name: /^Model and thinking settings, current/ });
  await chip.click();
  const changeModel = screen.getByRole("button", { name: /Change model/ });
  const thinkingLevel = screen.getByRole("slider", { name: "Thinking level" });
  await expect.element(changeModel).toBeEnabled();
  await expect.element(thinkingLevel).toBeEnabled();

  screen.getByTestId("composer-set-command-pending").element().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  await expect.element(changeModel).toBeDisabled();
  await expect.element(thinkingLevel).not.toBeInTheDocument();
});

test("keeps list collapse enabled after model choices become pending", async () => {
  const screen = await renderPwa(<ComposerHarness />);
  const chip = screen.getByRole("button", { name: /^Model and thinking settings, current/ });
  chip.element().focus();
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(screen.getByRole("button", { name: /Change model/ })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  const collapse = screen.getByRole("button", { name: "Back", exact: true });
  await expect.element(collapse).toHaveFocus();
  screen.getByTestId("composer-set-command-pending").element().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  const list = screen.getByRole("group", { name: "Change model", exact: true });
  await expect.element(list.getByRole("button", { name: /Claude Sonnet 4/ })).toBeDisabled();
  await expect.element(collapse).toBeEnabled();
  await userEvent.keyboard("{End}");
  await expect.element(collapse).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(document.activeElement).not.toBe(document.body);
  await userEvent.keyboard("{Escape}");
  await expect.element(chip).toHaveFocus();
});

test("updates Stop and Send client state through working, stopping, image sending, and offline transitions", async () => {
  let stopCalls = 0;
  let sendCalls = 0;
  const screen = await renderPwa(
    <ComposerHarness
      onStop={() => { stopCalls += 1; }}
      onSend={() => { sendCalls += 1; }}
    />,
  );
  const textarea = screen.getByRole("textbox");

  await expect.element(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  screen.getByTestId("composer-toggle-working").element().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  const stop = screen.getByRole("button", { name: "Stop current task" });
  await expect.element(stop).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Send message" })).not.toBeInTheDocument();
  await stop.click();
  expect(stopCalls).toBe(1);

  // 运行中有草稿时同一位置换成发送，消息交给 Extension 排队。
  screen.getByTestId("composer-set-draft").element().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  await expect.element(textarea).toHaveValue("Continue this task");
  await expect.element(screen.getByRole("button", { name: "Stop current task" })).not.toBeInTheDocument();
  const workingSend = screen.getByRole("button", { name: "Send message" });
  await expect.element(workingSend).toBeEnabled();
  await workingSend.click();
  await expect.poll(() => sendCalls).toBe(1);

  await userEvent.clear(textarea);
  screen.getByTestId("composer-set-stopping").element().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  const stopping = screen.getByRole("button", { name: "Stopping current task" });
  await expect.element(stopping).toBeDisabled();
  await expect.element(stopping).toHaveAttribute("aria-busy", "true");
  expect(stopping.element().querySelector("svg.lucide-square")?.getAttribute("width")).toBe("16");
  expect(stopping.element().querySelector(".pwa-spin")).toBeNull();
  expect(document.querySelector(".pwa-composer-hint-line")).toBeNull();

  screen.getByTestId("composer-set-attachment").element().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  screen.getByTestId("composer-set-sending-image").element().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  await expect.element(textarea).not.toHaveAttribute("readonly");
  await expect.element(textarea).toBeEnabled();
  await expect.element(screen.getByRole("button", { name: "Remove Queued image" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Stopping current task" })).not.toBeInTheDocument();

  screen.getByTestId("composer-go-offline").element().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  const offlineSend = screen.getByRole("button", { name: "Send message" });
  await expect.element(offlineSend).toBeDisabled();
  await expect.element(textarea).not.toHaveAttribute("readonly");
  await expect.element(textarea).toBeEnabled();
  await expect.element(screen.getByRole("button", { name: "Pi commands" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Add attachments" })).toBeDisabled();
});

test.each([[1280, 900], [390, 844]])("allows editing the next draft while uploading, without adding files or sending at %ix%i", async (width, height) => {
  await page.viewport(width, height);
  const draft = Array.from({ length: 12 }, (_, index) => `Attachment instructions line ${index + 1}`).join("\n");
  let sends = 0;
  let added = 0;
  const screen = await renderPwa(<ComposerHarness initialDraft={draft} onSend={() => { sends += 1; }} onAddFiles={() => { added += 1; }} />);
  try {
    const textbox = screen.getByRole("textbox");
    const input = textbox.element() as HTMLTextAreaElement;
    const editableColor = getComputedStyle(input).color;
    screen.getByTestId("composer-set-sending-image").element().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await expect.element(textbox).not.toHaveAttribute("readonly");
    await expect.element(textbox).toBeEnabled();
    await expect.element(textbox).toHaveValue(draft);
    expect(getComputedStyle(input).color).toBe(editableColor);
    expect(getComputedStyle(input).opacity).toBe("1");
    expect(getComputedStyle(input).overflowY).toBe("auto");
    await textbox.click();
    input.setSelectionRange(0, 10);
    expect(document.activeElement).toBe(input);
    expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe(draft.slice(0, 10));
    await userEvent.keyboard("Follow-up");
    await expect.element(textbox).toHaveValue(`Follow-up${draft.slice(10)}`);
    await expect.element(screen.getByRole("button", { name: "Pi commands" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: /^Model and thinking settings/ })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Add attachments" })).toBeDisabled();
    dispatchEnter(input);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File(["not added"], "extra.txt"));
    input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
    input.scrollTop = input.scrollHeight;
    expect(input.scrollTop).toBeGreaterThan(0);
    document.querySelector("form.pwa-composer")!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
    expect(sends).toBe(0);
    expect(added).toBe(0);
    await expect.element(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  } finally {
    await screen.unmount();
    await page.viewport(1280, 900);
  }
});

test("prevents duplicate native submits until an asynchronous send settles, then permits the next submit", async () => {
  let attempts = 0;
  let completed = false;
  let resolveSend!: () => void;
  const pendingSend = new Promise<void>((resolve) => {
    resolveSend = resolve;
  });
  const screen = await renderPwa(
    <ComposerHarness
      initialDraft="Review this change"
      onSend={() => {
        attempts += 1;
        return pendingSend.then(() => { completed = true; });
      }}
    />,
  );
  const form = document.querySelector<HTMLFormElement>("form.pwa-composer");
  expect(form).not.toBeNull();

  expect(form!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }))).toBe(false);
  expect(form!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }))).toBe(false);
  const attemptsBeforeCompletion = attempts;

  resolveSend();
  await expect.poll(() => completed).toBe(true);
  expect(form!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }))).toBe(false);

  expect(attemptsBeforeCompletion).toBe(1);
  expect(attempts).toBe(2);
  await expect.element(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
});

test.each([[1280, 900], [390, 844]])("shows the current model beside Send and opens shared settings at %ix%i", async (width, height) => {
  await page.viewport(width, height);
  let modelChoices = 0;
  let thinkingChoices = 0;
  let opens = 0;
  const other: WireModel = { ...model, id: "other-model", name: "Other Model" };
  const screen = await renderPwa(<ComposerHarness commandModels={[model, other]} onCommandsOpen={() => { opens += 1; }} onSetModel={() => { modelChoices += 1; }} onSetThinking={() => { thinkingChoices += 1; }} />);
  try {
    const chip = screen.getByRole("button", { name: "Model and thinking settings, current Claude Sonnet 4, thinking level medium" });
    await expect.element(chip).toBeVisible();
    const chipElement = chip.element();
    const send = screen.getByRole("button", { name: "Send message" }).element();
    // 工具栏只写模型名；读屏仍可读到已确认的思考级别。
    expect(chipElement.getBoundingClientRect().right).toBeLessThanOrEqual(send.getBoundingClientRect().left);
    expect(chipElement.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    expect(chipElement.textContent).toBe("Claude Sonnet 4");
    expect(getComputedStyle(chipElement).fontFamily).toContain("monospace");
    expect(getComputedStyle(screen.getByRole("textbox").element()).fontFamily).toContain("sans-serif");
    await chip.click();
    await expect.element(screen.getByRole("group", { name: "Model and thinking" })).toBeVisible();
    expect(opens).toBe(1);
    const settings = screen.getByRole("region", { name: "Model and thinking" }).element();
    expect(settings.querySelectorAll('[data-composer-panel-item]:not([inert] *)')).toHaveLength(1);
    expect(getComputedStyle(settings.querySelector(".pwa-composer-dial-model-name")!).fontFamily).toContain("sans-serif");
    expect(settings.textContent).not.toMatch(/\/new|\/compact/);
    await page.screenshot({ path: `../../../.vitest/screenshots/menu-settings-root-${width}x${height}.png` });
    await screen.getByRole("button", { name: /Change model/ }).click();
    await expect.element(screen.getByRole("group", { name: "Change model" })).toBeVisible();
    await screen.getByRole("button", { name: /^Other Model anthropic · / }).click();
    await expect.poll(() => modelChoices).toBe(1);
    await expect.element(screen.getByRole("group", { name: "Change model" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: /Change model/ })).toHaveFocus();
    const slider = screen.getByRole("slider", { name: "Thinking level" });
    slider.element().focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect.poll(() => thinkingChoices).toBe(1);
    await expect.element(slider).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("button", { name: "Model and thinking settings, current Claude Sonnet 4, thinking level high", exact: true })).toHaveFocus();
  } finally {
    await screen.unmount();
    await page.viewport(1280, 900);
  }
});

test.each([[1280, 900], [390, 844]])("keeps an empty catalog reachable without assuming thinking choices at %ix%i", async (width, height) => {
  await page.viewport(width, height);
  const chosen: ThinkingLevel[] = [];
  const screen = await renderPwa(<ComposerHarness commandModels={[]} commandCurrentModel={null} onSetThinking={(level) => chosen.push(level)} />);
  try {
    const chip = screen.getByRole("button", { name: /^Model and thinking settings, current Current model unavailable/ });
    await expect.element(chip).toBeVisible();
    await chip.click();
    await screen.getByRole("button", { name: /Change model/ }).click();
    await expect.element(screen.getByText("No models available.", { exact: true })).toBeVisible();
    await screen.getByRole("button", { name: "Back", exact: true }).click();
    const menu = screen.getByRole("region", { name: "Model and thinking" }).element();
    expect(menu.querySelectorAll('[data-composer-panel-item]:not([inert] *)')).toHaveLength(1);
    expect(menu.textContent).not.toMatch(/\/new|\/compact/);
    await expect.element(screen.getByRole("slider")).not.toBeInTheDocument();
    expect(chosen).toEqual([]);
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("region", { name: "Model and thinking" })).not.toBeInTheDocument();
    await expect.element(chip).toHaveFocus();
  } finally {
    await screen.unmount();
    await page.viewport(1280, 900);
  }
});

test("keeps the model settings and the Pi command menu exclusive, closes on Escape, and disables the model chip offline", async () => {
  const screen = await renderPwa(<ComposerHarness />);
  try {
    await screen.getByRole("button", { name: "Pi commands" }).click();
    await expect.element(screen.getByRole("button", { name: /\/new/ })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: /\/compact/ })).toBeVisible();
    const chip = screen.getByRole("button", { name: /^Model and thinking settings, current/ });
    await chip.click();
    await expect.element(screen.getByRole("group", { name: "Model and thinking" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /\/compact/ })).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("group", { name: "Model and thinking" })).not.toBeInTheDocument();
    await expect.element(chip).toHaveFocus();

    screen.getByTestId("composer-go-offline").element().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await expect.element(chip).toBeDisabled();
  } finally {
    await screen.unmount();
  }
});


test("operation hint owns the single overlaid notice line with a text-sized spinner", async () => {
  await page.viewport(390, 844);
  const screen = await renderPwa(<ComposerHarness operationHint={{ text: "Compacting context…", tone: "running", busy: true }} attachmentNotice="Uploads paused" />);
  try {
    expect(document.querySelectorAll(".pwa-composer-hint")).toHaveLength(1);
    const hint = document.querySelector<HTMLElement>(".pwa-composer-hint")!;
    expect(hint.textContent).toContain("Compacting context…");
    expect(hint.textContent).not.toContain("Uploads paused");
    expect(hint.getAttribute("data-tone")).toBe("running");
    const spinner = hint.querySelector("svg")!;
    const text = hint.querySelector("span")!;
    const fontSize = Math.round(Number.parseFloat(getComputedStyle(text).fontSize));
    expect(Math.round(Number.parseFloat(getComputedStyle(spinner).width))).toBe(fontSize);
    expect(Math.round(text.getBoundingClientRect().left - spinner.getBoundingClientRect().right)).toBe(6);
    const card = document.querySelector<HTMLElement>(".pwa-composer-card")!;
    expect(card.contains(hint)).toBe(false);
    expect(hint.getBoundingClientRect().bottom).toBe(card.getBoundingClientRect().top);
  } finally { await screen.unmount(); }
});

test("keeps the hint height, updates valid actions, and returns only invalidated action focus to the draft", async () => {
  await page.viewport(390, 844);
  const first = vi.fn();
  const last = vi.fn();
  const automatic: OperationHint = { text: "Retrying automatically", busy: true, tone: "neutral", transitionKey: "connection:auto-retry", action: { label: "Retry now", onAction: first } };
  const manual: OperationHint = { ...automatic, text: "Connection unavailable", busy: false, transitionKey: "connection:manual-retry", action: { label: "Retry now", onAction: last } };
  const view = (hint: OperationHint | null) => <ComposerHarness operationHint={hint} attachmentNotice="Uploads paused" />;
  const screen = await renderPwa(view(automatic));
  try {
    await finishCssTransitions();
    const card = document.querySelector<HTMLElement>(".pwa-composer-card")!;
    const height = card.getBoundingClientRect().height;
    const retry = screen.getByRole("button", { name: "Retry now" });
    const button = retry.element() as HTMLButtonElement;
    const input = screen.getByRole("textbox").element();
    const box = button.getBoundingClientRect();
    expect(box.height).toBeGreaterThanOrEqual(44);
    for (const y of [box.top + 1, box.bottom - 1]) {
      expect(button.contains(document.elementFromPoint(box.left + box.width / 2, y))).toBe(true);
    }
    button.focus();
    const rerender = (hint: OperationHint | null) => screen.rerender(<PwaUiProvider><div className="pwa-root">{view(hint)}</div></PwaUiProvider>);
    await rerender(manual);
    expect(retry.element()).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(card.getBoundingClientRect().height).toBe(height);
    await retry.click();
    expect(first).not.toHaveBeenCalled();
    expect(last).toHaveBeenCalledOnce();
    await rerender(null);
    expect(retry.query()).toBeNull();
    expect(screen.getByRole("status").element().textContent).toBe("Uploads paused");
    expect(document.activeElement).not.toBe(input);
    expect(card.getBoundingClientRect().height).toBe(height);

    await rerender(manual);
    await userEvent.keyboard("{Tab}");
    retry.element().focus();
    expect(retry.element().matches(":focus-visible")).toBe(true);
    await rerender(null);
    expect(document.activeElement).toBe(input);

    const outside = screen.getByRole("button", { name: "Outside composer" }).element() as HTMLButtonElement;
    outside.focus();
    await rerender(manual);
    await rerender({ ...manual, action: { ...manual.action!, disabled: true } });
    expect(document.activeElement).toBe(outside);
  } finally { await screen.unmount(); }
});

test("returns focused action to the draft even when the hint exits immediately", async () => {
  const hint: OperationHint = { text: "Restoring", tone: "running", busy: true, exitImmediately: true, action: { label: "Cancel", onAction: () => {} } };
  const screen = await renderPwa(<ComposerHarness operationHint={hint} />);
  try {
    const button = screen.getByRole("button", { name: "Cancel", exact: true }).element() as HTMLButtonElement;
    await userEvent.keyboard("{Tab}");
    button.focus();
    expect(button.matches(":focus-visible")).toBe(true);
    await screen.rerender(<PwaUiProvider><div className="pwa-root"><ComposerHarness /></div></PwaUiProvider>);
    expect(document.querySelector(".pwa-composer-hint-slot")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("textbox").element());
  } finally { await screen.unmount(); }
});

test("the overlaid hint fades without resizing the card and stays silent while it leaves", async () => {
  await page.viewport(390, 844);
  const hint = { text: "Compacting context…", tone: "running" as const, busy: true };
  const screen = await renderPwa(<ComposerHarness operationHint={hint} />);
  try {
    const card = document.querySelector<HTMLElement>(".pwa-composer-card")!;
    const line = document.querySelector<HTMLElement>(".pwa-composer-hint")!;
    // 沿用浮动入口与局部提示的进出：只过渡透明度，高度一次到位。
    expect(line.classList.contains("pwa-presence")).toBe(true);
    expect(getComputedStyle(line).transitionProperty).toContain("opacity");
    expect(getComputedStyle(line).transitionProperty).not.toContain("height");
    const shown = Math.round(card.getBoundingClientRect().height);
    await screen.rerender(<PwaUiProvider><div className="pwa-root"><ComposerHarness operationHint={null} /></div></PwaUiProvider>);
    // 隐藏后读屏不再读到提示：淡出副本不带 status 角色与 .pwa-composer-hint，且 inert。
    expect(document.querySelector(".pwa-composer-hint")).toBeNull();
    const leaving = document.querySelector<HTMLElement>(".pwa-composer-hint-line")!;
    expect(leaving.getAttribute("data-presence")).toBe("leaving");
    expect(leaving.getAttribute("aria-hidden")).toBe("true");
    expect(leaving.getAttribute("role")).toBeNull();
    expect(leaving.hasAttribute("inert")).toBe(true);
    expect(Math.round(card.getBoundingClientRect().height)).toBe(shown);
    await expect.poll(() => document.querySelector(".pwa-composer-hint-line")).toBeNull();
    expect(Math.round(card.getBoundingClientRect().height)).toBe(shown);
  } finally { await screen.unmount(); }
});

test("the overlaid hint leaves at once while the own-send transition owns the footer height", async () => {
  await page.viewport(390, 844);
  const harness = (operationHint: OperationHint | null) => <PwaUiProvider><div className="pwa-root"><div className="pwa-chat-footer" data-own-send=""><ComposerHarness operationHint={operationHint} /></div></div></PwaUiProvider>;
  const screen = await renderPwa(<div className="pwa-chat-footer" data-own-send=""><ComposerHarness operationHint={{ text: "Compacting context…", tone: "running", busy: true }} /></div>);
  try {
    const card = document.querySelector<HTMLElement>(".pwa-composer-card")!;
    const shown = Math.round(card.getBoundingClientRect().height);
    await screen.rerender(harness(null));
    // 副本立即不占位：要么已移除，要么在移除前隐藏。
    const leaving = document.querySelector<HTMLElement>(".pwa-composer-hint-line");
    if (leaving) expect(getComputedStyle(leaving).display).toBe("none");
    const settled = Math.round(card.getBoundingClientRect().height);
    expect(settled).toBe(shown);
    // 过渡先结束、标记移除后，尚未卸载的副本也不能重新占位。
    delete document.querySelector<HTMLElement>(".pwa-chat-footer")!.dataset.ownSend;
    expect(Math.round(card.getBoundingClientRect().height)).toBe(settled);
    await expect.poll(() => document.querySelector(".pwa-composer-hint-line")).toBeNull();
    expect(Math.round(card.getBoundingClientRect().height)).toBe(settled);
  } finally { await screen.unmount(); }
});

test("the hint sits above the card without a separate surface", async () => {
  await page.viewport(390, 844);
  const screen = await renderPwa(<ComposerHarness operationHint={{ text: "Compacting context…", tone: "neutral", busy: false }} />);
  try {
    await finishCssTransitions();
    const card = document.querySelector<HTMLElement>(".pwa-composer-card")!.getBoundingClientRect();
    const line = document.querySelector<HTMLElement>(".pwa-composer-hint-line")!;
    const text = line.querySelector("span")!.getBoundingClientRect();
    expect(line.getBoundingClientRect().bottom).toBe(card.top);
    expect(card.top - text.bottom).toBeGreaterThanOrEqual(8);
    expect(card.top - text.bottom).toBeLessThanOrEqual(13);
    expect(getComputedStyle(line).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(getComputedStyle(line).boxShadow).toBe("none");
  } finally { await screen.unmount(); }
});

test("unconfirmed operation hint is neutral without a spinner", async () => {
  await page.viewport(390, 844);
  const screen = await renderPwa(<ComposerHarness operationHint={{ text: "Compaction not confirmed. Reconnect to check before compacting again.", tone: "neutral", busy: false }} />);
  try {
    const hint = document.querySelector<HTMLElement>(".pwa-composer-hint")!;
    expect(hint.getAttribute("data-tone")).toBe("neutral");
    expect(hint.querySelector("svg")).toBeNull();
    expect(hint.textContent).toContain("Compaction not confirmed.");
  } finally { await screen.unmount(); }
});

test("sending from a focused input keeps focus so the soft keyboard stays open", async () => {
  let sends = 0;
  const screen = await renderPwa(<ComposerHarness initialDraft="Ready" onSend={() => { sends += 1; }} />);
  try {
    const input = screen.getByRole("textbox", { name: /Message your agent/i }).element() as HTMLTextAreaElement;
    input.focus();
    const send = screen.getByRole("button", { name: "Send message", exact: true });
    // 按下发送不抢走焦点；未聚焦输入框时保留按钮默认行为。
    const pressed = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    send.element().dispatchEvent(pressed);
    expect(pressed.defaultPrevented).toBe(true);
    await send.click();
    await expect.poll(() => sends).toBe(1);
    expect(document.activeElement).toBe(input);
    input.blur();
    const unfocused = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    send.element().dispatchEvent(unfocused);
    expect(unfocused.defaultPrevented).toBe(false);
  } finally { await screen.unmount(); }
});

test("dismisses the soft keyboard after a successful send on a touch phone", async () => {
  // 无头 Chromium 关闭触控模拟后无法恢复指针媒体特性，只替换布局与触屏两条查询。
  const original = window.matchMedia.bind(window);
  vi.stubGlobal("matchMedia", (query: string) => query === MOBILE_LAYOUT_QUERY || query === TOUCH_INPUT_QUERY
    ? { ...original(query), matches: true } : original(query));
  let sends = 0;
  const screen = await renderPwa(<ComposerHarness initialDraft="Ready" clearOnSend onSend={() => { sends += 1; }} />);
  try {
    const input = screen.getByRole("textbox", { name: /Message your agent/i }).element() as HTMLTextAreaElement;
    input.focus();
    // 按下发送时仍不抢焦点，键盘在发送过渡期间保持打开；这里没有时间线过渡，发送成功即收起。
    const pressed = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    screen.getByRole("button", { name: "Send message", exact: true }).element().dispatchEvent(pressed);
    expect(pressed.defaultPrevented).toBe(true);
    await screen.getByRole("button", { name: "Send message", exact: true }).click();
    await expect.poll(() => sends).toBe(1);
    await expect.poll(() => document.activeElement === input).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    await screen.unmount();
  }
});
