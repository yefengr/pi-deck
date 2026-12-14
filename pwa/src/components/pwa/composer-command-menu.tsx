import { useContext, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, Check, ChevronRight, Cpu, FilePlus2, FileText, Gauge, LoaderCircle, Minimize2, Pencil, Puzzle, RefreshCw, Sparkles } from "lucide-react";
import type { WireCommand } from "@pi-deck/protocol/session";
import type { ThinkingLevel, WireModel } from "@/lib/pi-deck/types";
import { useI18n } from "@/lib/i18n";
import { NO_SLASH_COMMANDS, SESSION_NAME_COMMAND, SESSION_RELOAD_COMMAND } from "@/lib/pwa/composer-slash-commands";
import type { OperationAction } from "@/lib/pwa/operation-feedback";
import { useDelayedVisibility } from "./use-delayed-visibility";
import { ComposerPanelItem } from "./composer-menu-state";
import { ComposerPanelFrozenContext, focusComposerPanelItem } from "./composer-inline-panel";
import { ProviderChoices, useProviderGroups, type ProviderContext } from './composer-provider-groups';
import "./operation-feedback.css";

export type ModelListStatus = "idle" | "loading" | "success" | "error";
export type ComposerCommandAction = OperationAction;
export const COMPOSER_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly ThinkingLevel[];

export type ComposerCommandMenuPanelProps = {
  isOnline: boolean;
  isWorking: boolean;
  pendingAction: ComposerCommandAction | null;
  commands?: readonly WireCommand[];
  truncated?: boolean;
  hideBuiltins?: boolean;
  showSessionNameCommand?: boolean;
  commandsStatus?: ModelListStatus;
  onRetryCommands?: () => void;
  prefix?: string;
  canInsert?: boolean;
  onSelect?: (name: string) => void;
  onNewSession: () => void;
  onCompactSession: () => void;
  onReloadSession?: () => void;
};
export type ComposerCommandMenuProps = ComposerCommandMenuPanelProps;

