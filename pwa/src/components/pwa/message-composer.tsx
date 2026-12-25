import { createContext, Fragment, memo, useContext, useEffectEvent, useId, useLayoutEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type FocusEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import type { WireCommand } from "@pi-deck/protocol/session";
import { ActionIcon, Textarea, UnstyledButton } from "@mantine/core";
import { ArrowUp, CircleAlert, LoaderCircle, Plus, Slash, Square } from "lucide-react";
import type { ComposerAttachmentItem } from "./attachment-cards";
import { ComposerAttachmentTiles } from "./composer-attachment-tiles";
import { ComposerHint } from "./composer-hint";
import { commandMatches, ComposerCommandMenu, type ComposerCommandAction, type ModelListStatus } from "./composer-command-menu";
import { ComposerModelSettingsMenuPanel, type ComposerModelSettingsView } from "./composer-model-settings";
import { ComposerInlinePanel, composerPanelAvailableHeight, type ComposerInlinePanelHandle, type InlinePanelKind } from "./composer-inline-panel";
import { ComposerOverlayProvider, useComposerActionGuard, useComposerOverlay, type ComposerOverlay } from "./composer-overlay";
import { ComposerQueueLayerContext } from "./composer-queue-layer";
import { useComposerAutosize } from "./use-composer-autosize";
import { DraftCommandButton, editInvocation, positionReference, useDraftReference, useReferenceDeletion } from './composer-reference';
import type { ThinkingLevel, WireModel } from "@/lib/pi-deck/types";
import type { OperationHint } from "@/lib/pwa/operation-feedback";
import { useI18n } from "@/lib/i18n";
import { hasValidPageFocus, scheduleFocusReturn } from "./composer-menu-state";
export { ReadOnlyComposer } from "./composer-read-only-state";
import { hasKeyboardOverlay, ignoreShortcutEvent, isPrimaryModifier, useEnterSends } from "@/lib/pwa/keyboard-shortcuts";
import { DESKTOP_LAYOUT_QUERY, FINE_POINTER_QUERY } from "@/lib/ui/viewport-queries";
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
  canStop?: boolean;
  stopping: boolean;
  draft: string;
  onDraftChange: (value: string) => void;
  withdrawnSkill?: string | null;
  providerContext?: import('./composer-provider-groups').ProviderContext;
  onProvider?:(page:import("@/provider-manager").Page)=>void;
  onSend: (command?: Pick<WireCommand, 'source' | 'name'>) => boolean | void | Promise<boolean | void>;
  onStop: () => void;
  onAddFiles: (files: File[]) => void;
  onRemoveAttachment: (id: string) => void;
  onRetryAttachment: (id: string) => void;
  commandModels: WireModel[];
  commandModelsStatus?: ModelListStatus;
  commandCurrentModel: WireModel | null;
  commandCurrentModelFallback: string | null;
  commandButtonPresentation?: { modelName: string; thinking: ThinkingLevel | null };
  /** 已本地化的渠道，仅用于展示，不参与模型设置或发送。 */
  displayChannel?: string;
  commandThinking: ThinkingLevel | null;
  commandAvailableThinkingLevels?: readonly ThinkingLevel[] | null;
  commandPendingAction: ComposerCommandAction | null;
  configuration?: import('@/lib/pwa/online-configuration').OnlineView;
  configurationHeld?: boolean;
  commands?: readonly WireCommand[];
  showSessionNameCommand?: boolean;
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
  onCompactSession: (prefix?: string) => boolean | void;
  onReloadSession?: (prefix?: string) => boolean | void;
  onSetModel: (model: WireModel) => void;
  onSetThinking: (level: ThinkingLevel) => void;
  onCommandsOpen: () => void;
  onInlinePanelActiveChange?: (active: boolean) => void;
  topTray?: ReactNode;
  queuedDrawer?: ReactNode;
};

