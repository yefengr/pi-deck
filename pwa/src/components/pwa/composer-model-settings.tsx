import { useContext, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, Check, ChevronDown, Cpu, Layers, LoaderCircle, RefreshCw } from "lucide-react";
import type { ProjectModelChoice } from "@pi-deck/protocol/control";
import { MODEL_LIST_LIMIT } from "@pi-deck/protocol/session";
import type { ThinkingLevel, WireModel } from "@/lib/pi-deck/types";
import { useI18n } from "@/lib/i18n";
import type { ComposerCommandAction, ModelListStatus } from "./composer-command-menu";
import { ComposerModelDial } from "./composer-model-dial";
import { ComposerPanelFrozenContext, focusComposerPanelItem } from "./composer-inline-panel";
import { ComposerPanelItem } from "./composer-menu-state";
import { ProviderChoices, useProviderGroups, type ProviderContext } from "./composer-provider-groups";
import { useDelayedVisibility } from "./use-delayed-visibility";
import { useToast } from "./pwa-operation-notifications";
import "./composer-model-settings.css";

export type ComposerModelSettingsView = "settings" | "models" | "groups";
export type ComposerModelSettingsMenuPanelProps = {
  view: ComposerModelSettingsView;
  isOnline: boolean;
  pendingAction: ComposerCommandAction | null;
  configuration?: import('@/lib/pwa/online-configuration').OnlineView;
  configurationHeld?: boolean;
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
  onProvider?: (page: import("@/provider-manager").Page) => void;
  onOpenModels: () => void;
};

const modelName = (model: WireModel) => model.name.trim() || model.id;
const sameModel = (a: { provider: string; id: string } | null, b: { provider: string; id: string }) => a?.provider === b.provider && a.id === b.id;

function useModelViewFocus(view: ComposerModelSettingsView, frozen: boolean) {
  const panelRef = useRef<HTMLDivElement>(null);
  const focusWanted = useRef(false);
  const previousView = useRef(view);
  const changeView = (callback: () => void) => {
    focusWanted.current = !!panelRef.current?.contains(document.activeElement);
    callback();
  };
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel || frozen || previousView.current === view) return;
    previousView.current = view;
    if (!focusWanted.current) return;
    focusWanted.current = false;
    const action = panel.querySelector<HTMLElement>(`[data-command-view="${view}"]:not(:disabled)`)
      ?? panel.querySelector<HTMLElement>("[data-composer-panel-item]:not(:disabled):not([inert] *)") ?? panel;
    const scroll = action.closest<HTMLElement>(".pwa-composer-inline-panel-scroll");
    if (scroll) focusComposerPanelItem(scroll, action);
    else action.focus({ preventScroll: true });
  }, [view, frozen]);
  return { panelRef, changeView };
}

function useDefaultStar({ providerContext, currentModel, thinking }: ComposerModelSettingsMenuPanelProps, groups: ReturnType<typeof useProviderGroups>, frozen: boolean) {
  const toast = useToast();
  const { locale } = useI18n();
  const [pending, setPending] = useState(false);
  const { data, group, current, stale, routeInfo, confirmDefault } = groups;
  const save = providerContext?.saveDefault;
  if (!save || !data || !currentModel || thinking === null || providerContext.invalidDefault || stale) return undefined;
  if (currentModel.provider === "pm" && (!current || routeInfo(group, currentModel).unavailable)) return undefined;
  const choice: ProjectModelChoice = { groupId: current ?? null, provider: currentModel.provider, modelId: currentModel.id, thinkingLevel: thinking };
  const matches = (stored: ProjectModelChoice | undefined) => stored?.groupId === choice.groupId && stored.provider === choice.provider && stored.modelId === choice.modelId && stored.thinkingLevel === choice.thinkingLevel;
  const saved = matches(data.projectDefault) && !matches(providerContext.unavailableDefault);
  return { saved, pending, activate: () => {
    if (frozen || pending) return;
    if (saved) {
      toast?.notify(locale === "en" ? "This selection is already the project default." : "当前组合已是项目默认", { kind: "info", sessionScoped: true });
      return;
    }
    setPending(true);
    void save(choice, data.revision).then(() => confirmDefault(choice), () => { /* 保存结果由上层提示。 */ }).finally(() => setPending(false));
  } };
}

type ModelOptionsProps = Pick<ComposerModelSettingsMenuPanelProps, "models" | "modelsStatus" | "modelsHasMore" | "onMoreModels" | "onRetryModels" | "currentModel" | "onSetModel"> & {
  groups: ReturnType<typeof useProviderGroups>;
  disabled: boolean;
  invalid?: ProjectModelChoice;
  onBack: () => void;
};

