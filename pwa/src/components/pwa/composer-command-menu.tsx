import { useLayoutEffect, useRef, useState } from "react";
import { Menu } from "@mantine/core";
import { ArrowLeft, Check, ChevronRight, Cpu, FilePlus2, FileText, Gauge, LoaderCircle, Minimize2, Puzzle, RefreshCw, Sparkles } from "lucide-react";
import type { WireCommand } from "@pi-deck/protocol/session";
import type { ThinkingLevel, WireModel } from "@/lib/pi-deck/types";
import { useI18n } from "@/lib/i18n";
import { NO_SLASH_COMMANDS } from "@/lib/pwa/composer-slash-commands";
import { useDelayedVisibility } from "./use-delayed-visibility";
import { pwaContentEasing, pwaMotionShiftDisabled, usePwaMotionDuration } from "./use-pwa-motion";
import "./operation-feedback.css";

export type ModelListStatus = "idle" | "loading" | "success" | "error";

export type ComposerCommandAction = "session_new" | "session_compact" | "model_set" | "thinking_set";

export const COMPOSER_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly ThinkingLevel[];

/** 会话命令与可填入输入区的已发现命令；模型设置仍使用独立菜单。 */
export type ComposerCommandMenuPanelProps = {
  isOnline: boolean;
  isWorking: boolean;
  pendingAction: ComposerCommandAction | null;
  commands?: readonly WireCommand[];
  truncated?: boolean;
  hideBuiltins?: boolean;
  commandsStatus?: ModelListStatus;
  onRetryCommands?: () => void;
  prefix?: string;
  canInsert?: boolean;
  onSelect?: (name: string) => void;
  onNewSession: () => void;
  onCompactSession: () => void;
};

export type ComposerCommandMenuProps = ComposerCommandMenuPanelProps;

export function ComposerCommandMenuPanel({
  isOnline,
  isWorking,
  pendingAction,
  commands = NO_SLASH_COMMANDS,
  truncated = false,
  hideBuiltins = false,
  commandsStatus = "success",
  onRetryCommands,
  prefix = "",
  canInsert = false,
  onSelect,
  onNewSession,
  onCompactSession,
}: ComposerCommandMenuPanelProps) {
  const { t } = useI18n();
  const c = t.commands;
  const disabled = !isOnline || pendingAction !== null || isWorking;
  const match = prefix.toLowerCase();
  const showNew = !hideBuiltins && "new".startsWith(match);
  const showCompact = !hideBuiltins && "compact".startsWith(match);
  const loading = commandsStatus === "idle" || commandsStatus === "loading";
  const matching = commands.filter(({ name }) => name.toLowerCase().startsWith(match));
  const groups = [
    { label: c.skills, items: matching.filter(({ source }) => source === "skill"), Icon: Sparkles },
    { label: c.promptTemplates, items: matching.filter(({ source }) => source === "prompt"), Icon: FileText },
    { label: c.extensions, items: matching.filter(({ source }) => source === "extension"), Icon: Puzzle },
  ];

  return <div className="pwa-command-menu-panel">
    {showNew || showCompact ? <div role="group" aria-label={c.builtIn}>
      <Menu.Label className="pwa-command-menu-heading">{c.builtIn}</Menu.Label>
      {showNew ? <Menu.Item className="pwa-command-row" disabled={disabled} leftSection={<FilePlus2 size={16} />} onClick={onNewSession}>
        <span className="pwa-command-copy"><code>/new</code><small>{c.newSession}</small></span>
      </Menu.Item> : null}
      {showCompact ? <Menu.Item className="pwa-command-row" disabled={disabled} leftSection={<Minimize2 size={16} />} onClick={onCompactSession}>
        <span className="pwa-command-copy"><code>/compact</code><small>{c.compactContext}</small></span>
      </Menu.Item> : null}
    </div> : null}
    {groups.map(({ label, items, Icon }) => items.length ? <div key={label} role="group" aria-label={label}>
      <Menu.Label className="pwa-command-menu-heading">{label}</Menu.Label>
      {items.map(({ name }) => <Menu.Item key={name} className="pwa-command-row" disabled={!isOnline || !canInsert || !onSelect} leftSection={<Icon size={16} />} onClick={() => onSelect?.(name)}>
        <span className="pwa-command-copy"><code title={`/${name}`}>/{name}</code></span>
      </Menu.Item>)}
    </div> : null)}
    {loading ? <p className="pwa-command-empty pwa-operation-list-status" role="status"><LoaderCircle className="pwa-spin" size={16} aria-hidden="true" />{c.loading}</p> : null}
    {commandsStatus === "error" ? <><p className="pwa-command-empty" role="status">{c.loadError}</p><Menu.Item className="pwa-command-row" leftSection={<RefreshCw size={16} />} closeMenuOnClick={false} disabled={!isOnline || !onRetryCommands} onClick={onRetryCommands}>{t.common.retry}</Menu.Item></> : null}
    {commandsStatus === "success" && !showNew && !showCompact && groups.every(({ items }) => !items.length) ? <p className="pwa-command-empty" role="status">{prefix ? c.noMatches : c.empty}</p> : null}
    {truncated ? <p className="pwa-command-empty">{c.truncated}</p> : null}
  </div>;
}

