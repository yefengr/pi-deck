import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type FocusEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import type { WireCommand } from "@pi-deck/protocol/session";
import { ActionIcon, FileButton, Menu, Textarea, UnstyledButton } from "@mantine/core";
import { ArrowUp, ChevronDown, LoaderCircle, Slash, Square } from "lucide-react";
import type { ComposerAttachmentItem } from "./attachment-cards";
import { ComposerAttachmentTiles } from "./composer-attachment-tiles";
import { ComposerHint } from "./composer-hint";
import { ComposerCommandMenu, ComposerModelSettingsMenu, type ComposerCommandAction, type ModelListStatus } from "./composer-command-menu";
import { useComposerMenuMiddlewares, useComposerMenuOffset } from "./composer-menu-position";
import { ComposerOverlayProvider, useComposerActionGuard, useComposerOverlay } from "./composer-overlay";
import { useMenuExitAction, usePwaMenuTransition } from "./use-pwa-motion";
import { useComposerAutosize } from "./use-composer-autosize";
import type { ThinkingLevel, WireModel } from "@/lib/pi-deck/types";
import type { OperationHint } from "@/lib/pwa/operation-feedback";
import { useI18n } from "@/lib/i18n";
import { ComposerAttachmentMenu, hasValidPageFocus, scheduleFocusReturn } from "./composer-menu-state";
export { ComposerAttachmentMenu } from "./composer-menu-state";
export { ReadOnlyComposer } from "./composer-read-only-state";
import { hasKeyboardOverlay, ignoreShortcutEvent, isPrimaryModifier, useEnterSends } from "@/lib/pwa/keyboard-shortcuts";
import { DESKTOP_LAYOUT_QUERY } from "@/lib/ui/viewport-queries";
import { dismissKeyboardAfterSend } from "@/lib/pwa/dismiss-keyboard-after-send";
import { slashCommandPrefix } from "@/lib/pwa/composer-slash-commands";
import { useFileDropTarget } from "./use-file-drop";

type MessageComposerProps = {
  attachments: readonly ComposerAttachmentItem[];
  canAttach: boolean;
  sendingAttachments: boolean;
  attachmentNotice?: string | null;
  /** 新建、停止与配置确认的进行中提示；与输入约束共用一行，优先级高于附件与连接提示。 */
  operationHint?: OperationHint | null;
  /** 连接问题（断线 3 秒后、10 秒后或无网络）；由应用层按断线时长给出，优先级最低。 */
  connectionHint?: OperationHint | null;
  isOnline: boolean;
  /** 历史恢复未完成时仍允许编辑草稿，但不接受任何提交入口。 */
  sendReady?: boolean;
  isWorking: boolean;
  stopping: boolean;
  draft: string;
  onDraftChange: (value: string) => void;
  onSend: () => void | Promise<void>;
  onStop: () => void;
  onAddFiles: (files: File[]) => void;
  onRemoveAttachment: (id: string) => void;
  onRetryAttachment: (id: string) => void;
  commandModels: WireModel[];
  commandModelsStatus?: ModelListStatus;
  commandCurrentModel: WireModel | null;
  commandCurrentModelFallback: string | null;
  commandThinking: ThinkingLevel;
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
  topTray?: ReactNode;
};

type ComposerContentProps = Omit<MessageComposerProps, "topTray">;
const TopTrayContext = createContext<ReactNode>(null);

function ComposerTopTray() {
  return useContext(TopTrayContext);
}

/** 队列可随时间线更新，但不让它的新插槽引用反复渲染输入框和菜单。 */
/**
 * 发送与停止共用同一个图标槽：两个图标叠放、常驻，互换时交叉淡化并缩放（DESIGN「图标替换」，样式见 globals.css）。
 * 常驻才能让离开的图标淡出、每次互换都播放；首次挂载没有状态变化，不播放。
 */
function SendStopIcons({ showStop, stopping }: { showStop: boolean; stopping: boolean }) {
  return <span className="pwa-composer-action-icons" data-stop={showStop || undefined} aria-hidden="true">
    <span className="pwa-composer-action-send"><ArrowUp size={20} /></span>
    <span className="pwa-composer-action-stop">{stopping ? <LoaderCircle className="pwa-spin" size={20} /> : <Square size={16} fill="currentColor" />}</span>
  </span>;
}