type ComposerContentProps = Omit<MessageComposerProps, "topTray" | "queuedDrawer">;
const TopTrayContext = createContext<ReactNode>(null);
const QueuedDrawerContext = createContext<ReactNode>(null);
function ComposerTopTray() { return useContext(TopTrayContext); }
function ComposerQueuedDrawer({ scopeKey }: { scopeKey?: string }) {
  return <Fragment key={scopeKey}>{useContext(QueuedDrawerContext)}</Fragment>;
}
function ComposerCardStack({ children }: { children: ReactNode }) {
  const [layer, setLayer] = useState<HTMLDivElement | null>(null);
  return <ComposerQueueLayerContext.Provider value={layer}>
    <div className="pwa-composer-card-stack" ref={setLayer}>{children}</div>
  </ComposerQueueLayerContext.Provider>;
}
function inlineKind(value: ComposerOverlay): InlinePanelKind | null {
  return value === "commands" || value === "model" ? value : null;
}

function SendStopIcons({ showStop = false }: { showStop?: boolean }) {
  return <span className="pwa-composer-action-icons" data-stop={showStop || undefined} aria-hidden="true">
    <span className="pwa-composer-action-send"><ArrowUp size={20} /></span>
    <span className="pwa-composer-action-stop"><Square size={16} fill="currentColor" /></span>
  </span>;
}

export function MessageComposer({ enterSends, topTray, queuedDrawer, ...props }: MessageComposerProps & { enterSends?: boolean }) {
  return <ComposerOverlayProvider scopeKey={props.menuScopeKey}><TopTrayContext.Provider value={topTray}><QueuedDrawerContext.Provider value={queuedDrawer}>
    {enterSends === undefined ? <PersistedMessageComposer {...props} /> : <MessageComposerContent {...props} enterSends={enterSends} />}
  </QueuedDrawerContext.Provider></TopTrayContext.Provider></ComposerOverlayProvider>;
}
const PersistedMessageComposer = memo(function PersistedMessageComposer(props: ComposerContentProps) {
  const [enterSends] = useEnterSends();
  return <MessageComposerContent {...props} enterSends={enterSends} />;
});

