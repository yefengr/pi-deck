import { createContext, memo, useContext, useId, useLayoutEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type FocusEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import type { WireCommand } from "@pi-deck/protocol/session";
import { ActionIcon, FileButton, Textarea, UnstyledButton } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { ArrowUp, ChevronDown, LoaderCircle, Plus, Slash, Square } from "lucide-react";
import type { ComposerAttachmentItem } from "./attachment-cards";
import { ComposerAttachmentTiles } from "./composer-attachment-tiles";
import { ComposerHint } from "./composer-hint";
import { ComposerCommandMenu, ComposerModelSettingsMenuPanel, type ComposerCommandAction, type ComposerModelSettingsView, type ModelListStatus } from "./composer-command-menu";
import { ComposerInlinePanel, composerPanelAvailableHeight, type ComposerInlinePanelHandle, type InlinePanelKind } from "./composer-inline-panel";
import { ComposerOverlayProvider, useComposerActionGuard, useComposerOverlay, type ComposerOverlay } from "./composer-overlay";
import { useComposerAutosize } from "./use-composer-autosize";
import type { ThinkingLevel, WireModel } from "@/lib/pi-deck/types";
import type { OperationHint } from "@/lib/pwa/operation-feedback";
import { useI18n } from "@/lib/i18n";
import { ComposerAttachmentPanel, hasValidPageFocus, scheduleFocusReturn } from "./composer-menu-state";
export { ComposerAttachmentPanel } from "./composer-menu-state";
export { ReadOnlyComposer } from "./composer-read-only-state";
import { hasKeyboardOverlay, ignoreShortcutEvent, isPrimaryModifier, useEnterSends } from "@/lib/pwa/keyboard-shortcuts";
import { DESKTOP_LAYOUT_QUERY } from "@/lib/ui/viewport-queries";
import { dismissKeyboardAfterSend } from "@/lib/pwa/dismiss-keyboard-after-send";
import { OWN_SEND_START_EVENT } from "@/lib/pwa/chat-footer-space";
import { slashCommandPrefix } from "@/lib/pwa/composer-slash-commands";
import { useFileDropTarget } from "./use-file-drop";

type MessageComposerProps = {
  attachments: readonly ComposerAttachmentItem[];
  canAttach: boolean;
  sendingAttachments: boolean;
  attachmentNotice?: string | null;
  operationHint?: OperationHint | null;
  connectionHint?: OperationHint | null;
  isOnline: boolean;
  sendReady?: boolean;
  isWorking: boolean;
  stopping: boolean;
  draft: string;
  onDraftChange: (value: string) => void;
  onSend: () => boolean | void | Promise<boolean | void>;
  onStop: () => void;
  onAddFiles: (files: File[]) => void;
  onRemoveAttachment: (id: string) => void;
  onRetryAttachment: (id: string) => void;
  commandModels: WireModel[];
  commandModelsStatus?: ModelListStatus;
  commandCurrentModel: WireModel | null;
  commandCurrentModelFallback: string | null;
  commandThinking: ThinkingLevel | null;
  commandAvailableThinkingLevels?: readonly ThinkingLevel[] | null;
  commandPendingAction: ComposerCommandAction | null;
  commands?: readonly WireCommand[];
  commandsTruncated?: boolean;
  commandsStatus?: ModelListStatus;
  onRetryCommands?: () => void;
  onCommandMenuOpen?: () => void;
  commandModelsHasMore?: boolean;
  onMoreModels?: () => void;
  onRetryModels?: () => void;
  commandsEnabled?: boolean;
  modelSettingsEnabled?: boolean;
  hideBuiltins?: boolean;
  newSession?: boolean;
  launchPending?: boolean;
  readOnly?: boolean;
  menuScopeKey?: string;
  onNewSession: () => void;
  onCompactSession: () => void;
  onSetModel: (model: WireModel) => void;
  onSetThinking: (level: ThinkingLevel) => void;
  onCommandsOpen: () => void;
  onInlinePanelActiveChange?: (active: boolean) => void;
  topTray?: ReactNode;
};

type ComposerContentProps = Omit<MessageComposerProps, "topTray">;
const TopTrayContext = createContext<ReactNode>(null);
function ComposerTopTray() { return useContext(TopTrayContext); }
function inlineKind(value: ComposerOverlay): InlinePanelKind | null {
  return value === "attachment" || value === "commands" || value === "model" ? value : null;
}

function SendStopIcons({ showStop, stopping }: { showStop: boolean; stopping: boolean }) {
  return <span className="pwa-composer-action-icons" data-stop={showStop || undefined} aria-hidden="true">
    <span className="pwa-composer-action-send"><ArrowUp size={20} /></span>
    <span className="pwa-composer-action-stop">{stopping ? <LoaderCircle className="pwa-spin" size={20} /> : <Square size={16} fill="currentColor" />}</span>
  </span>;
}

export function MessageComposer({ enterSends, topTray, ...props }: MessageComposerProps & { enterSends?: boolean }) {
  return <ComposerOverlayProvider scopeKey={props.menuScopeKey}><TopTrayContext.Provider value={topTray}>
    {enterSends === undefined ? <PersistedMessageComposer {...props} /> : <MessageComposerContent {...props} enterSends={enterSends} />}
  </TopTrayContext.Provider></ComposerOverlayProvider>;
}
const PersistedMessageComposer = memo(function PersistedMessageComposer(props: ComposerContentProps) {
  const [enterSends] = useEnterSends();
  return <MessageComposerContent {...props} enterSends={enterSends} />;
});

const MessageComposerContent = memo(function MessageComposerContent({
  attachments, canAttach, sendingAttachments, attachmentNotice, operationHint = null, connectionHint = null,
  isOnline: online, sendReady = true, isWorking, stopping, draft, onDraftChange, onSend, onStop, onAddFiles,
  onRemoveAttachment, onRetryAttachment, commandModels, commandModelsStatus, commandCurrentModel, commandCurrentModelFallback,
  commandThinking, commandAvailableThinkingLevels, commandPendingAction, commands, commandsTruncated, commandsStatus,
  onRetryCommands, onCommandMenuOpen, commandModelsHasMore, onMoreModels, onRetryModels, commandsEnabled = true,
  modelSettingsEnabled = true, newSession = false, hideBuiltins = newSession, launchPending = false, readOnly = false,
  menuScopeKey, onNewSession, onCompactSession, onSetModel, onSetThinking, onCommandsOpen, onInlinePanelActiveChange, enterSends,
}: ComposerContentProps & { enterSends: boolean }) {
  const { t } = useI18n();
  const desktop = useMediaQuery(DESKTOP_LAYOUT_QUERY, undefined, { getInitialValueInEffect: false });
  const { opened, openedRef, setOpened, providerId, commitPending: commitPendingRef } = useComposerOverlay();
  const panelId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<ComposerInlinePanelHandle>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const fileChooserRef = useRef<HTMLButtonElement>(null);
  const resetRef = useRef<(() => void) | null>(null);
  const imageTriggerRef = useRef<HTMLButtonElement>(null);
  const commandTriggerRef = useRef<HTMLButtonElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const focusFrameRef = useRef<number | null>(null);
  const originRef = useRef<HTMLElement | null>(null);
  const focusIntentRef = useRef<"first" | "last" | null>(null);
  const commandOriginRef = useRef<"trigger" | "textarea">("trigger");
  const insertedCommandRef = useRef<string | null>(null);
  const composingRef = useRef(false);
  const sendPendingRef = useRef<object | null>(null);
  const cancelKeyboardDismissRef = useRef<() => void>(() => {});
  const guardAction = useComposerActionGuard(menuScopeKey);
  const pendingActionRef = useRef<(() => void) | null>(null);
  const [closeState, setCloseState] = useState<{ scopeKey?: string; mode: "idle" | "dismiss" | "commit"; kind: "commands" | "model" | null }>({ scopeKey: menuScopeKey, mode: "idle", kind: null });
  if (closeState.scopeKey !== menuScopeKey) setCloseState({ scopeKey: menuScopeKey, mode: "idle", kind: null });
  const closingMode = closeState.scopeKey === menuScopeKey ? closeState.mode : "idle";
  const commitKind = closeState.scopeKey === menuScopeKey ? closeState.kind : null;
  const setClosingMode = (mode: "idle" | "dismiss" | "commit", kind: "commands" | "model" | null = null) => setCloseState({ scopeKey: menuScopeKey, mode, kind });
  const [modelView, setModelView] = useState<ComposerModelSettingsView>("settings");
  const [commandOrigin, setCommandOrigin] = useState<"trigger" | "textarea">("trigger");
  const [stateScope, setStateScope] = useState(menuScopeKey);
  if (stateScope !== menuScopeKey) {
    setStateScope(menuScopeKey);
    setModelView("settings");
    setCommandOrigin("trigger");
  }
  const isOnline = online && !readOnly;
  const active = inlineKind(opened);
  const newSessionPending = commandPendingAction === "session_new";
  const addDisabled = readOnly || !canAttach || sendingAttachments || newSessionPending || launchPending;
  const gateRef = useRef({ isOnline, isWorking, commandPendingAction, commandsEnabled, modelSettingsEnabled, launchPending });
  useLayoutEffect(() => { gateRef.current = { isOnline, isWorking, commandPendingAction, commandsEnabled, modelSettingsEnabled, launchPending }; });
  const cancelFocus = () => { if (focusFrameRef.current !== null) cancelAnimationFrame(focusFrameRef.current); focusFrameRef.current = null; };
  const finishExit = () => {
    const action = pendingActionRef.current;
    pendingActionRef.current = null;
    commitPendingRef.current = false;
    setClosingMode("idle");
    action?.();
    if (!hasValidPageFocus()) originRef.current?.focus({ preventScroll: true });
  };
  const forceClose = () => {
    if (inlineKind(openedRef.current)) setOpened(null);
    panelRef.current?.forceClose();
    finishExit();
  };
  const dismiss = (immediate = false) => {
    if (inlineKind(openedRef.current)) setOpened(null);
    if (closingMode !== "commit") setClosingMode("dismiss");
    scheduleFocusReturn(focusFrameRef, originRef, () => inlineKind(openedRef.current) === null);
    if (immediate) forceClose();
  };
  const openPanel = (kind: InlinePanelKind, keyboard = false, origin: "trigger" | "textarea" = "trigger", last = false) => {
    if (commitPendingRef.current || launchPending || newSessionPending) return;
    if (kind === "attachment" ? addDisabled : !isOnline || !(kind === "commands" ? commandsEnabled : modelSettingsEnabled)) return;
    if (openedRef.current === kind) { dismiss(); return; }
    if (!cardRef.current || !composerPanelAvailableHeight(cardRef.current)) return;
    cancelFocus();
    setClosingMode("idle");
    originRef.current = kind === "attachment" ? imageTriggerRef.current : kind === "model" ? modelTriggerRef.current : origin === "textarea" ? textareaRef.current : commandTriggerRef.current;
    focusIntentRef.current = keyboard ? last ? "last" : "first" : null;
    if (kind === "commands") { commandOriginRef.current = origin; setCommandOrigin(origin); onCommandMenuOpen?.(); }
    if (kind === "model") { setModelView("settings"); onCommandsOpen(); }
    setOpened(kind);
  };
  const commit = (kind: "commands" | "model", run: () => void) => {
    if (commitPendingRef.current || openedRef.current !== kind) return;
    commitPendingRef.current = true;
    pendingActionRef.current = guardAction(() => {
      const gate = gateRef.current;
      if (!gate.isOnline || gate.launchPending || gate.commandPendingAction !== null) return;
      if (kind === "commands" ? !gate.commandsEnabled || gate.isWorking : !gate.modelSettingsEnabled) return;
      run();
    });
    setClosingMode("commit", kind);
    originRef.current?.focus({ preventScroll: true });
    setOpened(null);
  };
  useLayoutEffect(() => {
    pendingActionRef.current = null;
    commitPendingRef.current = false;
    commandOriginRef.current = "trigger";
    focusIntentRef.current = null;
    originRef.current = null;
    insertedCommandRef.current = null;
    composingRef.current = false;
    sendPendingRef.current = null;
    cancelFocus();
    cancelKeyboardDismissRef.current();
    return () => { pendingActionRef.current = null; commitPendingRef.current = false; cancelFocus(); cancelKeyboardDismissRef.current(); };
    // 代次改变只作废，不消费旧目标动作。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menuScopeKey]);
  useLayoutEffect(() => {
    const footer = cardRef.current?.closest(".pwa-chat-footer");
    const close = () => forceClose();
    footer?.addEventListener(OWN_SEND_START_EVENT, close);
    return () => footer?.removeEventListener(OWN_SEND_START_EVENT, close);
  });
  useLayoutEffect(() => {
    if (!active && closingMode !== "commit") return;
    if (!isOnline || launchPending || newSessionPending || (active === "commands" && !commandsEnabled) || (active === "model" && !modelSettingsEnabled) || (active === "attachment" && (addDisabled || desktop))) {
      pendingActionRef.current = null;
      // 门禁失效须在绘制前清空 DOM 和同步锁，不能延后到下一帧。
      // eslint-disable-next-line react-hooks/set-state-in-effect
      forceClose();
    }
    // 门禁失效时跳过退场，不保留离线副本。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOnline, launchPending, newSessionPending, commandsEnabled, modelSettingsEnabled, active, addDisabled, desktop]);
  useLayoutEffect(() => {
    if (!active || !focusIntentRef.current) return;
    if (panelRef.current?.focusItem(focusIntentRef.current === "last")) focusIntentRef.current = null;
  });
  useComposerAutosize(textareaRef, draft);
  useLayoutEffect(() => {
    if (insertedCommandRef.current === null) return;
    const inserted = insertedCommandRef.current;
    insertedCommandRef.current = null;
    if (draft === inserted) textareaRef.current?.setSelectionRange(draft.length, draft.length);
  }, [draft]);

  const hasMessage = Boolean(draft.trim() || attachments.length);
  const modelExitPending = closingMode === "commit" && commitKind === "model";
  const modelPending = modelExitPending || commandPendingAction === "model_set" || commandPendingAction === "thinking_set";
  const showStop = isOnline && isWorking && !hasMessage;
  const sendDisabled = launchPending || (newSession && modelExitPending) || !sendReady || !isOnline
    || sendingAttachments || newSessionPending || !hasMessage || (attachments.length > 0 && !canAttach);
  const canSubmit = () => !sendDisabled && !sendPendingRef.current && !(newSession && commitPendingRef.current);
  const hint = operationHint ?? (attachmentNotice ? { text: attachmentNotice, tone: "neutral" as const, busy: false } : connectionHint);
  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit()) return;
    const submission = {};
    sendPendingRef.current = submission;
    const accepted = guardAction(() => {
      forceClose();
      cancelKeyboardDismissRef.current();
      cancelKeyboardDismissRef.current = dismissKeyboardAfterSend(textareaRef.current);
    });
    try {
      // void 保留旧消费者的行为；应用入口返回显式 false 拒绝，不能拿表单门禁冒充接管。
      if (await onSend() !== false) accepted();
    } finally { if (sendPendingRef.current === submission) sendPendingRef.current = null; }
  };
  const keepComposerFocus = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (document.activeElement === textareaRef.current) event.preventDefault();
  };
  const fileDrop = useFileDropTarget({ disabled: addDisabled, onFiles: onAddFiles });
  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files);
    if (!files.length || addDisabled) return;
    event.preventDefault(); onAddFiles(files);
  };
  const chooseFiles = (camera = false) => {
    if (addDisabled) return;
    // 隐藏 input 常驻工具栏，先在当前手势栈同步调用原生 chooser，再退场。
    if (camera) cameraInputRef.current?.click(); else fileChooserRef.current?.click();
    dismiss();
  };
  const typedMenuOpen = () => openedRef.current === "commands" && commandOriginRef.current === "textarea";
  const isEditingPrefix = (textarea: HTMLTextAreaElement) => slashCommandPrefix(textarea.value) !== null
    && textarea.selectionStart === textarea.value.length && textarea.selectionEnd === textarea.value.length;
  const prefix = active === "commands" && commandOrigin === "textarea" ? slashCommandPrefix(draft) : "";
  const canInsertCommand = commandsEnabled && !launchPending && !attachments.length && !sendingAttachments && !newSessionPending
    && (commandOrigin === "textarea" ? prefix !== null : draft === "");
  const handleDraftChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    if (readOnly || sendingAttachments || launchPending || newSessionPending) return;
    const textarea = event.currentTarget;
    onDraftChange(textarea.value);
    if (typedMenuOpen() && !isEditingPrefix(textarea)) dismiss();
    const input = event.nativeEvent;
    if (openedRef.current === "commands" || !commandsEnabled || !isOnline || draft !== "" || textarea.value !== "/" || !isEditingPrefix(textarea)
      || !(input instanceof InputEvent) || composingRef.current || input.isComposing || input.inputType !== "insertText" || input.data !== "/") return;
    openPanel("commands", false, "textarea");
  };
  const handleTextareaBlur = (event: FocusEvent<HTMLTextAreaElement>) => {
    const next = event.relatedTarget;
    if (typedMenuOpen() && next && next !== commandTriggerRef.current && !panelRef.current?.element()?.contains(next)) dismiss();
  };
  const insertCommand = (name: string) => {
    const textarea = textareaRef.current;
    if (!textarea || openedRef.current !== "commands" || !canInsertCommand || (typedMenuOpen() ? !isEditingPrefix(textarea) : textarea.value !== "")) return;
    const next = `/${name} `;
    insertedCommandRef.current = next; onDraftChange(next); textarea.focus({ preventScroll: true }); dismiss();
  };
  const handleTextareaKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const native = event.nativeEvent;
    if (ignoreShortcutEvent(native) || composingRef.current) return;
    if (openedRef.current === "commands" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      if (panelRef.current?.focusItem(event.key === "ArrowUp")) event.preventDefault();
      return;
    }
    if (event.key !== "Enter" || !window.matchMedia(DESKTOP_LAYOUT_QUERY).matches || event.altKey || event.shiftKey
      || openedRef.current === "attachment" || openedRef.current === "model"
      || hasKeyboardOverlay(document, openedRef.current === "commands" ? panelRef.current?.element() : null)) return;
    const plainEnter = !event.metaKey && !event.ctrlKey;
    if (!(plainEnter ? enterSends : isPrimaryModifier(native)) || !canSubmit()) return;
    event.preventDefault(); event.currentTarget.form?.requestSubmit();
  };
  const triggerKey = (kind: InlinePanelKind, event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (kind === "attachment" && window.matchMedia(DESKTOP_LAYOUT_QUERY).matches) return;
    if (ignoreShortcutEvent(event.nativeEvent) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
    event.preventDefault();
    if (openedRef.current === kind) panelRef.current?.focusItem(event.key === "ArrowUp");
    else openPanel(kind, true, "trigger", event.key === "ArrowUp");
  };
  const commitCommand = (run: () => void) => {
    if (typedMenuOpen() && textareaRef.current && isEditingPrefix(textareaRef.current)) onDraftChange("");
    commit("commands", run);
  };
  const modelName = commandCurrentModel?.name ?? commandCurrentModelFallback;
  const shownThinking = !newSession || (modelSettingsEnabled && commandCurrentModel !== null && commandAvailableThinkingLevels !== null) ? commandThinking : null;
  const modelChipLabel = shownThinking !== null ? t.commands.modelChipLabel(modelName ?? t.commands.currentModelUnavailable, shownThinking)
    : `${t.commands.modelSettings}, ${modelName ?? t.commands.currentModelUnavailable}`;
  const label = active === "attachment" ? t.attachments.add : active === "commands" ? t.commands.piCommands : t.commands.modelSettings;
  const controls = active || closingMode !== "idle" ? panelId : undefined;

  return <form className="pwa-composer" onSubmit={handleSubmit} data-file-drag={fileDrop.active || undefined} {...fileDrop.handlers}>
    <ComposerTopTray />
    <div ref={cardRef} className="pwa-composer-card">
      <ComposerInlinePanel key={menuScopeKey} ref={panelRef} opened={active} providerId={providerId} id={panelId} label={label} scopeKey={menuScopeKey}
        slashTyped={commandOrigin === "textarea"} viewKey={active === "model" ? modelView : active ?? undefined} skipExit={opened === "computer" || opened === "project"} onDismiss={dismiss} onExited={finishExit} onActiveChange={onInlinePanelActiveChange}>
        {active === "attachment" && !desktop ? <ComposerAttachmentPanel disabled={addDisabled} onChooseFiles={() => chooseFiles()} onUseCamera={() => chooseFiles(true)} />
          : active === "commands" ? <ComposerCommandMenu isOnline={isOnline && !launchPending && commandsEnabled} isWorking={isWorking} pendingAction={commandPendingAction}
            commands={commands} truncated={commandsTruncated} hideBuiltins={hideBuiltins} commandsStatus={commandsStatus} onRetryCommands={onRetryCommands}
            prefix={prefix ?? undefined} canInsert={canInsertCommand} onSelect={insertCommand} onNewSession={() => commitCommand(onNewSession)} onCompactSession={() => commitCommand(onCompactSession)} />
          : <ComposerModelSettingsMenuPanel view={modelView} onBack={() => setModelView("settings")} onOpenModels={() => setModelView("models")} onOpenThinking={() => setModelView("thinking")}
            isOnline={isOnline && !launchPending && modelSettingsEnabled} pendingAction={commandPendingAction} models={commandModels} modelsStatus={commandModelsStatus}
            modelsHasMore={commandModelsHasMore} onMoreModels={onMoreModels ?? onCommandsOpen} onRetryModels={onRetryModels ?? onCommandsOpen}
            currentModel={commandCurrentModel} currentModelFallback={commandCurrentModelFallback} thinking={commandThinking} availableThinkingLevels={commandAvailableThinkingLevels}
            onSetModel={model => commit("model", () => onSetModel(model))} onSetThinking={level => commit("model", () => onSetThinking(level))} />}
      </ComposerInlinePanel>
      <ComposerHint hint={hint} />
      <ComposerAttachmentTiles items={attachments} disabled={launchPending} onRemove={id => { if (!launchPending) onRemoveAttachment(id); }} onRetry={id => { if (!launchPending) onRetryAttachment(id); }} />
      <Textarea ref={textareaRef} className="pwa-textarea" classNames={{ root: "pwa-composer-textarea", input: "pwa-composer-input" }} data-composer-overlay-scope={providerId}
        resize="none" value={draft} onChange={handleDraftChange} onKeyDown={handleTextareaKeyDown} onBlur={handleTextareaBlur}
        onSelect={event => { if (typedMenuOpen() && !isEditingPrefix(event.currentTarget)) dismiss(); }}
        onCompositionStart={() => { composingRef.current = true; if (typedMenuOpen()) dismiss(); }} onCompositionEnd={() => { composingRef.current = false; }}
        onPaste={handlePaste} data-testid={newSession ? "chat-first-input" : undefined} placeholder={newSession ? t.chat.firstMessage : t.composer.placeholder}
        readOnly={readOnly || sendingAttachments || newSessionPending || launchPending} rows={1} />
      <div className="pwa-composer-footer">
        <input ref={cameraInputRef} className="pwa-image-input" type="file" accept="image/*" capture="environment" disabled={addDisabled} onChange={event => {
          const file = event.currentTarget.files?.[0]; if (file && !addDisabled) onAddFiles([file]); event.currentTarget.value = "";
        }} />
        <FileButton multiple disabled={addDisabled} inputProps={{ className: "pwa-image-input" }} resetRef={resetRef} onChange={files => {
          if (files.length && !addDisabled) onAddFiles(files); resetRef.current?.();
        }}>{({ onClick }) => <button ref={fileChooserRef} type="button" hidden onClick={onClick} />}</FileButton>
        <div className="pwa-composer-tools">
          <ActionIcon ref={imageTriggerRef} className="pwa-composer-icon" type="button" disabled={addDisabled} data-composer-overlay-trigger={providerId}
            aria-expanded={desktop ? undefined : active === "attachment"} aria-controls={desktop ? undefined : controls} aria-label={t.attachments.add} title={t.attachments.add}
            onClick={event => {
              if (!window.matchMedia(DESKTOP_LAYOUT_QUERY).matches) { openPanel("attachment", event.detail === 0); return; }
              if (addDisabled || commitPendingRef.current) return;
              setOpened(null);
              forceClose();
              fileChooserRef.current?.click();
            }} onKeyDown={event => triggerKey("attachment", event)}><Plus size={20} /></ActionIcon>
          <ActionIcon ref={commandTriggerRef} className="pwa-composer-icon" type="button" disabled={!isOnline || newSessionPending || launchPending || !commandsEnabled} data-composer-overlay-trigger={providerId}
            aria-expanded={active === "commands"} aria-controls={controls} aria-label={t.commands.piCommands} title={t.commands.piCommands}
            onClick={event => openPanel("commands", event.detail === 0)} onKeyDown={event => triggerKey("commands", event)}><Slash size={20} /></ActionIcon>
        </div>
        <div className="pwa-composer-actions">
          <UnstyledButton ref={modelTriggerRef} className="pwa-composer-model" type="button" disabled={!isOnline || newSessionPending || launchPending || !modelSettingsEnabled}
            data-composer-overlay-trigger={providerId} aria-expanded={active === "model"} aria-controls={controls} aria-busy={modelPending || undefined} aria-label={modelChipLabel} title={modelChipLabel}
            onClick={event => openPanel("model", event.detail === 0)} onKeyDown={event => triggerKey("model", event)}>
            <span className="pwa-composer-model-name">{modelName ?? t.commands.modelSettings}</span>
            {shownThinking !== null ? <span className="pwa-composer-model-thinking" aria-hidden="true"> · {shownThinking}</span> : null}
            {modelPending ? <LoaderCircle className="pwa-spin pwa-operation-model-pending" size={16} aria-label={t.operationFeedback.modelPending} /> : <ChevronDown size={16} aria-hidden="true" />}
          </UnstyledButton>
          {showStop ? <ActionIcon className="pwa-composer-stop" variant="filled" type="button" onClick={onStop} disabled={stopping || newSessionPending || launchPending} aria-label={stopping ? t.composer.stoppingTask : t.composer.stopTask} title={stopping ? t.composer.stoppingTask : t.composer.stopTask}><SendStopIcons showStop stopping={stopping} /></ActionIcon>
            : <ActionIcon className="pwa-composer-send" variant="filled" type="submit" data-testid={newSession ? "chat-first-send" : undefined} onMouseDown={keepComposerFocus} disabled={sendDisabled} aria-label={t.composer.send} title={t.composer.send}><SendStopIcons showStop={false} stopping={false} /></ActionIcon>}
        </div>
      </div>
    </div>
  </form>;
});