export function ComposerCommandMenu(props: ComposerCommandMenuProps) {
  return <ComposerCommandMenuPanel {...props} />;
}

/** 输入区模型标签的菜单：模型与思考级别的唯一入口。 */
export type ComposerModelSettingsView = "settings" | "models" | "thinking";

export type ComposerModelSettingsMenuPanelProps = {
  view: ComposerModelSettingsView;
  isOnline: boolean;
  pendingAction: ComposerCommandAction | null;
  models: WireModel[];
  modelsStatus?: ModelListStatus;
  modelsHasMore?: boolean;
  onMoreModels?: () => void;
  onRetryModels?: () => void;
  currentModel: WireModel | null;
  currentModelFallback: string | null;
  thinking: ThinkingLevel | null;
  availableThinkingLevels?: readonly ThinkingLevel[] | null;
  onSetModel: (model: WireModel) => void;
  onSetThinking: (level: ThinkingLevel) => void;
  onBack: () => void;
  onOpenModels: () => void;
  onOpenThinking: () => void;
};

export type ComposerModelSettingsMenuProps = Omit<ComposerModelSettingsMenuPanelProps, "view" | "onBack" | "onOpenModels" | "onOpenThinking"> & {
  opened: boolean;
};

function modelLabel(model: WireModel): string {
  return `${model.provider} / ${model.name}`;
}

function isCurrentModel(model: WireModel, currentModel: WireModel | null): boolean {
  return currentModel?.provider === model.provider && currentModel.id === model.id;
}

function useCommandViewFocus(view: ComposerModelSettingsView) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const focusTargetRef = useRef<ComposerModelSettingsView | null>(null);
  // 切换前的面板高度：视图在同一次提交中替换，提交后才能量到新高度。
  const fromHeightRef = useRef<number | null>(null);
  const resizeDuration = usePwaMotionDuration("--pwa-duration-menu-resize");
  const viewDuration = usePwaMotionDuration("--pwa-duration-menu-view");
  const changeView = (target: ComposerModelSettingsView, callback: () => void) => {
    // 只补救视图切换中即将卸载的菜单项焦点；指针打开时不抢触发器焦点。
    focusTargetRef.current = panelRef.current?.contains(document.activeElement) ? target : null;
    fromHeightRef.current = panelRef.current?.closest<HTMLElement>("[data-menu-dropdown]")?.offsetHeight ?? null;
    callback();
  };
  useLayoutEffect(() => {
    const from = fromHeightRef.current;
    fromHeightRef.current = null;
    const panel = panelRef.current;
    const dropdown = panel?.closest<HTMLElement>("[data-menu-dropdown]");
    if (!panel || !dropdown || from === null || typeof dropdown.animate !== "function") return;
    // 面板高度过渡、新视图淡入；减少动态效果时高度一次到位，只保留淡入。
    const to = dropdown.offsetHeight;
    const easing = pwaContentEasing(dropdown);
    if (from !== to && !pwaMotionShiftDisabled(dropdown)) {
      dropdown.animate([{ height: `${from}px`, overflow: "hidden" }, { height: `${to}px`, overflow: "hidden" }], { duration: resizeDuration, easing });
    }
    panel.animate([{ opacity: 0 }, { opacity: 1 }], { duration: viewDuration, easing });
  }, [view, resizeDuration, viewDuration]);
  useLayoutEffect(() => {
    const target = focusTargetRef.current;
    focusTargetRef.current = null;
    const panel = panelRef.current;
    if (!target || !panel) return;
    const preferred = panel.querySelector<HTMLButtonElement>(`[data-command-view="${target}"]`);
    const dropdown = panel.closest<HTMLElement>("[data-menu-dropdown]");
    const fallback = dropdown?.querySelector<HTMLButtonElement>("[data-menu-item]:not(:disabled)");
    const next = preferred && !preferred.disabled ? preferred : fallback ?? dropdown;
    next?.focus({ preventScroll: true });
  }, [view]);
  return { panelRef, changeView };
}