const MessageComposerContent = memo(function MessageComposerContent({
  attachments, canAttach, sendingAttachments, attachmentNotice, operationHint = null, connectionHint = null,
  isOnline: online, sendReady = true, isWorking, canStop = isWorking, stopping, draft, withdrawnSkill, onDraftChange, onProvider, providerContext, onSend, onStop, onAddFiles,
  onRemoveAttachment, onRetryAttachment, commandModels, commandModelsStatus, commandCurrentModel, commandCurrentModelFallback,
  commandButtonPresentation, displayChannel, commandThinking, commandAvailableThinkingLevels, commandPendingAction, configuration, configurationHeld, commands, commandsTruncated, commandsStatus,
  onRetryCommands, onCommandMenuOpen, showSessionNameCommand, commandModelsHasMore, onMoreModels, onRetryModels, commandsEnabled = true,
  modelSettingsEnabled = true, newSession = false, hideBuiltins = newSession, launchPending = false, readOnly = false,
  menuScopeKey, onCompactSession, onReloadSession, onSetModel, onSetThinking, onCommandsOpen, onInlinePanelActiveChange, enterSends,
}: ComposerContentProps & { enterSends: boolean }) {
  const { locale, t } = useI18n();
  const { opened, openedRef, setOpened, providerId, commitPending: commitPendingRef } = useComposerOverlay();
  const panelId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<ComposerInlinePanelHandle>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileChooserRef = useRef<HTMLInputElement>(null);
  const commandTriggerRef = useRef<HTMLButtonElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const focusFrameRef = useRef<number | null>(null);
  const originRef = useRef<HTMLElement | null>(null);
  const focusIntentRef = useRef<"first" | "last" | null>(null);
  const commandOriginRef = useRef<"trigger" | "textarea">("trigger");
  const insertedCommandRef = useRef<string | null>(null);
  const composingRef = useRef(false);
  const [composing, setComposing] = useState(false);
  const sendPendingRef = useRef<object | null>(null);
  const cancelKeyboardDismissRef = useRef<() => void>(() => {});
  const guardAction = useComposerActionGuard(menuScopeKey);
  const pendingActionRef = useRef<(() => void) | null>(null);
  const [closeState, setCloseState] = useState<{ scopeKey?: string; mode: "idle" | "dismiss" | "commit" }>({ scopeKey: menuScopeKey, mode: "idle" });
  if (closeState.scopeKey !== menuScopeKey) setCloseState({ scopeKey: menuScopeKey, mode: "idle" });
  const closingMode = closeState.scopeKey === menuScopeKey ? closeState.mode : "idle";
  const setClosingMode = (mode: "idle" | "dismiss" | "commit") => setCloseState({ scopeKey: menuScopeKey, mode });
  const [modelView, setModelView] = useState<ComposerModelSettingsView>("settings");
  const [commandOrigin, setCommandOrigin] = useState<"trigger" | "textarea">("trigger");
  const [stateScope, setStateScope] = useState(menuScopeKey);
  if (stateScope !== menuScopeKey) {
    setStateScope(menuScopeKey);
    setComposing(false);
    setModelView("settings");
    setCommandOrigin("trigger");
  }
  const isOnline = online && !readOnly;
  const active = inlineKind(opened);
  const invalidDefault = providerContext?.invalidDefault;
  const invalidMessage = locale === "en" ? "Default model unavailable. Choose another model." : "默认模型不可用，请切换模型";
  const visibleDraft = invalidDefault ? "" : draft;
  const canOpenCommands = commandsEnabled && !invalidDefault;
  const actionsLocked = launchPending || sendingAttachments;
  // 粘贴和恢复只预取目录，不打开面板、移动光标或改写草稿。
  const needsCatalog = commandsStatus === "idle" && isOnline && canOpenCommands && visibleDraft.startsWith("/");
  useLayoutEffect(() => {
    if (needsCatalog) onCommandMenuOpen?.();
  }, [needsCatalog, onCommandMenuOpen, menuScopeKey]);
  const draftReadOnly = readOnly || !!invalidDefault || (launchPending && !sendingAttachments);
  const findCommand = (name: string) => {
    if (!canOpenCommands || name === 'reload' || name === 'new') return;
    if (name === 'name') return showSessionNameCommand ? { name, source: 'builtin' as const, description: t.chat.renameSession } as const : undefined;
    if (name === 'compact') return !hideBuiltins ? { name, source: 'builtin' as const, description: t.commands.compactContext } as const : undefined;
    return commands?.find(item => item.name === name);
  };
  const reference = useDraftReference(menuScopeKey, visibleDraft, composing, name => {
    const command = findCommand(name);
    if (withdrawnSkill === undefined) return command;
    if (withdrawnSkill !== name) return;
    return command?.source === 'skill' ? command : { name, source: 'skill' };
  });
  const fileConflict = reference?.command.source === 'prompt' || reference?.command.source === 'extension';
  const addDisabled = readOnly || !!invalidDefault || !canAttach || actionsLocked || fileConflict || reference?.command.source === 'builtin';
  const gateRef = useRef({ isOnline, commandPendingAction, modelSettingsEnabled, actionsLocked });
  useLayoutEffect(() => { gateRef.current = { isOnline, commandPendingAction, modelSettingsEnabled, actionsLocked }; });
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
  const openPanel = (kind: InlinePanelKind, keyboard = false, origin: "trigger" | "textarea" = "trigger", last = false, requestedModels = false) => {
    if (commitPendingRef.current || actionsLocked) return;
    if (!isOnline || !(kind === "commands" ? canOpenCommands : modelSettingsEnabled)) return;
    if (openedRef.current === kind) { dismiss(); return; }
    const openList = kind === "model" && (requestedModels || !!invalidDefault);
    if (!cardRef.current || !composerPanelAvailableHeight(cardRef.current, openList)) return;
    cancelFocus();
    setClosingMode("idle");
    originRef.current = kind === "model" ? modelTriggerRef.current : origin === "textarea" ? textareaRef.current : commandTriggerRef.current;
    focusIntentRef.current = keyboard ? last ? "last" : "first" : null;
    if (kind === "commands") { commandOriginRef.current = origin; setCommandOrigin(origin); onCommandMenuOpen?.(); }
    if (kind === "model") { setModelView(openList ? "models" : "settings"); onCommandsOpen(); }
    setOpened(kind);
  };
  const openRequestedModels = useEffectEvent(() => {
    if (openedRef.current === "model") setModelView("models");
    else openPanel("model", true, "trigger", false, true);
  });
  const lastModelRequest = useRef(providerContext?.chooseModelRequest);
  useLayoutEffect(() => {
    if (lastModelRequest.current === providerContext?.chooseModelRequest) return;
    lastModelRequest.current = providerContext?.chooseModelRequest;
    openRequestedModels();
  }, [providerContext?.chooseModelRequest]);
  const openManagerAfterExit = (run: () => void) => {
    if (commitPendingRef.current || openedRef.current !== "model") return;
    commitPendingRef.current = true;
    pendingActionRef.current = guardAction(() => {
      const gate = gateRef.current;
      if (!gate.isOnline || gate.actionsLocked || gate.commandPendingAction !== null) return;
      if (!gate.modelSettingsEnabled) return;
      run();
    });
    setClosingMode("commit");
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
    if (!isOnline || actionsLocked || (active === "commands" && !canOpenCommands) || (active === "model" && !modelSettingsEnabled)) {
      pendingActionRef.current = null;
      // 门禁失效须在绘制前清空 DOM 和同步锁，不能延后到下一帧。
      // eslint-disable-next-line react-hooks/set-state-in-effect
      forceClose();
    }
    // 门禁失效时跳过退场，不保留离线副本。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOnline, actionsLocked, canOpenCommands, modelSettingsEnabled, active]);
  useLayoutEffect(() => {
    if (!active || !focusIntentRef.current) return;
    if (panelRef.current?.focusItem(focusIntentRef.current === "last")) focusIntentRef.current = null;
  });
  useComposerAutosize(textareaRef, visibleDraft, reference?.prefix);
  useLayoutEffect(() => {
    if (insertedCommandRef.current === null) return;
    const inserted = insertedCommandRef.current;
    insertedCommandRef.current = null;
    if (draft === inserted) textareaRef.current?.setSelectionRange(draft.length, draft.length);
  }, [draft]);

  const hasMessage = Boolean(draft.trim() || attachments.length);
  const modelExitPending = closingMode === "commit";
  const modelPending = configuration?.changing || modelExitPending || commandPendingAction === "model_set" || commandPendingAction === "thinking_set";
  const reloadPending = commandPendingAction === "session_reload";
  const showStop = !invalidDefault && !actionsLocked && !reloadPending && isOnline && canStop && !hasMessage;
  const sendLabel = launchPending ? t.composer.launchingMessage : t.composer.send;
  const stopLabel = stopping ? t.composer.stoppingTask : t.composer.stopTask;
  const sendDisabled = !!invalidDefault || actionsLocked || (newSession && modelExitPending) || !sendReady || !isOnline
    || reloadPending || !hasMessage || (attachments.length > 0 && (!canAttach || fileConflict));
  const canSubmit = () => !sendDisabled && !sendPendingRef.current && !(newSession && commitPendingRef.current);
  const hint = fileConflict && attachments.length ? { text: t.commands.incompatibleFiles, tone: 'neutral' as const, busy: false, transitionKey: 'command-files' }
    : operationHint ?? (attachmentNotice ? { text: attachmentNotice, tone: "neutral" as const, busy: false, transitionKey: "attachment-notice" } : connectionHint);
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
      const command = reference?.command;
      const result = command && command.source !== 'builtin' ? onSend({ name: command.name, source: command.source }) : onSend();
      if (await result !== false) accepted();
    } finally { if (sendPendingRef.current === submission) sendPendingRef.current = null; }
  };
  const keepComposerFocus = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (document.activeElement === textareaRef.current) event.preventDefault();
  };
  const fileDrop = useFileDropTarget({ disabled: addDisabled, onFiles: onAddFiles });
  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files);
    if (!files.length) return;
    if (fileConflict) { event.preventDefault(); return; }
    if (!addDisabled) { event.preventDefault(); onAddFiles(files); }
  };
  const chooseFiles = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (addDisabled || commitPendingRef.current) return;
    cancelFocus();
    originRef.current = event.currentTarget;
    setOpened(null);
    forceClose();
    // iOS 原生菜单需要当前用户手势；先关掉内嵌面板，再在同一调用栈打开。
    fileChooserRef.current?.click();
  };
  const typedMenuOpen = () => openedRef.current === "commands" && commandOriginRef.current === "textarea";
  const isEditingPrefix = (textarea: HTMLTextAreaElement) => slashCommandPrefix(textarea.value) !== null
    && textarea.selectionStart === textarea.value.length && textarea.selectionEnd === textarea.value.length;
  const query = canOpenCommands ? slashCommandPrefix(visibleDraft) : null;
  const matches = query === null ? undefined : commandMatches(t, query, { commands, isOnline, hideBuiltins, showSessionNameCommand, onReloadSession });
  const prefix = active === "commands" && commandOrigin === "textarea" ? query : "";
  const canInsertSkill = canOpenCommands && !actionsLocked && !draftReadOnly && !composing
    && (commandOrigin !== 'textarea' || prefix !== null);
  const canInsertCommand = canInsertSkill && !attachments.length && (!!reference || commandOrigin === 'textarea' || draft === '');
  const handleDraftChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    if (draftReadOnly) return;
    const textarea = event.currentTarget;
    onDraftChange(textarea.value);
    if (actionsLocked) return;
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
  const keepEditingAfterChoice = () => document.activeElement === textareaRef.current
    || (window.matchMedia(DESKTOP_LAYOUT_QUERY).matches && window.matchMedia(FINE_POINTER_QUERY).matches);
  const insertCommand = (name: string) => {
    const textarea = textareaRef.current;
    const typed = typedMenuOpen();
    const command = findCommand(name);
    if (!textarea || !command || openedRef.current !== 'commands' || textarea.value !== draft || composingRef.current
      || !(command.source === 'skill' ? canInsertSkill : canInsertCommand) || (typed && !isEditingPrefix(textarea))) return;
    const keepEditing = typed || keepEditingAfterChoice();
    const end = typed ? draft.length : reference?.prefix.length ?? 0;
    const invocation = `/${name} `;
    const next = invocation + draft.slice(end);
    if (keepEditing && draft !== next) insertedCommandRef.current = next;
    editInvocation(textarea, end, invocation, keepEditing, onDraftChange);
    dismiss();
  };
  const removeReference = (field: HTMLTextAreaElement, fromButton = false) => {
    if (!reference || draftReadOnly || composingRef.current || field.value !== draft
      || (!fromButton && (field.selectionStart !== field.selectionEnd || field.selectionStart !== reference.prefix.length))) return false;
    const caret = Math.max(0, field.selectionStart - reference.prefix.length);
    const keepEditing = !fromButton || keepEditingAfterChoice();
    editInvocation(field, reference.prefix.length, '', keepEditing, onDraftChange);
    field.setSelectionRange(caret, caret);
    if (!keepEditing) commandTriggerRef.current?.focus({ preventScroll: true });
    return true;
  };
  useReferenceDeletion(textareaRef, removeReference);
  const handleTextareaKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const native = event.nativeEvent;
    if (invalidDefault || ignoreShortcutEvent(native) || composingRef.current) return;
    if (event.key === 'Backspace' && removeReference(event.currentTarget)) { event.preventDefault(); return; }
    if (openedRef.current === "commands" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      if (panelRef.current?.focusItem(event.key === "ArrowUp")) event.preventDefault();
      return;
    }
    if (event.key !== "Enter" || !window.matchMedia(DESKTOP_LAYOUT_QUERY).matches || event.altKey || event.shiftKey
      || openedRef.current === "model"
      || hasKeyboardOverlay(document, openedRef.current === "commands" ? panelRef.current?.element() : null)) return;
    const plainEnter = !event.metaKey && !event.ctrlKey;
    if (!(plainEnter ? enterSends : isPrimaryModifier(native)) || !canSubmit()) return;
    event.preventDefault(); event.currentTarget.form?.requestSubmit();
  };
  const triggerKey = (kind: InlinePanelKind, event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (ignoreShortcutEvent(event.nativeEvent) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
    event.preventDefault();
    if (openedRef.current === kind) panelRef.current?.focusItem(event.key === "ArrowUp");
    else openPanel(kind, true, "trigger", event.key === "ArrowUp");
  };
  const commitCommand = (run: MessageComposerProps["onCompactSession"]) => {
    if (openedRef.current !== "commands" || commitPendingRef.current || actionsLocked || !isOnline || !canOpenCommands || isWorking || commandPendingAction) return;
    const typed = typedMenuOpen();
    if (typed && (!textareaRef.current || !isEditingPrefix(textareaRef.current) || textareaRef.current.value !== draft)) return;
    // dismiss 同步清除 openedRef，挡住重复点击；退场中仍能开始下一次输入。
    dismiss();
    originRef.current?.focus({ preventScroll: true });
    run(typed ? draft : undefined);
  };
  const modelName = invalidDefault ? commandCurrentModelFallback || invalidDefault.modelId
    : commandButtonPresentation?.modelName ?? commandCurrentModel?.name ?? commandCurrentModelFallback;
  const buttonThinking = commandButtonPresentation ? commandButtonPresentation.thinking : commandThinking;
  const shownThinking = !invalidDefault && (!newSession || (modelSettingsEnabled && commandCurrentModel !== null && commandAvailableThinkingLevels != null)) ? buttonThinking : null;
  const applyModelSetting = (run: () => void) => {
    if (openedRef.current !== "model" || commitPendingRef.current || !isOnline || actionsLocked || !modelSettingsEnabled || commandPendingAction !== null) return;
    run();
  };
  const modelChipLabel = t.commands.modelChipLabel(modelName ?? t.commands.currentModelUnavailable, shownThinking, displayChannel);
  const label = active === "commands" ? t.commands.piCommands : t.commands.modelSettings;
  const controls = active || closingMode !== "idle" ? panelId : undefined;

  return <form className="pwa-composer" onSubmit={handleSubmit} data-file-drag={fileDrop.active || undefined} {...fileDrop.handlers}>
    <ComposerTopTray />
    <ComposerCardStack><div ref={cardRef} className="pwa-composer-card">
      <ComposerInlinePanel key={menuScopeKey} ref={panelRef} opened={active} providerId={providerId} id={panelId} label={label} scopeKey={menuScopeKey}
        slashTyped={commandOrigin === "textarea"} viewKey={active === "model" ? modelView : active ?? undefined} skipExit={opened === "computer" || opened === "project"} onDismiss={dismiss} onExited={finishExit} onActiveChange={onInlinePanelActiveChange}>
        {active === "commands" ? <ComposerCommandMenu isOnline={isOnline && !actionsLocked && canOpenCommands} isWorking={isWorking || !!configuration?.changing || !!configurationHeld} pendingAction={commandPendingAction}
            commands={commands} truncated={commandsTruncated} hideBuiltins={hideBuiltins} showSessionNameCommand={showSessionNameCommand} commandsStatus={commandsStatus} onRetryCommands={onRetryCommands}
            prefix={prefix ?? undefined} matches={commandOrigin === "textarea" ? matches : undefined} canInsertSkill={canInsertSkill} selectedName={reference?.command.name} canInsert={canInsertCommand} onSelect={insertCommand} onCompactSession={() => commitCommand(onCompactSession)}
            onReloadSession={onReloadSession ? () => commitCommand(onReloadSession) : undefined} />
          : <ComposerModelSettingsMenuPanel providerContext={providerContext} working={isWorking || configuration?.changing || configurationHeld}
            configuration={configuration} configurationHeld={configurationHeld}
            onApplied={() => guardAction(() => { if (openedRef.current === "model") setModelView(view => view === "groups" ? "settings" : view); })()}
            onOpenGroups={providerContext ? () => setModelView("groups") : undefined} onProvider={onProvider ? page => openManagerAfterExit(() => onProvider(page)) : undefined}
            view={modelView} onBack={() => setModelView("settings")} onOpenModels={() => setModelView("models")}
            isOnline={isOnline && !actionsLocked && modelSettingsEnabled} pendingAction={commandPendingAction} models={commandModels} modelsStatus={commandModelsStatus}
            modelsHasMore={commandModelsHasMore} onMoreModels={configuration ? undefined : onMoreModels ?? onCommandsOpen} onRetryModels={onRetryModels ?? onCommandsOpen}
            currentModel={commandCurrentModel} currentModelFallback={commandCurrentModelFallback} thinking={commandThinking} availableThinkingLevels={commandAvailableThinkingLevels}
            onSetModel={model => applyModelSetting(() => { setModelView("settings"); onSetModel(model); })} onSetThinking={level => applyModelSetting(() => onSetThinking(level))} />}
      </ComposerInlinePanel>
      {invalidDefault ? <p className="pwa-composer-invalid-default" role="status"><CircleAlert size={16} aria-hidden="true" /><span>{invalidMessage}</span></p> : <>
        <ComposerHint hint={hint} focusFallbackRef={textareaRef} />
        <ComposerAttachmentTiles items={attachments} disabled={readOnly || actionsLocked} onRemove={onRemoveAttachment} onRetry={onRetryAttachment} />
      </>}
      <div className="pwa-draft-editor">
      <Textarea ref={textareaRef} className="pwa-textarea" classNames={{ root: "pwa-composer-textarea", input: "pwa-composer-input" }} data-composer-overlay-scope={providerId}
        wrapperProps={invalidDefault ? { hidden: true } : undefined}
        data-command-prefix={query === "" || !!matches?.length || undefined} resize="none" value={visibleDraft} onChange={handleDraftChange} onKeyDown={handleTextareaKeyDown} onBlur={handleTextareaBlur}
        onScroll={event => positionReference(event.currentTarget)}
        onSelect={event => {
          const field = event.currentTarget;
          if (typedMenuOpen() && !isEditingPrefix(field)) dismiss();
          if (reference && !composingRef.current && field.value === visibleDraft && field.selectionStart === field.selectionEnd
            && field.selectionStart < reference.prefix.length) field.setSelectionRange(reference.prefix.length, reference.prefix.length);
        }}
        onCompositionStart={() => { composingRef.current = true; setComposing(true); if (typedMenuOpen()) dismiss(); }}
        onCompositionEnd={() => { composingRef.current = false; setComposing(false); }}
        onPaste={handlePaste} data-testid={newSession ? "chat-first-input" : undefined} placeholder={newSession ? t.chat.firstMessage : t.composer.placeholder}
        readOnly={draftReadOnly} rows={1} />
      {reference && <DraftCommandButton key={JSON.stringify([menuScopeKey, reference.prefix])} reference={reference} input={textareaRef}
        disabled={draftReadOnly || actionsLocked || !isOnline} onRemove={() => { if (textareaRef.current) removeReference(textareaRef.current, true); }}
        onChange={() => openPanel('commands', true)} />}
      </div>
      <div className="pwa-composer-footer">
        <input ref={fileChooserRef} className="pwa-image-input" type="file" multiple disabled={addDisabled} onChange={event => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (files.length && !addDisabled) onAddFiles(files);
        }} />
        <div className="pwa-composer-tools">
          <ActionIcon className="pwa-composer-icon" type="button" disabled={addDisabled} data-composer-overlay-trigger={providerId}
            aria-label={t.attachments.add} title={t.attachments.add} onClick={chooseFiles}><Plus size={20} /></ActionIcon>
          <ActionIcon ref={commandTriggerRef} className="pwa-composer-icon" type="button" disabled={!isOnline || actionsLocked || !canOpenCommands} data-composer-overlay-trigger={providerId}
            aria-expanded={active === "commands"} aria-controls={controls} aria-label={t.commands.piCommands} title={t.commands.piCommands}
            onClick={event => openPanel("commands", event.detail === 0)} onKeyDown={event => triggerKey("commands", event)}><Slash size={20} /></ActionIcon>
        </div>
        <ComposerQueuedDrawer scopeKey={menuScopeKey} />
        <div className="pwa-composer-actions">
          <UnstyledButton ref={modelTriggerRef} className="pwa-composer-model" type="button" disabled={!isOnline || actionsLocked || !modelSettingsEnabled}
            data-composer-overlay-trigger={providerId} aria-expanded={active === "model"} aria-controls={controls} aria-busy={modelPending || undefined} aria-label={modelChipLabel} title={modelChipLabel}
            onClick={event => openPanel("model", event.detail === 0)} onKeyDown={event => triggerKey("model", event)}>
            <span className="pwa-composer-model-name">{modelName ?? t.commands.modelSettings}</span>
            {modelPending ? <LoaderCircle className="pwa-spin pwa-operation-model-pending" size={16} aria-label={t.operationFeedback.modelPending} /> : null}
          </UnstyledButton>
          {showStop ? <ActionIcon className="pwa-composer-stop" variant="filled" type="button" onClick={onStop} disabled={stopping} aria-label={stopLabel} title={stopLabel} aria-busy={stopping || undefined}><SendStopIcons showStop /></ActionIcon>
            : <ActionIcon className="pwa-composer-send" variant="filled" type="submit" data-testid={newSession ? "chat-first-send" : undefined} onMouseDown={keepComposerFocus} disabled={sendDisabled} aria-label={sendLabel} title={sendLabel} aria-busy={launchPending || undefined}><SendStopIcons /></ActionIcon>}
        </div>
      </div>
    </div></ComposerCardStack>
  </form>;
});