// 分页可能带来新重名项；仅给当前目录里需要消歧的模型补来源。
function modelSources(models: WireModel[]) {
  const names = new Map<string, Map<string, number>>();
  for (const model of models) {
    const name = modelName(model);
    const providers = names.get(name) ?? new Map<string, number>();
    providers.set(model.provider, (providers.get(model.provider) ?? 0) + 1);
    names.set(name, providers);
  }
  return (model: WireModel) => {
    const providers = names.get(modelName(model))!;
    if (providers.get(model.provider)! > 1) return providers.size > 1 ? `${model.provider} · ${model.id}` : model.id;
    return providers.size > 1 ? model.provider : undefined;
  };
}

function ModelOptions({ models, modelsStatus = "success", modelsHasMore, onMoreModels, onRetryModels, currentModel, onSetModel, groups, invalid, disabled, onBack }: ModelOptionsProps) {
  const { locale, t } = useI18n();
  const frozen = useContext(ComposerPanelFrozenContext);
  const loading = useDelayedVisibility(modelsStatus === "loading");
  const [lastLoading, setLastLoading] = useState(loading);
  if (!frozen && lastLoading !== loading) setLastLoading(loading);
  const loadingVisible = frozen ? lastLoading : loading;
  const sameGroup = invalid?.groupId === (groups.current ?? null);
  const invalidText = locale === "en" ? "Default model unavailable" : "默认模型不可用";
  const needsConfirmation = (model: WireModel) => sameGroup && invalid?.provider === model.provider && invalid.modelId === model.id;
  const missingDefault = invalid && (sameGroup || !groups.data?.groups.some(group => group.id === invalid.groupId)) && !models.some(needsConfirmation);
  const distinguish = modelSources(models);
  // 在线目录达到 Host 上限时可能还有未返回的模型，不能将页内数量当总数。
  const countKnown = modelsStatus === "success" && (modelsHasMore === false || (modelsHasMore === undefined && models.length < MODEL_LIST_LIMIT));
  return <div className="pwa-composer-model-options" role="group" aria-label={t.commands.changeModel}>
    <div className="pwa-command-subview-header pwa-composer-model-header">
      <ComposerPanelItem className="pwa-command-back" data-command-view="models" leftSection={<ArrowLeft size={16} />} onClick={onBack}>{t.common.back}</ComposerPanelItem>
      <strong>{locale === "en" ? "Choose model" : "选择模型"}</strong>
      {countKnown && <small>{locale === "en" ? models.length : `${models.length} 个`}</small>}
    </div>
    {loadingVisible && <p className="pwa-command-empty pwa-operation-list-status" role="status"><LoaderCircle className="pwa-spin" size={16} aria-hidden="true" />{t.operationFeedback.modelsLoading}</p>}
    {modelsStatus === "error" && !loadingVisible && <><p className="pwa-command-empty" role="status">{t.operationFeedback.modelsError}</p><ComposerPanelItem className="pwa-command-row" leftSection={<RefreshCw size={16} />} disabled={disabled || !onRetryModels} onClick={onRetryModels}>{t.common.retry}</ComposerPanelItem></>}
    {missingDefault && <ComposerPanelItem className="pwa-command-row pwa-command-choice" disabled aria-pressed="true" leftSection={<Cpu size={16} />}>
      <span className="pwa-command-copy"><span>{invalid.modelId}</span><small>{invalidText}</small></span>
    </ComposerPanelItem>}
    {models.map((model) => {
      const replacesDefault = needsConfirmation(model);
      const selected = sameModel(currentModel, model);
      const managed = model.provider === "pm";
      const source = managed && groups.data ? groups.routeInfo(groups.group, model) : undefined;
      const identity = `${model.provider} · ${model.id}`;
      const reason = replacesDefault ? invalidText : undefined;
      const qualifier = distinguish(model);
      const details = [qualifier, (source?.unavailable || replacesDefault) && source?.text, reason].filter(Boolean).join(" · ");
      const fullSource = [source?.text, (!source || qualifier) && identity, reason].filter(Boolean).join(" · ");
      return <ComposerPanelItem className="pwa-command-row pwa-command-choice" data-selected={selected || undefined} aria-pressed={selected}
        title={`${modelName(model)} · ${identity}`} aria-label={`${modelName(model)} ${fullSource}`}
        key={`${model.provider}:${model.id}`} disabled={disabled || source?.unavailable || (replacesDefault && managed && !source)} leftSection={<Cpu size={16} />}
        rightSection={selected ? <Check className="pwa-command-check" size={16} aria-label={t.commands.currentModel} /> : null} onClick={() => onSetModel(model)}>
        <span className="pwa-command-copy"><span>{modelName(model)}</span>{details && <small>{details}</small>}</span>
      </ComposerPanelItem>;
    })}
    {!models.length && !missingDefault && modelsStatus === "success" && !loadingVisible && <p className="pwa-command-empty">{t.commands.noModels}</p>}
    {modelsHasMore && onMoreModels && <ComposerPanelItem className="pwa-command-row" disabled={disabled || modelsStatus === "loading" || !onMoreModels} onClick={onMoreModels}>{t.commands.moreModels}</ComposerPanelItem>}
  </div>;
}