export function ComposerCommandMenuPanel({
  isOnline, isWorking, pendingAction, commands = NO_SLASH_COMMANDS, truncated = false, hideBuiltins = false, showSessionNameCommand = false,
  commandsStatus = "success", onRetryCommands, prefix = "", canInsert = false, onSelect, onNewSession, onCompactSession, onReloadSession,
}: ComposerCommandMenuPanelProps) {
  const { t } = useI18n();
  const c = t.commands;
  const disabled = !isOnline || pendingAction !== null || isWorking;
  const match = prefix.toLowerCase();
  const showNew = !hideBuiltins && "new".startsWith(match);
  const showCompact = !hideBuiltins && "compact".startsWith(match);
  const showName = showSessionNameCommand && SESSION_NAME_COMMAND.startsWith(match);
  const showReload = !hideBuiltins && isOnline && onReloadSession && SESSION_RELOAD_COMMAND.startsWith(match);
  const loading = commandsStatus === "idle" || commandsStatus === "loading";
  const matching = commands.filter(({ name }) => name !== SESSION_NAME_COMMAND && name !== SESSION_RELOAD_COMMAND && name.toLowerCase().startsWith(match));
  const groups = [
    { label: c.skills, items: matching.filter(({ source }) => source === "skill"), Icon: Sparkles },
    { label: c.promptTemplates, items: matching.filter(({ source }) => source === "prompt"), Icon: FileText },
    { label: c.extensions, items: matching.filter(({ source }) => source === "extension"), Icon: Puzzle },
  ];
  return <div className="pwa-command-menu-panel">
    {showNew || showCompact || showName || showReload ? <div role="group" aria-label={c.builtIn}>
      <div className="pwa-command-menu-heading">{c.builtIn}</div>
      {showNew ? <ComposerPanelItem className="pwa-command-row" disabled={disabled} leftSection={<FilePlus2 size={16} />} onClick={onNewSession}>
        <span className="pwa-command-copy"><code>/new</code><small>{c.newSession}</small></span>
      </ComposerPanelItem> : null}
      {showCompact ? <ComposerPanelItem className="pwa-command-row" disabled={disabled} leftSection={<Minimize2 size={16} />} onClick={onCompactSession}>
        <span className="pwa-command-copy"><code>/compact</code><small>{c.compactContext}</small></span>
      </ComposerPanelItem> : null}
      {showReload ? <ComposerPanelItem className="pwa-command-row" disabled={disabled} leftSection={<RefreshCw size={16} />} onClick={onReloadSession}>
        <span className="pwa-command-copy"><code>/{SESSION_RELOAD_COMMAND}</code><small>{c.reloadSession}</small></span>
      </ComposerPanelItem> : null}
      {showName ? <ComposerPanelItem className="pwa-command-row" disabled={!isOnline || pendingAction === "session_reload" || !canInsert || !onSelect} leftSection={<Pencil size={16} />} onClick={() => onSelect?.(SESSION_NAME_COMMAND)}>
        <span className="pwa-command-copy"><code>/name</code><small>{t.chat.renameSession}</small></span>
      </ComposerPanelItem> : null}
    </div> : null}
    {groups.map(({ label, items, Icon }) => items.length ? <div key={label} role="group" aria-label={label}>
      <div className="pwa-command-menu-heading">{label}</div>
      {items.map(({ name }) => <ComposerPanelItem key={name} className="pwa-command-row" disabled={!isOnline || !canInsert || !onSelect} leftSection={<Icon size={16} />} onClick={() => onSelect?.(name)}>
        <span className="pwa-command-copy"><code title={`/${name}`}>/{name}</code></span>
      </ComposerPanelItem>)}
    </div> : null)}
    {loading ? <p className="pwa-command-empty pwa-operation-list-status" role="status"><LoaderCircle className="pwa-spin" size={16} aria-hidden="true" />{c.loading}</p> : null}
    {commandsStatus === "error" ? <><p className="pwa-command-empty" role="status">{c.loadError}</p><ComposerPanelItem className="pwa-command-row" leftSection={<RefreshCw size={16} />} disabled={!isOnline || !onRetryCommands} onClick={onRetryCommands}>{t.common.retry}</ComposerPanelItem></> : null}
    {commandsStatus === "success" && !showNew && !showCompact && !showName && !showReload && groups.every(({ items }) => !items.length) ? <p className="pwa-command-empty" role="status">{prefix ? c.noMatches : c.empty}</p> : null}
    {truncated ? <p className="pwa-command-empty">{c.truncated}</p> : null}
  </div>;
}

export function ComposerCommandMenu(props: ComposerCommandMenuProps) {
  return <ComposerCommandMenuPanel {...props} />;
}

export type ComposerModelSettingsView = "settings" | "models" | "thinking" | "groups";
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
  providerContext?: ProviderContext;
  onOpenGroups?: () => void;
  onApplied?: () => void;
  working?: boolean;
  onProvider?:(page:import("@/provider-manager").Page)=>void;
  onOpenModels: () => void;
  onOpenThinking: () => void;
};
export type ComposerModelSettingsMenuProps = Omit<ComposerModelSettingsMenuPanelProps, "view" | "onBack" | "onOpenModels" | "onOpenThinking"> & { opened: boolean };
const modelLabel = (model: WireModel) => `${model.provider} / ${model.name}`;

function useCommandViewFocus(view: ComposerModelSettingsView) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const focusTargetRef = useRef<ComposerModelSettingsView | null>(null);
  const hadFocus = useRef(false);
  const previousView = useRef(view);
  const changeView = (target: ComposerModelSettingsView, callback: () => void) => {
    focusTargetRef.current = panelRef.current?.contains(document.activeElement) ? target : null;
    callback();
  };
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const scroll = panel?.closest<HTMLElement>(".pwa-composer-inline-panel-scroll");
    if (!panel) return;
    if (previousView.current !== view) { if (scroll) scroll.scrollTop = 0; previousView.current = view; }
    const target = focusTargetRef.current;
    focusTargetRef.current = null;
    const preferred = target ? panel.querySelector<HTMLButtonElement>(`[data-command-view="${target}"]`) : null;
    const fallback = panel.querySelector<HTMLButtonElement>("[data-composer-panel-item]:not(:disabled)");
    const lost = hadFocus.current && document.activeElement === document.body;
    const next = target ? preferred && !preferred.disabled ? preferred : fallback ?? panel : lost ? fallback ?? panel : null;
    if (next && scroll) focusComposerPanelItem(scroll, next);
    else next?.focus({ preventScroll: true });
    hadFocus.current = panel.contains(document.activeElement);
  });
  return { panelRef, changeView };
}