export function MessageComposer({ enterSends, topTray, ...props }: MessageComposerProps & { enterSends?: boolean }) {
  return <ComposerOverlayProvider scopeKey={props.menuScopeKey}><TopTrayContext.Provider value={topTray}>
    {enterSends === undefined
      ? <PersistedMessageComposer {...props} />
      : <MessageComposerContent {...props} enterSends={enterSends} />}
  </TopTrayContext.Provider></ComposerOverlayProvider>;
}

const PersistedMessageComposer = memo(function PersistedMessageComposer(props: ComposerContentProps) {
  const [enterSends] = useEnterSends();
  return <MessageComposerContent {...props} enterSends={enterSends} />;
});

const MessageComposerContent = memo(function MessageComposerContent({
  attachments,
  canAttach,
  sendingAttachments,
  attachmentNotice,
  operationHint = null,
  connectionHint = null,
  isOnline: online,
  sendReady = true,
  isWorking,
  stopping,
  draft,
  onDraftChange,
  onSend,
  onStop,
  onAddFiles,
  onRemoveAttachment,
  onRetryAttachment,
  commandModels,
  commandModelsStatus,
  commandCurrentModel,
  commandCurrentModelFallback,
  commandThinking,
  commandAvailableThinkingLevels,
  commandPendingAction,
  commands,
  commandsTruncated,
  commandsStatus,
  onRetryCommands,
  onCommandMenuOpen,
  commandModelsHasMore,
  onMoreModels,
  onRetryModels,
  commandsEnabled = true,
  modelSettingsEnabled = true,
  newSession = false,
  hideBuiltins = newSession,
  launchPending = false,
  readOnly = false,
  menuScopeKey,
  onNewSession,
  onCompactSession,
  onSetModel,
  onSetThinking,
  onCommandsOpen,
  enterSends,
}: ComposerContentProps & { enterSends: boolean }) {
  const isOnline = online && !readOnly;
  const { opened, setOpened } = useComposerOverlay();
  const openedRef = useRef(opened);
  const guardAction = useComposerActionGuard(menuScopeKey);
  const composerMenuMiddlewares = useComposerMenuMiddlewares();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const { t } = useI18n();
  const menuTransition = usePwaMenuTransition();
  const commandAction = useMenuExitAction();
  const resetRef = useRef<(() => void) | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const imageTriggerRef = useRef<HTMLButtonElement | null>(null);
  const commandTriggerRef = useRef<HTMLButtonElement | null>(null);
  const commandDropdownRef = useRef<HTMLDivElement | null>(null);
  const commandFocusIntentRef = useRef<"first" | "last" | null>(null);
  const imageMenuOpenRef = useRef(false);
  const commandMenuOpenRef = useRef(false);
  const commandFocusOriginRef = useRef<"trigger" | "textarea">("trigger");
  const insertedCommandRef = useRef<string | null>(null);
  const imageFocusFrameRef = useRef<number | null>(null);
  const commandFocusFrameRef = useRef<number | null>(null);
  const sendPendingRef = useRef(false);
  const cancelKeyboardDismissRef = useRef<() => void>(() => {});
  const composingRef = useRef(false);
  const menuOpen = opened === "attachment";
  const commandMenuOpen = opened === "commands";
  const [commandOrigin, setCommandOrigin] = useState<"trigger" | "textarea">("trigger");
  const commandMenuOrigin = commandMenuOpen ? commandOrigin : null;
  // 模型标签是模型与思考级别的唯一入口，与会话命令菜单分别锚定。
  const modelAction = useMenuExitAction();
  const modelTriggerRef = useRef<HTMLButtonElement | null>(null);
  const modelDropdownRef = useRef<HTMLDivElement | null>(null);
  const modelMenuOpenRef = useRef(false);
  const modelFocusIntentRef = useRef<"first" | "last" | null>(null);
  const modelFocusFrameRef = useRef<number | null>(null);
  const modelMenuOpen = opened === "model";
  useLayoutEffect(() => {
    openedRef.current = opened;
    imageMenuOpenRef.current = menuOpen;
    commandMenuOpenRef.current = commandMenuOpen;
    modelMenuOpenRef.current = modelMenuOpen;
  }, [opened, menuOpen, commandMenuOpen, modelMenuOpen]);
  const [modelExitState, setModelExitState] = useState({ scopeKey: menuScopeKey, pending: false });
  if (modelExitState.scopeKey !== menuScopeKey) setModelExitState({ scopeKey: menuScopeKey, pending: false });
  const modelExitPending = modelExitState.scopeKey === menuScopeKey && modelExitState.pending;
  const setModelExitPending = (pending: boolean) => setModelExitState({ scopeKey: menuScopeKey, pending });
  const commandMenuOffset = useComposerMenuOffset(cardRef, commandTriggerRef, commandMenuOpen, "start");
  const modelMenuOffset = useComposerMenuOffset(cardRef, modelTriggerRef, modelMenuOpen, "end");

  const setImageMenuOpened = useCallback((opened: boolean) => {
    const wasOpen = imageMenuOpenRef.current;
    if (opened && (launchPending || !canAttach || sendingAttachments || commandPendingAction === "session_new")) return;
    imageMenuOpenRef.current = opened;
    if (opened || openedRef.current === "attachment") {
      openedRef.current = opened ? "attachment" : null;
      setOpened(openedRef.current);
    }
    if (opened) {
      if (imageFocusFrameRef.current !== null) cancelAnimationFrame(imageFocusFrameRef.current);
      imageFocusFrameRef.current = null;
      return;
    }
    if (wasOpen) scheduleFocusReturn(imageFocusFrameRef, imageTriggerRef, () => !imageMenuOpenRef.current);
  }, [canAttach, commandPendingAction, launchPending, sendingAttachments, setOpened]);

  const setCommandMenuOpened = useCallback((opened: boolean, origin: "trigger" | "textarea" = "trigger") => {
    if (opened && (commandAction.hasPending() || launchPending || !commandsEnabled || !isOnline || commandPendingAction === "session_new")) return;
    const wasOpen = commandMenuOpenRef.current;
    if (opened) { commandFocusOriginRef.current = origin; setCommandOrigin(origin); }
    commandMenuOpenRef.current = opened;
    if (opened || openedRef.current === "commands") {
      openedRef.current = opened ? "commands" : null;
      setOpened(openedRef.current);
    }
    if (wasOpen === opened) return;
    if (opened) {
      if (commandFocusFrameRef.current !== null) cancelAnimationFrame(commandFocusFrameRef.current);
      commandFocusFrameRef.current = null;
      setImageMenuOpened(false);
      modelMenuOpenRef.current = false;
      // 命令目录与模型列表分别按需请求，正式会话保持原有请求边界。
      onCommandMenuOpen?.();
      return;
    }
    commandFocusIntentRef.current = null;
    scheduleFocusReturn(commandFocusFrameRef, commandFocusOriginRef.current === "textarea" ? textareaRef : commandTriggerRef, () => !commandMenuOpenRef.current);
  }, [commandAction, commandPendingAction, commandsEnabled, isOnline, launchPending, onCommandMenuOpen, setImageMenuOpened, setOpened]);

  const setModelMenuOpened = useCallback((opened: boolean) => {
    if (opened && (modelAction.hasPending() || launchPending || !modelSettingsEnabled || !isOnline || commandPendingAction === "session_new")) return;
    const wasOpen = modelMenuOpenRef.current;
    if (wasOpen === opened) return;
    modelMenuOpenRef.current = opened;
    if (opened || openedRef.current === "model") {
      openedRef.current = opened ? "model" : null;
      setOpened(openedRef.current);
    }
    if (opened) {
      if (modelFocusFrameRef.current !== null) cancelAnimationFrame(modelFocusFrameRef.current);
      modelFocusFrameRef.current = null;
      setCommandMenuOpened(false);
      setImageMenuOpened(false);
      onCommandsOpen();
      return;
    }
    modelFocusIntentRef.current = null;
    scheduleFocusReturn(modelFocusFrameRef, modelTriggerRef, () => !modelMenuOpenRef.current);
  }, [commandPendingAction, isOnline, launchPending, modelAction, modelSettingsEnabled, onCommandsOpen, setCommandMenuOpened, setImageMenuOpened, setOpened]);

  useLayoutEffect(() => {
    commandAction.finish();
    modelAction.finish();
  }, [menuScopeKey, commandAction, modelAction]);

  useEffect(() => {
    if (launchPending || (opened === "commands" && !commandsEnabled) || (opened === "model" && !modelSettingsEnabled)) setOpened(null);
  }, [commandsEnabled, launchPending, modelSettingsEnabled, opened, setOpened]);

  useComposerAutosize(textareaRef, draft);
  useLayoutEffect(() => {
    if (insertedCommandRef.current === null) return;
    const inserted = insertedCommandRef.current;
    insertedCommandRef.current = null;
    if (draft === inserted) textareaRef.current?.setSelectionRange(draft.length, draft.length);
  }, [draft]);

  useEffect(() => {
    if (!commandMenuOpen) return;
    const closeCommandMenuOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !commandMenuOpenRef.current || event.defaultPrevented || event.isComposing
        || commandDropdownRef.current?.contains(event.target as Node) || hasKeyboardOverlay(document, commandDropdownRef.current)) return;
      setCommandMenuOpened(false);
    };
    document.addEventListener("keydown", closeCommandMenuOnEscape);
    return () => document.removeEventListener("keydown", closeCommandMenuOnEscape);
  }, [commandMenuOpen, setCommandMenuOpened]);

  useEffect(() => {
    if (!modelMenuOpen) return;
    const closeModelMenuOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && modelMenuOpenRef.current && !modelDropdownRef.current?.contains(event.target as Node)) setModelMenuOpened(false);
    };
    document.addEventListener("keydown", closeModelMenuOnEscape);
    return () => document.removeEventListener("keydown", closeModelMenuOnEscape);
  }, [modelMenuOpen, setModelMenuOpened]);

  useEffect(() => () => {
    if (imageFocusFrameRef.current !== null) cancelAnimationFrame(imageFocusFrameRef.current);
    if (commandFocusFrameRef.current !== null) cancelAnimationFrame(commandFocusFrameRef.current);
    if (modelFocusFrameRef.current !== null) cancelAnimationFrame(modelFocusFrameRef.current);
    cancelKeyboardDismissRef.current();
  }, []);

  const hasMessage = Boolean(draft.trim() || attachments.length);
  const newSessionPending = commandPendingAction === "session_new";
  const modelPending = modelExitPending || commandPendingAction === "model_set" || commandPendingAction === "thinking_set";
  // 运行中有草稿时显示发送，消息进入 Extension 队列；草稿为空才把按钮让给停止。
  const showStop = isOnline && isWorking && !hasMessage;
  const addDisabled = readOnly || !canAttach || sendingAttachments || newSessionPending || launchPending;
  // 操作状态是当前最具体、最短命的一行，压过附件与连接提示；它结束后约束提示自动恢复。
  // 断线的短暂抖动不提示：连接提示由应用层在断线 3 秒后才给出，期间发送按钮仍按 isOnline 不可用。
  const hint = operationHint ?? (attachmentNotice ? { text: attachmentNotice, tone: "neutral" as const, busy: false } : connectionHint);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (sendPendingRef.current || launchPending || !sendReady || !isOnline || sendingAttachments || newSessionPending || !hasMessage || (attachments.length > 0 && !canAttach)) return;
    sendPendingRef.current = true;
    try {
      await onSend();
      cancelKeyboardDismissRef.current();
      cancelKeyboardDismissRef.current = dismissKeyboardAfterSend(textareaRef.current);
    } finally {
      sendPendingRef.current = false;
    }
  };

  // 输入框已聚焦时按下发送不抢走焦点：保留软键盘，发送过渡不与键盘收起后的整页复位叠加；触屏移动布局在过渡结束后再收起键盘。
  const keepComposerFocus = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (document.activeElement === textareaRef.current) event.preventDefault();
  };

  const fileDrop = useFileDropTarget({ disabled: addDisabled, onFiles: onAddFiles });

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.files);
    if (!files.length || addDisabled) return;
    event.preventDefault();
    onAddFiles(files);
  };

  const useCamera = () => {
    setImageMenuOpened(false);
    if (!addDisabled) cameraInputRef.current?.click();
  };

  const typedMenuOpen = () => commandMenuOpenRef.current && commandFocusOriginRef.current === "textarea";
  const isEditingPrefix = (textarea: HTMLTextAreaElement) => slashCommandPrefix(textarea.value) !== null
    && textarea.selectionStart === textarea.value.length && textarea.selectionEnd === textarea.value.length;
  const prefix = commandMenuOrigin === "textarea" ? slashCommandPrefix(draft) : "";
  const canInsertCommand = commandsEnabled && !launchPending && !attachments.length && !sendingAttachments && !newSessionPending
    && (commandMenuOrigin === "textarea" ? prefix !== null : draft === "");

  const handleDraftChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    if (readOnly || sendingAttachments || launchPending || newSessionPending) return;
    const textarea = event.currentTarget;
    onDraftChange(textarea.value);
    if (typedMenuOpen() && !isEditingPrefix(textarea)) setCommandMenuOpened(false);
    const inputEvent = event.nativeEvent;
    // 恢复草稿、粘贴、合成和在非空正文中键入 / 都不启动补全。
    if (commandMenuOpenRef.current || !commandsEnabled || launchPending || !isOnline || newSessionPending || draft !== "" || textarea.value !== "/" || !isEditingPrefix(textarea)
      || !(inputEvent instanceof InputEvent) || composingRef.current || inputEvent.isComposing || inputEvent.inputType !== "insertText" || inputEvent.data !== "/") return;
    setCommandMenuOpened(true, "textarea");
  };

  const handleTextareaBlur = (event: FocusEvent<HTMLTextAreaElement>) => {
    const next = event.relatedTarget;
    if (typedMenuOpen() && next && next !== commandTriggerRef.current && !commandDropdownRef.current?.contains(next)) setCommandMenuOpened(false);
  };

  const insertCommand = (name: string) => {
    const textarea = textareaRef.current;
    if (!textarea || !commandMenuOpenRef.current || !canInsertCommand
      || (typedMenuOpen() ? !isEditingPrefix(textarea) : textarea.value !== "")) return;
    const next = `/${name} `;
    insertedCommandRef.current = next;
    onDraftChange(next);
    textarea.focus({ preventScroll: true });
    setCommandMenuOpened(false);
  };

  // 首帧时 Dropdown 可能尚未挂载；保存待聚焦意图，在过渡 onEnter 时消费。
  const consumeCommandFocusIntent = () => {
    const intent = commandFocusIntentRef.current;
    if (!intent || !commandMenuOpenRef.current || commandDropdownRef.current?.inert) return;
    const items = commandDropdownRef.current?.querySelectorAll<HTMLButtonElement>("[data-menu-item]:not(:disabled)");
    if (!items?.length) return;
    commandFocusIntentRef.current = null;
    items[intent === "last" ? items.length - 1 : 0].focus();
  };

  const focusCommandItem = (last: boolean) => {
    commandFocusIntentRef.current = last ? "last" : "first";
    consumeCommandFocusIntent();
  };

  const handleTextareaKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const nativeEvent = event.nativeEvent;
    if (commandMenuOpenRef.current && !composingRef.current && !nativeEvent.isComposing && !event.shiftKey && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      focusCommandItem(event.key === "ArrowUp");
      return;
    }
    if (event.key !== "Enter" || !window.matchMedia(DESKTOP_LAYOUT_QUERY).matches
      || composingRef.current || ignoreShortcutEvent(nativeEvent) || event.altKey || event.shiftKey
      || imageMenuOpenRef.current || modelMenuOpenRef.current
      || (commandMenuOpenRef.current && document.activeElement !== event.currentTarget)
      || hasKeyboardOverlay(document, commandMenuOpenRef.current ? commandDropdownRef.current : null)) return;
    const plainEnter = !event.metaKey && !event.ctrlKey;
    if (!(plainEnter ? enterSends : isPrimaryModifier(nativeEvent))) return;
    if (sendPendingRef.current || launchPending || !sendReady || !isOnline || sendingAttachments || newSessionPending || !hasMessage || (attachments.length > 0 && !canAttach)) return;
    // 菜单项的 Enter 只由菜单处理；输入框沿用表单的发送就绪检查。
    event.preventDefault();
    if (commandMenuOpenRef.current) setCommandMenuOpened(false);
    event.currentTarget.form?.requestSubmit();
  };

  const handleCommandTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    setCommandMenuOpened(true);
    focusCommandItem(event.key === "ArrowUp");
  };

  const closeCommandThen = (callback: () => void) => {
    if (launchPending || !commandsEnabled || !commandMenuOpenRef.current || commandAction.hasPending()) return;
    commandAction.queue(guardAction(callback));
    const textarea = textareaRef.current;
    // 只移除触发过滤的临时 token；按钮打开的菜单不改变草稿交接。
    if (typedMenuOpen() && textarea && isEditingPrefix(textarea)) onDraftChange("");
    const focusOrigin = commandFocusOriginRef.current === "textarea" ? textarea : commandTriggerRef.current;
    focusOrigin?.focus({ preventScroll: true });
    setCommandMenuOpened(false);
  };

  const consumeModelFocusIntent = () => {
    const intent = modelFocusIntentRef.current;
    if (!intent || !modelMenuOpenRef.current || modelDropdownRef.current?.inert) return;
    const items = modelDropdownRef.current?.querySelectorAll<HTMLButtonElement>("[data-menu-item]:not(:disabled)");
    if (!items?.length) return;
    modelFocusIntentRef.current = null;
    items[intent === "last" ? items.length - 1 : 0].focus({ preventScroll: true });
  };

  const handleModelTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    setModelMenuOpened(true);
    modelFocusIntentRef.current = event.key === "ArrowUp" ? "last" : "first";
    consumeModelFocusIntent();
  };

  const closeModelThen = (callback: () => void) => {
    if (launchPending || !modelSettingsEnabled || modelAction.hasPending()) return;
    setModelExitPending(true);
    modelAction.queue(guardAction(() => { callback(); setModelExitPending(false); }));
    modelTriggerRef.current?.focus({ preventScroll: true });
    setModelMenuOpened(false);
  };

  const finishModelExit = () => {
    if (!modelMenuOpenRef.current && !hasValidPageFocus()) modelTriggerRef.current?.focus({ preventScroll: true });
    modelAction.finish();
  };

  const modelName = commandCurrentModel?.name ?? commandCurrentModelFallback;
  const showThinking = !newSession || (modelSettingsEnabled && commandCurrentModel !== null && commandAvailableThinkingLevels !== null);
  const modelChipLabel = showThinking
    ? t.commands.modelChipLabel(modelName ?? t.commands.currentModelUnavailable, commandThinking)
    : `${t.commands.modelSettings}, ${modelName ?? t.commands.currentModelUnavailable}`;

  const finishCommandExit = () => {
    if (!commandMenuOpenRef.current && !hasValidPageFocus()) {
      const origin = commandFocusOriginRef.current === "textarea" ? textareaRef : commandTriggerRef;
      origin.current?.focus({ preventScroll: true });
    }
    commandAction.finish();
  };

  return (
    <form className="pwa-composer" onSubmit={handleSubmit} data-file-drag={fileDrop.active || undefined} {...fileDrop.handlers}>
      <input ref={cameraInputRef} className="pwa-image-input" type="file" accept="image/*" capture="environment" disabled={addDisabled} onChange={(event) => { const file = event.currentTarget.files?.[0]; if (file && !addDisabled) onAddFiles([file]); event.currentTarget.value = ""; }} />
      <ComposerTopTray />
      <div ref={cardRef} className="pwa-composer-card">
        <ComposerHint hint={hint} />
        <ComposerAttachmentTiles items={attachments} disabled={launchPending} onRemove={id => { if (!launchPending) onRemoveAttachment(id); }} onRetry={id => { if (!launchPending) onRetryAttachment(id); }} />
        <Textarea ref={textareaRef} className="pwa-textarea" classNames={{ root: "pwa-composer-textarea", input: "pwa-composer-input" }} resize="none" value={draft} onChange={handleDraftChange} onKeyDown={handleTextareaKeyDown} onBlur={handleTextareaBlur} onSelect={(event) => {
          if (typedMenuOpen() && !isEditingPrefix(event.currentTarget)) setCommandMenuOpened(false);
        }} onCompositionStart={() => { composingRef.current = true; if (typedMenuOpen()) setCommandMenuOpened(false); }} onCompositionEnd={() => { composingRef.current = false; }} onPaste={handlePaste} data-testid={newSession ? "chat-first-input" : undefined} placeholder={newSession ? t.chat.firstMessage : t.composer.placeholder} readOnly={readOnly || sendingAttachments || newSessionPending || launchPending} rows={1} />
        <div className="pwa-composer-footer">
          <div className="pwa-composer-tools">
            <div className="pwa-composer-menu">
              <FileButton
                multiple
                disabled={addDisabled}
                inputProps={{ className: "pwa-image-input" }}
                resetRef={resetRef}
                onChange={(files) => {
                  if (!files.length || addDisabled) return;
                  onAddFiles(files);
                  resetRef.current?.();
                }}
              >
                {({ onClick }) => (
                  <ComposerAttachmentMenu
                    disabled={addDisabled}
                    opened={menuOpen}
                    onChange={(opened) => {
                      if (opened) {
                        setCommandMenuOpened(false);
                        setModelMenuOpened(false);
                      }
                      setImageMenuOpened(opened);
                    }}
                    onChooseFiles={() => {
                      setImageMenuOpened(false);
                      if (!addDisabled) onClick();
                    }}
                    onUseCamera={useCamera}
                    returnFocus={false}
                    triggerRef={imageTriggerRef}
                    onExitTransitionEnd={() => {
                      if (!imageMenuOpenRef.current && !hasValidPageFocus()) imageTriggerRef.current?.focus({ preventScroll: true });
                    }}
                  />
                )}
              </FileButton>
            </div>
            <div className="pwa-composer-command">
              <Menu width="var(--pwa-command-menu-width)" middlewares={composerMenuMiddlewares} opened={commandMenuOpen} onChange={setCommandMenuOpened} trapFocus={false} withInitialFocusPlaceholder={false} menuItemTabIndex={0} returnFocus={false} closeOnItemClick={false} clickOutsideEvents={["mousedown", "touchstart"]} closeOnClickOutside closeOnEscape position="top-start" preventPositionChangeWhenVisible={false} offset={commandMenuOffset} transitionProps={{ ...menuTransition, onEnter: consumeCommandFocusIntent }} onExitTransitionEnd={finishCommandExit} floatingStrategy="fixed" withinPortal portalProps={{ target: ".pwa-root" }} zIndex="var(--pwa-z-workspace-float)">
                <Menu.Target>
                  <ActionIcon ref={commandTriggerRef} className="pwa-composer-icon" type="button" onKeyDown={handleCommandTriggerKeyDown} disabled={!isOnline || newSessionPending || launchPending || !commandsEnabled} aria-label={t.commands.piCommands} title={t.commands.piCommands}><Slash size={20} /></ActionIcon>
                </Menu.Target>
                <Menu.Dropdown ref={commandDropdownRef} inert={!commandMenuOpen} className="pwa-command-menu-dropdown pwa-menu-motion" aria-label={t.commands.piCommands}>
                  <ComposerCommandMenu
                    isOnline={isOnline && !launchPending && commandsEnabled}
                    isWorking={isWorking}
                    pendingAction={commandPendingAction}
                    commands={commands}
                    truncated={commandsTruncated}
                    hideBuiltins={hideBuiltins}
                    commandsStatus={commandsStatus}
                    onRetryCommands={onRetryCommands}
                    prefix={prefix ?? undefined}
                    canInsert={canInsertCommand}
                    onSelect={insertCommand}
                    onNewSession={() => closeCommandThen(onNewSession)}
                    onCompactSession={() => closeCommandThen(onCompactSession)}
                  />
                </Menu.Dropdown>
              </Menu>
            </div>
          </div>
          <div className="pwa-composer-actions">
            <Menu width="var(--pwa-command-menu-width)" middlewares={composerMenuMiddlewares} opened={modelMenuOpen} onChange={setModelMenuOpened} trapFocus={false} withInitialFocusPlaceholder={false} menuItemTabIndex={0} returnFocus={false} closeOnItemClick={false} clickOutsideEvents={["mousedown", "touchstart"]} closeOnClickOutside closeOnEscape position="top-end" preventPositionChangeWhenVisible={false} offset={modelMenuOffset} transitionProps={{ ...menuTransition, onEnter: consumeModelFocusIntent }} onExitTransitionEnd={finishModelExit} floatingStrategy="fixed" withinPortal portalProps={{ target: ".pwa-root" }} zIndex="var(--pwa-z-workspace-float)">
              <Menu.Target>
                <UnstyledButton ref={modelTriggerRef} className="pwa-composer-model" onKeyDown={handleModelTriggerKeyDown} disabled={!isOnline || newSessionPending || launchPending || !modelSettingsEnabled} aria-busy={modelPending || undefined} aria-label={modelChipLabel} title={modelChipLabel}>
                  <span className="pwa-composer-model-name">{modelName ?? t.commands.modelSettings}</span>
                  {showThinking ? <span className="pwa-composer-model-thinking" aria-hidden="true"> · {commandThinking}</span> : null}
                  {modelPending ? <LoaderCircle className="pwa-spin pwa-operation-model-pending" size={16} aria-label={t.operationFeedback.modelPending} /> : <ChevronDown size={16} aria-hidden="true" />}
                </UnstyledButton>
              </Menu.Target>
              <Menu.Dropdown ref={modelDropdownRef} inert={!modelMenuOpen} className="pwa-command-menu-dropdown pwa-menu-motion" aria-label={t.commands.modelSettings}>
                <ComposerModelSettingsMenu
                  opened={modelMenuOpen}
                  isOnline={isOnline && !launchPending && modelSettingsEnabled}
                  pendingAction={commandPendingAction}
                  models={commandModels}
                  modelsStatus={commandModelsStatus}
                  onRetryModels={onRetryModels ?? onCommandsOpen}
                  modelsHasMore={commandModelsHasMore}
                  onMoreModels={onMoreModels ?? onCommandsOpen}
                  currentModel={commandCurrentModel}
                  currentModelFallback={commandCurrentModelFallback}
                  thinking={commandThinking}
                  availableThinkingLevels={commandAvailableThinkingLevels}
                  onSetModel={(model) => closeModelThen(() => onSetModel(model))}
                  onSetThinking={(level) => closeModelThen(() => onSetThinking(level))}
                />
              </Menu.Dropdown>
            </Menu>
            {showStop ? <ActionIcon className="pwa-composer-stop" variant="filled" type="button" onClick={onStop} disabled={stopping || newSessionPending || launchPending} aria-label={stopping ? t.composer.stoppingTask : t.composer.stopTask} title={stopping ? t.composer.stoppingTask : t.composer.stopTask}><SendStopIcons showStop stopping={stopping} /></ActionIcon> : <ActionIcon className="pwa-composer-send" variant="filled" type="submit" data-testid={newSession ? "chat-first-send" : undefined} onMouseDown={keepComposerFocus} disabled={launchPending || !sendReady || !isOnline || sendingAttachments || newSessionPending || !hasMessage || (attachments.length > 0 && !canAttach)} aria-label={t.composer.send} title={t.composer.send}><SendStopIcons showStop={false} stopping={false} /></ActionIcon>}
          </div>
        </div>
      </div>
    </form>
  );
});