export function ComposerModelSettingsMenuPanel(props: ComposerModelSettingsMenuPanelProps) {
  const { view, isOnline, pendingAction, currentModel, currentModelFallback, thinking, availableThinkingLevels, onSetModel, onSetThinking,
    onBack, onProvider, providerContext, working, onOpenGroups, onApplied, onOpenModels } = props;
  const { locale, t } = useI18n();
  const c = t.commands;
  const frozen = useContext(ComposerPanelFrozenContext);
  const { panelRef, changeView } = useModelViewFocus(view, frozen);
  const disabled = !isOnline || pendingAction !== null || !!props.configuration?.grouping || !!props.configurationHeld;
  const shown = props.configuration?.preview?.model ?? currentModel;
  const invalid = providerContext?.invalidDefault;
  const groups = useProviderGroups(providerContext, currentModel, frozen);
  const confirmedStar = useDefaultStar(props, groups, frozen);
  const star = props.configuration?.changing || props.configuration?.unverified ? undefined : confirmedStar;
  const manage = onProvider && <ComposerPanelItem className="pwa-composer-manage" onClick={() => onProvider("groups")}>{locale === "en" ? "Manage" : "管理"}</ComposerPanelItem>;
  if (view === "groups" && providerContext && onApplied) return <div ref={panelRef} tabIndex={-1} className="pwa-command-menu-panel" role="group" aria-label={groups.title}>
    <div className="pwa-command-subview-header pwa-composer-model-header"><ComposerPanelItem className="pwa-command-back" data-command-view="groups" leftSection={<ArrowLeft size={16} />} onClick={() => changeView(onBack)}>{t.common.back}</ComposerPanelItem><strong>{groups.title}</strong>{manage}</div>
    <ProviderChoices groups={groups} model={currentModel} disabled={disabled || !!working} select={providerContext.select} chooseModel={() => changeView(onOpenModels)} done={onApplied} />
  </div>;
  if (view === "models") return <div ref={panelRef} tabIndex={-1} className="pwa-command-menu-panel pwa-composer-model-settings" role="group" aria-label={c.modelSettings}>
    <ModelOptions {...props} modelsHasMore={props.configuration ? props.configuration.truncated : props.modelsHasMore} disabled={disabled} invalid={invalid} groups={groups}
      onBack={() => changeView(onBack)} onSetModel={model => changeView(() => onSetModel(model))} />
  </div>;
  const label = invalid ? currentModelFallback || invalid.modelId : shown ? modelName(shown) : currentModelFallback || c.currentModelUnavailable;
  return <div ref={panelRef} tabIndex={-1} className="pwa-command-menu-panel pwa-composer-model-settings" role="group" aria-label={c.modelSettings}>
    {(onOpenGroups || manage) && <div className="pwa-composer-model-header">
      {onOpenGroups && <ComposerPanelItem className="pwa-composer-group-trigger" aria-label={`${groups.title} · ${groups.name}`} onClick={() => changeView(onOpenGroups)}>
        <Layers size={16} aria-hidden="true" /><span>{groups.name}</span><ChevronDown size={16} aria-hidden="true" />
      </ComposerPanelItem>}
      {manage}
    </div>}
    <ComposerModelDial key={shown ? `${shown.provider}:${shown.id}` : label} modelName={label}
      levels={pendingAction === "model_set" ? null : availableThinkingLevels} thinking={thinking} disabled={disabled} invalid={!!invalid}
      adjusting={isOnline && pendingAction === 'thinking_set'} onToggle={() => changeView(onOpenModels)} onSetThinking={onSetThinking} star={star} />
  </div>;
}