export function ComposerModelSettingsMenuPanel({
  view,
  isOnline,
  pendingAction,
  models,
  modelsStatus = "success",
  modelsHasMore = false,
  onMoreModels,
  onRetryModels,
  currentModel,
  currentModelFallback,
  thinking,
  availableThinkingLevels,
  onSetModel,
  onSetThinking,
  onBack,
  onOpenModels,
  onOpenThinking,
}: ComposerModelSettingsMenuPanelProps) {
  const { t } = useI18n();
  const c = t.commands;
  const { panelRef, changeView } = useCommandViewFocus(view);
  const loadingVisible = useDelayedVisibility(modelsStatus === "loading");
  const actionDisabled = !isOnline || pendingAction !== null;
  const currentModelLabel = currentModel
    ? modelLabel(currentModel)
    : currentModelFallback || c.currentModelUnavailable;

  if (view === "models") {
    return <div ref={panelRef} className="pwa-command-menu-panel" role="group" aria-label={c.changeModel}>
      <Menu.Item className="pwa-command-back" data-command-view="settings" leftSection={<ArrowLeft size={16} />} closeMenuOnClick={false} onClick={() => changeView("models", onBack)}>{t.common.back}</Menu.Item>
      <Menu.Label className="pwa-command-menu-heading">{c.changeModel}</Menu.Label>
      {loadingVisible ? <p className="pwa-command-empty pwa-operation-list-status" role="status"><LoaderCircle className="pwa-spin" size={16} aria-hidden="true" />{t.operationFeedback.modelsLoading}</p> : null}
      {modelsStatus === "error" && !loadingVisible ? <><p className="pwa-command-empty" role="status">{t.operationFeedback.modelsError}</p><Menu.Item className="pwa-command-row" leftSection={<RefreshCw size={16} />} closeMenuOnClick={false} disabled={actionDisabled || !onRetryModels} onClick={onRetryModels}>{t.common.retry}</Menu.Item></> : null}
      {models.length ? models.map((model) => {
        const selected = isCurrentModel(model, currentModel);
        return <Menu.Item className="pwa-command-row pwa-command-choice" data-selected={selected || undefined} key={`${model.provider}:${model.id}`} disabled={actionDisabled} leftSection={<Cpu size={16} />} rightSection={selected ? <Check className="pwa-command-check" size={16} aria-label={c.currentModel} /> : null} onClick={() => onSetModel(model)}>
          <span className="pwa-command-copy"><span>{modelLabel(model)}</span><small>{model.id}</small></span>
        </Menu.Item>;
      }) : modelsStatus === "success" && !loadingVisible ? <p className="pwa-command-empty">{c.noModels}</p> : null}
      {modelsHasMore ? <Menu.Item className="pwa-command-row" closeMenuOnClick={false} disabled={actionDisabled || modelsStatus === "loading" || !onMoreModels} onClick={onMoreModels}>{c.moreModels}</Menu.Item> : null}
    </div>;
  }

  if (view === "thinking") {
    const levels = availableThinkingLevels === undefined ? COMPOSER_THINKING_LEVELS : availableThinkingLevels;
    return <div ref={panelRef} className="pwa-command-menu-panel" role="group" aria-label={c.thinkingLevel}>
      <Menu.Item className="pwa-command-back" data-command-view="settings" leftSection={<ArrowLeft size={16} />} closeMenuOnClick={false} onClick={() => changeView("thinking", onBack)}>{t.common.back}</Menu.Item>
      <Menu.Label className="pwa-command-menu-heading">{c.thinkingLevel}</Menu.Label>
      {levels?.length ? levels.map((level) => {
        const selected = thinking === level;
        return <Menu.Item className="pwa-command-row pwa-command-choice" data-selected={selected || undefined} key={level} disabled={actionDisabled} leftSection={<Gauge size={16} />} rightSection={selected ? <Check className="pwa-command-check" size={16} aria-label={c.currentThinkingLevel} /> : null} onClick={() => onSetThinking(level)}>
          <span className="pwa-command-copy"><span>{level}</span></span>
        </Menu.Item>;
      }) : <p className="pwa-command-empty" role="status">{levels === null ? c.thinkingLevelsUnconfirmed : c.noThinkingLevels}</p>}
    </div>;
  }

  return <div ref={panelRef} className="pwa-command-menu-panel" role="group" aria-label={c.modelSettings}>
    <Menu.Item className="pwa-command-row" data-command-view="models" disabled={actionDisabled} leftSection={<Cpu size={16} />} rightSection={<ChevronRight className="pwa-command-chevron" size={16} />} closeMenuOnClick={false} onClick={() => changeView("settings", onOpenModels)}>
      <span className="pwa-command-copy"><span>{c.changeModel}</span><small>{currentModelLabel}</small></span>
    </Menu.Item>
    <Menu.Item className="pwa-command-row" data-command-view="thinking" disabled={actionDisabled} leftSection={<Gauge size={16} />} rightSection={<ChevronRight className="pwa-command-chevron" size={16} />} closeMenuOnClick={false} onClick={() => changeView("settings", onOpenThinking)}>
      <span className="pwa-command-copy"><span>{c.thinkingLevel}</span><small>{thinking === null ? c.thinkingLevelsUnconfirmed : c.thinkingLevelValue(thinking)}</small></span>
    </Menu.Item>
  </div>;
}

export function ComposerModelSettingsMenu({ opened, ...props }: ComposerModelSettingsMenuProps) {
  const [view, setView] = useState<ComposerModelSettingsView>("settings");
  const [wasOpened, setWasOpened] = useState(opened);
  // 关闭即回到设置根；每次打开都从根开始，快速重开也不会停留在子视图。
  if (wasOpened !== opened) {
    setWasOpened(opened);
    setView("settings");
  }

  return <ComposerModelSettingsMenuPanel
    {...props}
    view={view}
    onBack={() => setView("settings")}
    onOpenModels={() => setView("models")}
    onOpenThinking={() => setView("thinking")}
  />;
}