export function ComposerModelSettingsMenuPanel({
  view, isOnline, pendingAction, models, modelsStatus = "success", modelsHasMore = false, onMoreModels, onRetryModels,
  currentModel, currentModelFallback, thinking, availableThinkingLevels, onSetModel, onSetThinking, onBack, onProvider, providerContext, working, onOpenGroups, onApplied, onOpenModels, onOpenThinking,
}: ComposerModelSettingsMenuPanelProps) {
  const { t } = useI18n();
  const c = t.commands;
  const { panelRef, changeView } = useCommandViewFocus(view);
  const frozen = useContext(ComposerPanelFrozenContext);
  const loading = useDelayedVisibility(modelsStatus === "loading");
  const [lastLoading, setLastLoading] = useState(loading);
  if (!frozen && lastLoading !== loading) setLastLoading(loading);
  const loadingVisible = frozen ? lastLoading : loading;
  const actionDisabled = !isOnline || pendingAction !== null;
  const currentModelLabel = currentModel ? modelLabel(currentModel) : currentModelFallback || c.currentModelUnavailable;
  const groups = useProviderGroups(providerContext, currentModel, frozen);
  const { locale } = useI18n();
  const manage = onProvider && <ComposerPanelItem className="pm-manage" onClick={() => onProvider('groups')}>{locale === 'en' ? 'Manage' : '管理'}</ComposerPanelItem>;
  if (view === 'groups' && providerContext && onApplied) return <div ref={panelRef} className="pwa-command-menu-panel" role="group" aria-label={groups.title}>
    <div className="pwa-command-subview-header"><ComposerPanelItem className="pwa-command-back" leftSection={<ArrowLeft size={16}/>} onClick={() => changeView('groups', onBack)}>{t.common.back}</ComposerPanelItem><strong>{groups.title}</strong>{manage}</div>
    <ProviderChoices groups={groups} model={currentModel} disabled={actionDisabled || !!working} select={providerContext.select} chooseModel={() => changeView('settings', onOpenModels)} done={onApplied}/>
  </div>;
  if (view === "models") return <div ref={panelRef} className="pwa-command-menu-panel pwa-composer-model-options" role="group" aria-label={c.changeModel}>
    <div className="pwa-command-subview-header">
      <ComposerPanelItem className="pwa-command-back" data-command-view="settings" leftSection={<ArrowLeft size={16} />} onClick={() => changeView("models", onBack)}>{t.common.back}</ComposerPanelItem>
      <div className="pwa-command-menu-heading">{c.changeModel}</div>
    </div>
    {loadingVisible ? <p className="pwa-command-empty pwa-operation-list-status" role="status"><LoaderCircle className="pwa-spin" size={16} aria-hidden="true" />{t.operationFeedback.modelsLoading}</p> : null}
    {modelsStatus === "error" && !loadingVisible ? <><p className="pwa-command-empty" role="status">{t.operationFeedback.modelsError}</p><ComposerPanelItem className="pwa-command-row" leftSection={<RefreshCw size={16} />} disabled={actionDisabled || !onRetryModels} onClick={onRetryModels}>{t.common.retry}</ComposerPanelItem></> : null}
    {models.length ? models.map((model) => {
      const selected = currentModel?.provider === model.provider && currentModel.id === model.id;
      return <ComposerPanelItem className="pwa-command-row pwa-command-choice" data-selected={selected || undefined} aria-pressed={selected} key={`${model.provider}:${model.id}`} disabled={actionDisabled} leftSection={<Cpu size={16} />} rightSection={selected ? <Check className="pwa-command-check" size={16} aria-label={c.currentModel} /> : null} onClick={() => onSetModel(model)}>
        <span className="pwa-command-copy"><span>{model.name.trim() || model.id}</span><small>{model.provider} · {model.provider === 'pm' && groups.group ? groups.channel(groups.group, model) : model.id}</small></span>
      </ComposerPanelItem>;
    }) : modelsStatus === "success" && !loadingVisible ? <p className="pwa-command-empty">{c.noModels}</p> : null}
    {modelsHasMore ? <ComposerPanelItem className="pwa-command-row" disabled={actionDisabled || modelsStatus === "loading" || !onMoreModels} onClick={onMoreModels}>{c.moreModels}</ComposerPanelItem> : null}
  </div>;
  if (view === "thinking") {
    const levels = availableThinkingLevels === undefined ? COMPOSER_THINKING_LEVELS : availableThinkingLevels;
    return <div ref={panelRef} className="pwa-command-menu-panel" role="group" aria-label={c.thinkingLevel}>
      <div className="pwa-command-subview-header">
        <ComposerPanelItem className="pwa-command-back" data-command-view="settings" leftSection={<ArrowLeft size={16} />} onClick={() => changeView("thinking", onBack)}>{t.common.back}</ComposerPanelItem>
        <div className="pwa-command-menu-heading">{c.thinkingLevel}</div>
      </div>
      {levels?.length ? levels.map((level) => {
        const selected = thinking === level;
        return <ComposerPanelItem className="pwa-command-row pwa-command-choice" data-selected={selected || undefined} aria-pressed={selected} key={level} disabled={actionDisabled} leftSection={<Gauge size={16} />} rightSection={selected ? <Check className="pwa-command-check" size={16} aria-label={c.currentThinkingLevel} /> : null} onClick={() => onSetThinking(level)}>
          <span className="pwa-command-copy"><span>{level}</span></span>
        </ComposerPanelItem>;
      }) : <p className="pwa-command-empty" role="status">{levels === null ? c.thinkingLevelsUnconfirmed : c.noThinkingLevels}</p>}
    </div>;
  }
  return <div ref={panelRef} tabIndex={-1} className="pwa-command-menu-panel" role="group" aria-label={c.modelSettings}>
    {onProvider && <div className="pm-heading"><strong>{c.modelSettings}</strong>{manage}</div>}
    {onOpenGroups && <ComposerPanelItem className="pwa-command-row" data-command-view="groups" onClick={() => changeView('settings', onOpenGroups)}>{groups.trigger}</ComposerPanelItem>}
    <ComposerPanelItem className="pwa-command-row" data-command-view="models" disabled={actionDisabled} leftSection={<Cpu size={16} />} rightSection={<ChevronRight className="pwa-command-chevron" size={16} />} onClick={() => changeView("settings", onOpenModels)}>
      <span className="pwa-command-copy"><span>{c.changeModel}</span><small>{currentModelLabel}</small></span>
    </ComposerPanelItem>
    <ComposerPanelItem className="pwa-command-row" data-command-view="thinking" disabled={actionDisabled} leftSection={<Gauge size={16} />} rightSection={<ChevronRight className="pwa-command-chevron" size={16} />} onClick={() => changeView("settings", onOpenThinking)}>
      <span className="pwa-command-copy"><span>{c.thinkingLevel}</span><small>{thinking === null ? c.thinkingLevelsUnconfirmed : c.thinkingLevelValue(thinking)}</small></span>
    </ComposerPanelItem>
  </div>;
}

export function ComposerModelSettingsMenu({ opened, ...props }: ComposerModelSettingsMenuProps) {
  const [view, setView] = useState<ComposerModelSettingsView>("settings");
  const [wasOpened, setWasOpened] = useState(opened);
  // 退场仍保留子视图；只在下一次展开时回到根视图。
  if (wasOpened !== opened) { setWasOpened(opened); if (opened) setView("settings"); }
  return <ComposerModelSettingsMenuPanel {...props} view={view} onBack={() => setView("settings")} onOpenModels={() => setView("models")} onOpenThinking={() => setView("thinking")} />;
}
