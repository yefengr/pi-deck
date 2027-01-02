import { PROTOCOL_VERSION as WIRE_SESSION_VERSION } from "@pi-air/protocol/session";
import { ProviderManager } from "@/provider-manager";
import { channelLabel, useProviderControls } from "./use-provider-controls";
import { useProviderQuotaSource } from "./provider-quota";
import { ConfigurationSends } from '@/lib/pwa/configuration-sends';
import { watchDraftIdentityRemoval } from '@/lib/pwa/draft-storage';
import { OnlineConfiguration, type OnlineView } from '@/lib/pwa/online-configuration';
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { MessageComposer, ReadOnlyComposer } from "@/components/pwa/message-composer";
import { MinimalSessionControls, type PingState } from "./minimal-session-controls";
import { NewSessionWorkspace, TargetSelectionTray, type NewSessionTarget } from "./new-session-workspace";
import { useWorkspaceComputers } from "./use-workspace-computers";
import { useSessionWindow } from "@/lib/pwa/use-session-window";
import { useUnifiedSessions } from "@/lib/pwa/use-unified-sessions";
import { workspaceSessionKey } from "@/lib/pwa/active-selection-keys";
import { submitInBackground, useResumeSends, type ResumeSend } from "@/lib/pwa/use-resume-sends";
import { useSessionLauncher, type SessionControlErrorCode } from "@/lib/pwa/use-session-launcher";
import { previewKey, storePreview, useProjectLaunchCatalog } from "@/lib/pwa/use-project-launch-catalog";
import { draftChoice, modelInGroup, savedPreview, switchLevel, type DraftPreset } from '@/lib/pwa/project-model-choice';
import { workspaceReadOnly, type UnifiedSession } from "@/lib/pwa/unified-sessions";
import { SessionWorktreeContext, WorktreeSourceLink } from "./session-worktree-context";
import { WorktreeManagement } from "./worktree-management";
import { useManagedHistory } from "@/lib/pwa/session-worktree-history";
import { useHistoryCache, useOfflineHistorySlots } from "@/lib/pwa/use-history-cache";
import type { ManagedHistoryView } from "@/lib/pwa/read-worktree-history";
import type { SlotSummary } from "@pi-air/protocol/control";
import { DEFAULT_CONTROL_TIMEOUT_MS, type ControlClient } from "@/lib/control/control-client";
import { WorkspaceTransition } from "@/lib/pwa/workspace-transition";
import { migrateProvisionalDraft } from "@/lib/pwa/session-draft-handoff";
import type { PendingSessionAction, SubmittedCommandDraft } from "@/lib/pwa/operation-feedback";
import { parseCompactCommand, parseSessionNameCommand, parseSessionReloadCommand } from "@/lib/pwa/composer-slash-commands";
import { useSessionActions } from "@/lib/pwa/use-session-actions";
import { useAgentRetry } from "@/lib/pwa/use-agent-retry";
import { blockingSessionAction, compactionTerminalKind, OPERATION_CONFIRMATION_TIMEOUT_MS, operationHint, reloadBlocksChat, stopHasEnded, withdrawBlocksChat, type CompactionActivity, type CompactionNotice, type OperationHint } from "@/lib/pwa/operation-feedback";
import { canRestoreWithdrawDraft, matchesMessageWithdrawReply, withWithdrawPreviews, type MessageWithdrawTarget } from "@/lib/pwa/message-withdraw";
import type { ModelListStatus } from "./composer-command-menu";
import { RenamePairingDialog } from "@/components/pwa/rename-pairing-dialog";
import { RenameSessionDialog } from "./rename-session-dialog";
import { ConfirmActionDialog } from "@/components/pwa/confirm-action-dialog";
import { COMPOSER_THINKING_LEVELS } from "@/components/pwa/composer-command-menu";
import { MessageList } from "@/components/pwa/message-list";
import { PublishedFilesProvider } from "./published-files-context";
import { ToolDetailsProvider } from "./tool-details-context";
import { SessionStatusController } from "@/lib/pwa/session-status";
import { readTimelinePreview, type TimelinePreview } from "@/lib/pwa/timeline-reading-window";
import { ToolDetailsController } from "@/lib/pwa/tool-details";
import { PersistentToolDetailsCache } from "@/lib/pwa/tool-details-cache";
import { useSessionFiles } from "./use-session-files";
import { MediaContext } from "./media-delivery";
import { useMediaAccess } from "./use-media-access";
import { mediaSlotState, type MediaProof } from "@/lib/pwa/media-access";
import { isQueuedMessage, QueuedMessagesPanel } from "@/components/pwa/queued-messages-panel";
import { useQueuedRestore } from "@/components/pwa/use-queued-restore";
import { describeStartupFailure, StartupErrorView, StartupLoading, type StartupError } from "@/components/pwa/pwa-startup";
import { PairingDialog } from "@/components/pwa/pairing-dialog";
import { PwaMessageActions, PwaStatusError } from "@/components/pwa/pwa-app-actions";
import { CONNECTION_HINT_TIMING, connectionHint, type ConnectionHintStage, type ConnectionIssueKind } from "@/lib/pwa/connection-hint";
import { focusedElement, runConfirmAction, useConfirmationOverlay, type ConfirmActionRequest } from "@/components/pwa/pwa-confirm-actions";
import { SettingsPage } from "@/components/pwa/settings-page";
import { reloadWorkspace, useSettingsRoute } from "@/lib/pwa/settings-route";
import { cwdName, displayDevice, type ConnectionViewState, type NavigationSwitchTarget, type WorkspaceNavigationProps } from "@/components/pwa/workspace-view";
import { sessionLocation } from "@/components/pwa/session-location";
import { useSwitchOutFade } from "@/components/pwa/use-switch-out-fade";
import { useWorkspaceTimelineEntry } from "@/components/pwa/use-timeline-enter-fade";
import { PwaWorkspaceLayout } from "@/components/pwa/pwa-workspace-layout";
import { PwaOperationNotifications, PwaToastProvider, useToast } from "@/components/pwa/pwa-operation-notifications";
import { ConnectionIssueWorkspace, TimelineWorkspace, UnpairedWorkspace, useDelayedVisibility, WorkspaceSkeleton } from "@/components/pwa/workspace-content";
import type { WorkspaceTitleBarProps } from "@/components/pwa/workspace-title-bar";
import type { PeerChannel } from "@/lib/pi-air/peer-channel";
import { generateOwnerKeyPair, publicKeyToRelayId } from "@/lib/pi-air/crypto";
import { assertBrowserCapabilities, fromStoredKey, toStoredKey, type ConnectionContext } from "@/lib/pwa/runtime";
import { deriveDeviceActivity, derivePairingPresence } from "@/lib/pwa/pwa-view-model";
import { readDefaultRelayUrl } from "@/lib/pwa/runtime-config";
import { customRelay, savedRelay } from "@/release/route";
import { releaseRuntime } from "@/release/runtime";
import { useReleaseCheck, useReleaseRoute } from "@/release/use-release";
import { useEndpointRegistry } from "@/lib/pwa/use-endpoint-registry";
import { usePushNotifications } from "@/lib/pwa/use-push-notifications";
import { clickKey, useNotificationNavigation, type NotificationStartup } from "@/lib/pwa/use-notification-navigation";
import { usesStandaloneCompletionMarker } from "@/lib/pwa/completion-visibility";
import { useBackgroundCompletionNotices } from "@/lib/pwa/use-background-completion-notices";
import { useDevicePairing, type DevicePairingResult } from "@/lib/pwa/use-device-pairing";
import { PendingCapacityError, type TimelineScope, type TimelineViewItem } from "@/lib/pwa/timeline-runtime";
import { attachmentRetryDecision, submitMessage, type AttachmentLease } from "@/lib/pwa/message-submission";
import { captureLocalCommand, type LocalCommand } from "@/lib/pwa/pending-command";
import { clearStoredDeviceDrafts, clearStoredDrafts, draftBelongsToDevice, readStoredDraftSnapshot } from "@/lib/pwa/draft-storage";
import { NEW_SESSION_DRAFT_KEY, clearNewSessionDraft, newSessionDraftKey, recoverNewSessionDraft } from "@/lib/pwa/new-session-draft";
import { useSessionWorktreeDraft } from "@/lib/pwa/session-worktree-draft";
import { coldLaunchMessage, coldLaunchNavigation, launchDisplay, launchTiles, type ColdLaunch } from "@/lib/pwa/cold-launch";
import { DetachedLaunches, launchExpectedGroupId, type LaunchConfigExchange } from '@/lib/pwa/detached-launches';
import { handoffScopeMatches, launchScopeMatches, prepareLaunchAttachments, type LaunchHandoff } from "@/lib/pwa/launch-handoff";
import { confirmedLaunchConfig, launchConfigFrame, launchConfigurationNeedsReadback, sameLaunchModel } from "@/lib/pwa/launch-configuration";
import { useDraftPersistence, type DraftUpdateMode } from "@/lib/pwa/use-draft-persistence";
import { useTimeline } from "@/lib/pwa/use-timeline";
import { useFirstOutput, useWaitingForFirstOutput } from "@/lib/pwa/use-first-output";
import { BackgroundSessions, subscribeSessionStatus, type RetainedSession } from "@/lib/pwa/background-sessions";
import { refreshPwaApp, useAppUpdateGuard } from "@/lib/pwa/update-guard";
import { sessionDraftKey } from "@/lib/pwa/session-draft-key";
import { useHistorySessionList } from "@/lib/pwa/use-history-session-list";
import { useHistorySessionDetails } from "@/lib/pwa/use-history-session-details";
import { useSessionDisplayRecord } from "@/lib/pwa/use-saved-session-status";
import { endDisplayBatch, invalidateDisplayContext, saveDisplayConfiguration } from "@/lib/pwa/session-status-persistence";
import { pruneProjectQuotas } from "@/lib/pwa/project-quota";
import { confirmedDisplay, displayChannelName, useDisplayConfirmations, useWorkspaceQuota } from "./use-workspace-display";
import { matchesSessionNameScope, readSessionNameBroadcast, requestSessionName, sessionNameEndpointKey, type SessionNameScope, type SessionNameTarget } from "@/lib/pwa/session-name-action";
import { useRelayConnection } from "@/lib/pwa/use-relay-connection";
import { attachmentTargetKey, type AttachmentSendContext } from "@/lib/pwa/attachment-composer";
import { useAttachmentComposer } from "@/lib/pwa/use-attachment-composer";
import { makeTimelineScopeId, type TimelineSessionSummary } from "@/lib/pwa/timeline-store";
import { statusValues, type SessionStatusProps } from "./session-status";
import { displayPi } from "@/components/pwa/session-title";
import { receiveTimelineFrame } from "@/lib/pwa/timeline-frame-handler";
import { ReconnectState } from "@/lib/pwa/reconnect-state";
import { actionErrorFeedback, actionSendFailureFeedback, createOperationNotificationController } from "@/lib/pwa/operation-notifications";
import { LAUNCH_FAILED_FEEDBACK, safeFeedbackMessage, type FeedbackSource } from "@/lib/pwa/feedback-messages";
import { recoverServerFrame } from "@/lib/pwa/server-frame-recovery";
import type { ControlFrame, OwnerKeyPair, ThinkingLevel, WireModel } from "@/lib/pi-air/types";
import { SESSION_RELOAD_BUSY, SESSION_RELOAD_FAILED, SESSION_WITHDRAW_BUSY, SESSION_WITHDRAW_INVALID_TARGET, SESSION_WITHDRAW_QUEUE_NOT_EMPTY, type ClientFrame, type ServerFrame } from "@/lib/pi-air/protocol-v2/frames";
import type { TimelineEvent } from "@/lib/pi-air/protocol-v2/schema";
import { getMessages, useI18n } from "@/lib/i18n";
import {
  clearPwaData,
  RELAY_SETTING,
  getPwaDatabase,
  listPwaDevices,
  openPwaDatabase,
  removePwaDeviceData,
  savePairedDevice,
  type PwaDeviceRecord,
} from "@/lib/pwa/db";
import { MOBILE_LAYOUT_QUERY } from "@/lib/ui/viewport-queries";
import { useScrollIndicator } from "@/lib/ui/scroll-indicator";

type StartupState = "loading" | "ready" | "error";
type ComposerCommandRequest =
  | { action: "session_compact"; instructions?: string; draft?: SubmittedCommandDraft }
  | { action: "session_reload"; draft?: SubmittedCommandDraft }
  | { action: "model_set"; provider: string; modelId: string }
  | { action: "thinking_set"; provider: string; modelId: string; level: ThinkingLevel; resume?: boolean };
/** 空技能的末尾空格仅用于继续编辑，原稿仍用于失败恢复和版本核对。 */
function firstMessageText({ text, cold }: LaunchAttempt) {
  const command = cold?.localCommand;
  return command?.source === 'skill' && text === `/${command.name} ` ? text.slice(0, -1) : text;
}

type WithdrawConfirmation = { kind: "withdraw-message"; target: MessageWithdrawTarget; draftKey: string; selfSenderRef?: string };
type ResumeIntent = { kind: "send"; attachments: string[]; localCommand?: LocalCommand } | { kind: "command"; request: ComposerCommandRequest; menuPrefix?: string } | WithdrawConfirmation;
type SessionCommandCatalog = Pick<Extract<ServerFrame, { type: "commands_list" }>, "commands" | "truncated"> & { scope: TimelineScope };
type LiveTarget = { deviceId: string; endpointId: string; preview?: TimelineSessionSummary };
type LiveSession = LiveTarget & { runtimeInstanceId: string; sessionId: string; channel: PeerChannel; readyHeadSeq: number; leafId: string | null };
type RestartReason = "branch_changed" | "session_replaced" | "other";
type ResumeModelTarget = Omit<LiveSession, "channel" | "readyHeadSeq" | "leafId">;
type ModelPresentation = { modelName: string; thinking: ThinkingLevel | null };
type ResumeModelPresentation = ResumeModelTarget & { presentation: ModelPresentation };
function runtimeModelKey({ deviceId, endpointId, runtimeInstanceId }: Omit<ResumeModelTarget, "sessionId">) {
  return JSON.stringify([deviceId, endpointId, runtimeInstanceId]);
}
type LaunchAttempt = {
  settleSource?: () => void; pairedAt?: string; owner?: string;
  deviceId: string; draftKey: string; text: string; draftVersion: number; files: readonly File[];
  intent?: ResumeIntent; anchor?: { seq: number; id: string };
  controlClient?: ControlClient; cold?: ColdLaunch; coldVersion?: number; slot?: SlotSummary; handoff?: LaunchHandoff; configExchange?: LaunchConfigExchange;
};
type OwnedLaunch = { cold: ColdLaunch; deviceId: string; slot: SlotSummary; fallback: Pick<LaunchAttempt, "text" | "files"> | null; messageId?: string };
const WORKSPACE_SESSION_SETTING = "workspace_session";
type PwaWorkspaceTitleBar = Omit<WorkspaceTitleBarProps, "onOpenNavigation" | "navigationExpanded">;
function id(): string { return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`; }
function safeThinkingLevel(value: unknown): ThinkingLevel | null { return typeof value === "string" && COMPOSER_THINKING_LEVELS.includes(value as ThinkingLevel) ? value as ThinkingLevel : null; }
function launchReadback(cold: ColdLaunch): LaunchConfigExchange | undefined {
  return launchConfigurationNeedsReadback(cold.configuration, cold.selection) ? { step: "list_models" } : undefined;
}
function resolveEndpointModel<T extends WireModel>(models: readonly T[], endpointModel: string | undefined): T | undefined {
  if (!endpointModel) return undefined;
  const matches = models.filter((model) => model.id === endpointModel || model.name === endpointModel);
  return matches.length === 1 ? matches[0] : undefined;
}
const NO_EVENTS: readonly TimelineEvent[] = [];
type ModelConfiguration = {
  model: WireModel | null;
  thinking: ThinkingLevel | null;
  confirmed?: true;
  modelConfirmed?: boolean;
  // undefined：沿用旧端行为；null：已协商、尚未取得档位；[]：Host 明确没有档位。
  availableThinkingLevels: readonly ThinkingLevel[] | null | undefined;
};
const EMPTY_MODEL_CONFIGURATION: ModelConfiguration = { model: null, thinking: null, availableThinkingLevels: undefined };
function isConfigurationAction(action: PendingSessionAction["action"] | undefined): boolean {
  return action === "model_set" || action === "thinking_set";
}

export function PwaApp(startup: NotificationStartup) {
  const sharedNotifications = useToast();
  return sharedNotifications ? <PwaAppContent {...startup} operationNotifications={sharedNotifications} /> : <StandalonePwaApp {...startup} />;
}

/** 单独挂载 PwaApp 的现有测试保留原有 controller 生命周期。 */
function StandalonePwaApp(startup: NotificationStartup) {
  const [notifications] = useState(createOperationNotificationController);
  return <PwaToastProvider value={notifications}><PwaAppContent {...startup} operationNotifications={notifications} standalone /></PwaToastProvider>;
}

function PwaAppContent({ operationNotifications, standalone = false, startupClick, invalidClick }: NotificationStartup & { operationNotifications: ReturnType<typeof createOperationNotificationController>; standalone?: boolean }) {
  const { t, locale } = useI18n();
  // 全应用滚动条只在滚动时出现；标记写在各滚动容器上，由 CSS 决定显隐。
  useScrollIndicator();
  const [identity, setIdentity] = useState<OwnerKeyPair | null>(null); const [devices, setDevices] = useState<PwaDeviceRecord[]>([]);
  const [connection, setConnection] = useState<ConnectionViewState>("offline");
  const [extensionVersion, setExtensionVersion] = useState<string | null>(null);
  const [connectionFeedback, setConnectionFeedback] = useState<ConnectionIssueKind | null>(null);
  const [sessionRestartToken, setSessionRestartToken] = useState(0);
  const [defaultRelayUrl, setDefaultRelayUrl] = useState("");
  const [relayUrl, setRelayUrl] = useState("");
  const [relayBlocked, setRelayBlocked] = useState(false);
  const updateGuard = useAppUpdateGuard();
  const [restored] = useState(() => readStoredDraftSnapshot());
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>(restored.drafts);
  const [draftMetadata, setDraftMetadata] = useState(restored.metadata);
  const draftMetadataRef = useRef(draftMetadata);
  const { recordDraftChanges, draftsSaved } = useDraftPersistence(drafts, draftMetadata, restored.revisions);
  const { choice: worktreeChoice, select: selectWorktree, key: newDraftKey, attachments: coldAttachments, forgetDevice, hasFiles: hasColdFiles } = useSessionWorktreeDraft(t.attachments);
  const { clear: clearColdAttachments, getVersion: getColdAttachmentVersion } = coldAttachments;
  const draftsRef = useRef(drafts);
  const draftVersionsRef = useRef(new Map<string, number>());
  const [withdrawnPrefix, setWithdrawnPrefix] = useState<{ key: string; prefix: string; skill: string | null }>();
  useLayoutEffect(() => { draftsRef.current = drafts; }, [drafts]);
  const setDraftFor = useCallback((key: string, value: string, mode: DraftUpdateMode = "edit") => {
    draftVersionsRef.current.set(key, (draftVersionsRef.current.get(key) ?? 0) + 1);
    const current = draftsRef.current;
    if (current[key] === value) return;
    setWithdrawnPrefix(last => last?.key === key && !value.startsWith(last.prefix) ? undefined : last);
    if (key === NEW_SESSION_DRAFT_KEY && value === "") {
      const cleared = clearNewSessionDraft(current, draftMetadataRef.current);
      draftsRef.current = cleared.drafts;
      draftMetadataRef.current = cleared.metadata;
      setDraftMetadata(cleared.metadata);
    } else draftsRef.current = { ...current, [key]: value };
    const settle = recordDraftChanges(draftsRef.current, draftMetadataRef.current, mode);
    setDrafts(draftsRef.current);
    return settle;
  }, [recordDraftChanges]);
  const [draftSessions, setDraftSessions] = useState<Readonly<Record<string, string>>>({});
  const [workspaceBusy, setWorkspaceBusy] = useState(false);
  const preserveWorkspaceRef = useRef(false);
  const [workspaceTransition] = useState(() => new WorkspaceTransition({
    busy: setWorkspaceBusy, notify: operationNotifications.notify,
  }));
  // 当前查看的 Pi 退出后保留会话原位显示，并暂停自动选择，直到用户选择其他 Pi 或离开。
  const [exitedEndpoint, setExitedEndpoint] = useState<import("@/lib/pwa/db").PwaEndpointRecord | null>(null);
  const [sessionSwitched, setSessionSwitched] = useState(false);
  const [models, setModels] = useState<WireModel[]>([]);
  const [pmPage,setPmPage]=useState<import('@/provider-manager').Page>();
  const [pmVersion,setPmVersion]=useState(0);
  const [pmBinding,setPmBinding]=useState<import('@pi-air/protocol/control').ProviderBinding>();
  const [pmChoice,setPmChoice]=useState<{key:string;value:import('@pi-air/protocol/control').ProviderSelection}>();
  const [pmModelRequest, setPmModelRequest] = useState(0);
  const [onlineConfig, setOnlineConfig] = useState<OnlineView>();
  const [modelConfiguration, setModelConfiguration] = useState(EMPTY_MODEL_CONFIGURATION);
  const { model: currentModel, thinking: reportedThinking, availableThinkingLevels } = modelConfiguration;
  const modelConfigurationRef = useRef(EMPTY_MODEL_CONFIGURATION);
  const commitModelConfiguration = useCallback((configuration: ModelConfiguration) => {
    modelConfigurationRef.current = configuration;
    setModelConfiguration(configuration);
  }, []);
  // 此缓存只给按钮读；编辑面板和写操作仍取实际回执配置。
  const [modelPresentations, setModelPresentations] = useState(() => new Map<string, ModelPresentation>());
  const [resumeModelTarget, setResumeModelTarget] = useState<ResumeModelPresentation | null>(null);
  const confirmModelConfiguration = useCallback((scope: TimelineScope, configuration: ModelConfiguration, confirmedModel = configuration.model) => {
    commitModelConfiguration({ ...configuration, confirmed: true, modelConfirmed: confirmedModel !== null });
    if (!confirmedModel) return;
    const presentation = { modelName: confirmedModel.name, thinking: configuration.thinking };
    setModelPresentations((current) => new Map(current)
      .set(runtimeModelKey(scope), presentation)
      .set(workspaceSessionKey(scope.deviceId, scope.endpointId, scope.sessionId), presentation));
  }, [commitModelConfiguration]);
  const [modelsStatus, setModelsStatus] = useState<ModelListStatus>("idle");
  const configurationSettled = useRef<(channel: PeerChannel, verified: boolean) => void>(() => {});
  const [commandCatalog, setCommandCatalog] = useState<SessionCommandCatalog | null>(null);
  const commandListRequestRef = useRef<{ requestId: string; channel: PeerChannel; sessionId: string } | null>(null);
  const clearCommandCatalog = useCallback(() => {
    commandListRequestRef.current = null;
    setCommandCatalog(null);
  }, []);
  const [compactionActivity, setCompactionActivity] = useState<CompactionActivity | null>(null);
  // 压缩终态是本地提示：不写入历史，锚定发生时的记录；聊天区重建（成功压缩、切换会话）时清空。
  const [compactionLedger, setCompactionLedger] = useState<{
    activity: CompactionActivity | null;
    sequence: number;
    notices: CompactionNotice[];
  }>({ activity: null, sequence: 0, notices: [] });
  const noticeSessionRef = useRef<string | null>(null);

  // 远程压缩的终态由关联回执反馈；hooks 只显示活动，不重复提示同一次结束。
  const remoteCompactionPresentationRef = useRef(false);
  const { pendingAction, pendingActionRef, setPendingAction, receiveAction, canStop, executionRef, observeExecution, stopRequest, stopRequestRef, setStopRequest, disconnectActions, resetActions } = useSessionActions();
  const [executionGroup, setExecutionGroup] = useState<string | undefined>();
  const observeQueueExecution = useCallback((frame: Parameters<typeof observeExecution>[0]) => {
    observeExecution(frame);
    setExecutionGroup(frame?.group_id);
  }, [observeExecution]);
  const { route: settingsRoute, openSettings, openWorktrees, closeSettings, exitForNotification } = useSettingsRoute();
  const [worktreeDevice, setWorktreeDevice] = useState<string>();
  const [renameDevice, setRenameDevice] = useState<PwaDeviceRecord | null>(null);
  const [renameSession, setRenameSession] = useState<{ origin: HTMLElement | null; initialName: string } & ({ scope: SessionNameScope } | { row: UnifiedSession; client: ControlClient }) | null>(null);
  const sessionNamesRef = useRef(new Map<string, { scope: SessionNameScope; name?: string; revision: number }>());
  const sessionNameRevisionRef = useRef(0);
  const helloNameRevisionRef = useRef(0);
  const [sessionNames, setSessionNames] = useState<ReadonlyMap<string, { scope: SessionNameScope; name?: string; revision: number }>>(() => new Map());
  const [confirmAction, setConfirmAction] = useState<ConfirmActionRequest | WithdrawConfirmation | null>(null); const [confirmPending, setConfirmPending] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null); const [error, setError] = useState<string | null>(null);
  const [startupState, setStartupState] = useState<StartupState>("loading"); const [startupError, setStartupError] = useState<StartupError | null>(null);
  const [selectedHistory, setSelectedHistory] = useState<TimelineSessionSummary | null>(null);
  const [liveTarget, setLiveTarget] = useState<LiveTarget | null>(null);

  const [offlineKey, setOfflineKey] = useState<string | null>(null);
  const [offlineFallback, setOfflineFallback] = useState<UnifiedSession | null>(null);
  const commandResumeSelection = useRef<string | null>(null);
  const [startupSessionKey, setStartupSessionKey] = useState<string | null>(null);
  const startupSelectionPending = useRef(true);
  const [pendingClick, setPendingClick] = useState(startupClick ?? null);
  const [notificationEntry, setNotificationEntry] = useState(0);
  const [launchPreset, setLaunchPreset] = useState<DraftPreset>({ key: "", overrides: {} });
  const legacyRecoverySelectionRef = useRef<string | undefined>(undefined);
  const [launchAttempt, setLaunchAttempt] = useState<LaunchAttempt | null>(null);
  const launchRef = useRef<LaunchAttempt | null>(null);
  const [detached] = useState(() => new DetachedLaunches<LaunchAttempt>());
  const otherLaunches = useSyncExternalStore(detached.subscribe, detached.snapshot);
  useLayoutEffect(() => watchDraftIdentityRemoval(detached.forget), [detached]);
  const [ownedLaunch, setOwnedLaunch] = useState<OwnedLaunch | null>(null);
  const [confirmedLaunchKey, setConfirmedLaunchKey] = useState<string>();
  const storeLaunch = useCallback((attempt: LaunchAttempt | null) => {
    launchRef.current = attempt;
    setLaunchAttempt(attempt);
  }, []);
  const rollbackLaunchRef = useRef<(attempt: LaunchAttempt) => void>(() => {});
  const completeLaunchRef = useRef<(attempt: LaunchAttempt) => void>(() => {});
  const closeUncommittedLaunchRef = useRef<() => void>(() => {});
  const coldLaunch = launchAttempt?.cold;
  const cancelLaunch = useCallback(() => {
    const attempt = launchRef.current;
    if (!attempt) return;
    storeLaunch(null);
    rollbackLaunchRef.current(attempt);
    if (attempt.cold && attempt.slot) closeUncommittedLaunchRef.current();
  }, [storeLaunch]);
  const failLaunch = useCallback(({ settled = false, error }: { settled?: boolean; error?: SessionControlErrorCode } = {}) => {
    const attempt = launchRef.current;
    if (!attempt) return;
    const cold = attempt.cold;
    if (!cold) {
      cancelLaunch();
      setError(LAUNCH_FAILED_FEEDBACK);
      return;
    }
    if (cold.phase !== "launching" && !(settled && cold.phase === "unconfirmed")) return;
    rollbackLaunchRef.current(attempt);
    if (attempt.slot) {
      storeLaunch({ ...attempt, handoff: undefined, configExchange: launchReadback(cold),
        cold: { ...cold, unsettledRequest: undefined, phase: "failed" } });
      return;
    }
    const unsettledRequest = settled ? undefined : cold.unsettledRequest;
    const failure = error === "shell_init_failed" || error === "shell_init_timeout" || error === "slot_unknown" ? error : undefined;
    storeLaunch({ ...attempt, slot: undefined, handoff: undefined, configExchange: undefined,
      cold: { ...cold, unsettledRequest, failure, phase: unsettledRequest?.id ? "unconfirmed" : "failed" } });
  }, [cancelLaunch, storeLaunch]);
  const handleSettledLaunchFailure = useCallback((deviceId: string, requestId: string, error: SessionControlErrorCode) => {
    const attempt = launchRef.current;
    if (attempt?.deviceId !== deviceId || attempt.cold?.unsettledRequest?.id !== requestId) {
      const other = detached.snapshot().find(item => item.deviceId === deviceId && item.cold?.unsettledRequest?.id === requestId);
      if (other) detached.fail(other, error, true);
      return;
    }
    // 若查账比 executeLaunch 先返回，替换 attempt 也会让尚未收口的启动退出。
    failLaunch({ settled: true, error });
  }, [detached, failLaunch]);
  const interruptLaunch = useCallback(() => {
    const attempt = launchRef.current;
    if (attempt?.handoff?.receipt) return;
    // 配置覆盖不是消息所有权门槛；未接管的纯文字与附件也必须明确报告中断。
    if (attempt && (attempt.text.trim() || attempt.files.length)) failLaunch();
    else cancelLaunch();
  }, [cancelLaunch, failLaunch]);
  const [modelFeedback, setModelFeedback] = useState<string | null>(null);
  const [pingState, setPingState] = useState<PingState>("idle");
  const pingRequestRef = useRef<{ channelId: string; requestId: string } | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [renameFocusOrigin, setRenameFocusOrigin] = useState<HTMLElement | null>(null);
  const [pairingFocusOrigin, setPairingFocusOrigin] = useState<HTMLElement | null>(null);
  const [liveEndpointSnapshot, setLiveEndpointSnapshot] = useState<import("@/lib/pwa/db").PwaEndpointRecord | null>(null);
  const [retryPending, setRetryPending] = useState(false);
  const [retainLiveSnapshot, setRetainLiveSnapshot] = useState(false);
  // 最近一次握手成功的实时会话，用于在本地历史中隐藏仍在线的同一会话。
  const [liveSession, setLiveSession] = useState<LiveSession | null>(null);

  const reportHistoryFailure = useCallback((message: string) => setError(safeFeedbackMessage(message, "history")), []);
  const reportRecoveryFailure = useCallback((message: string) => setRecoveryError(safeFeedbackMessage(message, "history")), []);
  const clearRecoveryFailure = useCallback(() => setRecoveryError(null), []);
  const reportSessionFailure = useCallback((message: string, source: FeedbackSource) => setError(safeFeedbackMessage(message, source)), []);
  const reportProtocolFailure = useCallback((message: string) => setError(safeFeedbackMessage(message, "protocol")), []);
  const channelRef = useRef<PeerChannel | null>(null); const draftVersionRef = useRef(0); const draftKeyRef = useRef("");
  const connectionGenerationRef = useRef(0); const connectionRef = useRef(connection); const selectedHistoryRef = useRef<TimelineSessionSummary | null>(selectedHistory);
  useLayoutEffect(() => { connectionRef.current = connection; selectedHistoryRef.current = selectedHistory; }, [connection, selectedHistory]);
  /** 发送瞬间读取 Pi 是否在运行：运行中发送的消息预计排队，直接显示在排队区。 */
  const piWorkingRef = useRef(false);
  const retryPendingRef = useRef(false); const retryDeviceIdRef = useRef<string | null>(null); const retryEndpointIdRef = useRef<string | null>(null);
  const sessionChannelIdRef = useRef(id()); const sessionRecoveryStateRef = useRef(new ReconnectState());
  const sessionIdentityRef = useRef<string | null>(null);
  const relaySelectionRef = useRef<{ deviceId: string | null; endpointId: string | null }>({ deviceId: null, endpointId: null });
  const channelContextRef = useRef<ConnectionContext | null>(null);
  const interruptedContext = useRef<ConnectionContext | null>(null);
  const helloRequestRef = useRef<string | null>(null);
  const toolDetailsHelloRetriedRef = useRef(false);
  const toolDetailsSupportedRef = useRef(false);
  const [negotiatedToolDetails, setNegotiatedToolDetails] = useState<boolean | null>(null);
  const toolDetailsSupported = negotiatedToolDetails === true;
  const [statusController, setStatusController] = useState(() => new SessionStatusController(id));
  const sessionStatusController = useRef(statusController);
  const sessionStatusView = useSyncExternalStore(statusController.subscribe, statusController.getSnapshot);
  const sessionHandlers = useRef<ConstructorParameters<typeof BackgroundSessions>[0] | null>(null);
  const [background] = useState(() => new BackgroundSessions({
    active: (frame, context) => sessionHandlers.current?.active(frame, context),
    canSend: (frame, context) => sessionHandlers.current?.canSend(frame, context) ?? false,
    onMalformed: (reason, context) => sessionHandlers.current?.onMalformed(reason, context),
    noteReply: (key, event) => sessionHandlers.current?.noteReply(key, event),
    history: () => sessionHandlers.current?.history(),
    receiveAttachment: (scope, frame) => sessionHandlers.current?.receiveAttachment?.(scope, frame) ?? false,
    receiveLaunch: (scope, channel, frame) => detached.receive(scope, channel, frame),
    disconnected: (scope, recover) => sessionHandlers.current?.disconnected?.(scope, recover),
    hasTransfer: scope => sessionHandlers.current?.hasTransfer?.(scope) ?? false,
    onRebound: (entry, scope, handshake) => sessionHandlers.current?.onRebound?.(entry, scope, handshake),
    onBranchInvalidated: target => sessionHandlers.current?.onBranchInvalidated?.(target),
  }));
  useEffect(() => {
    const update = () => {
      sessionStatusController.current.setVisible(!document.hidden);
      background.setVisible(!document.hidden);
    };
    update(); document.addEventListener("visibilitychange", update);
    return () => { document.removeEventListener("visibilitychange", update); sessionStatusController.current.disconnect(false); background.clear(); channelRef.current?.close(); };
  }, [background, sessionStatusController]);
  const [toolDetailsController] = useState(() => new ToolDetailsController(new PersistentToolDetailsCache()));
  const clearModelThinkingLevels = useCallback(() => {
    setOnlineConfig(undefined);
    if (modelConfigurationRef.current.availableThinkingLevels !== undefined) {
      commitModelConfiguration({ ...modelConfigurationRef.current, availableThinkingLevels: undefined });
    }
  }, [commitModelConfiguration]);
  const extensionInfoRequestRef = useRef<string | null>(null);
  const confirmPendingRef = useRef(false);
  const historyLoadTokenRef = useRef(0);
  const lastSessionByRuntimeRef = useRef(new Map<string, string>());
  const lastFocusedSessionRef = useRef<string | null>(null);
  const emptySessionFocusRef = useRef<string | null>(null);
  const deliveryQueriesRef = useRef<{ channel: PeerChannel | null; sessionId: string | null; checked: Map<string, string> }>({ channel: null, sessionId: null, checked: new Map() });
  const { wait: firstOutput, begin: beginFirstOutput, observe: observeFirstOutput, end: endFirstOutput } = useFirstOutput();
  const observeDelivery = useCallback<typeof observeFirstOutput>((change, scope) => {
    observeFirstOutput(change, scope);
    if (!scope || !change.handledCommand && !change.observedSends?.length) return;
    setOwnedLaunch((previous) => {
      if (!previous?.fallback || !launchScopeMatches(scope, previous.deviceId, previous.slot)) return previous;
      if (change.handledCommand === previous.cold.key) return { ...previous, fallback: null };
      const observed = change.observedSends?.find((send) => send.clientRequestId === previous.cold.key);
      return observed ? { ...previous, messageId: observed.messageId } : previous;
    });
  }, [observeFirstOutput]);
  const {
    items: timelineItems, park: parkTimeline, restore: restoreTimeline, selectRuntime,
    resolvePosition, earlierAttempt, initialBudget, cachedPreview,
    sessionPositions, rememberSessionPosition, removeDevicePosition, forceLatest,
    queueSnapshotReady,
    setLastSyncedAt,
    hasEarlier,
    loadingEarlier,
    loadEarlierFailed,
    catchupLoading,
    catchupFailed,
    catchingUp,
    followingOutput,
    unreadOutput,
    latestEntryVisible,
    messageListRef,
    bottomSentinelRef,
    receiveRealtimeOutput,
    handleScroll,
    showLatest,
    captureOwnSend,
    followOwnSend,
    followingNow,
    setReadingDetails,
    runtimeRef: timelineRuntimeRef,
    historyLoaderRef,
    fragmentAssemblerRef,
    applyTimelineChange,
    displayPending: timelineDisplayPending,
    reportQueueCommit,
    startLive,
    retryCatchup,
    loadEarlier: loadEarlierTimeline,
    disconnect: disconnectTimeline,
    invalidateScope: invalidateTimelineScope,
    clearTimeline,
    switchLive: switchLiveTimeline,
    history: timelineHistory,
    verifiedLiveScope,
    openHistory: openTimelineHistory,
    claimHistoryEntryBudget,
  } = useTimeline({
    channelRef,
    reportHistoryFailure,
    reportRecoveryFailure,
    clearRecoveryFailure,
    observeDelivery,
  });
  const { confirmation, confirm: confirmDisplay, clearConfirmation } = useDisplayConfirmations(timelineRuntimeRef);
  const sendReady = !catchingUp && !catchupFailed && !workspaceBusy;
  const sendReadyRef = useRef(sendReady);
  const blocksWritesRef = useRef<(target: LiveTarget & { runtimeInstanceId: string; sessionId?: string }) => boolean>(() => false);
  useLayoutEffect(() => { sendReadyRef.current = sendReady; });
  const getCurrentLiveScope = useCallback((channel: Pick<PeerChannel, "channelId">) => {
    const context = channelContextRef.current;
    const scope = timelineRuntimeRef.current.currentScope;
    if (!scope || context?.channel !== channel || channelRef.current !== channel || context.generation !== connectionGenerationRef.current
      || connectionRef.current !== "online" || selectedHistoryRef.current !== null
      || scope.deviceId !== context.deviceId || scope.endpointId !== context.endpointId || scope.runtimeInstanceId !== context.runtimeInstanceId) return null;
    return scope;
  }, [timelineRuntimeRef]);
  const { clear: clearAgentRetry, subscribe: subscribeAgentRetry, receive: receiveAgentRetry, hint: agentRetryHint } = useAgentRetry(id, getCurrentLiveScope, t.agentRetry);

  // 在同一次提交撤下进行中行并显示终态；只在状态真正变化时以当前最后一条正式记录为锚点。
  if (compactionLedger.activity !== compactionActivity) {
    const previous = compactionLedger.activity;
    const kind = compactionTerminalKind(compactionActivity);
    if (compactionActivity && kind && (previous?.status !== compactionActivity.status || previous.sessionId !== compactionActivity.sessionId)) {
      const { sessionId } = compactionActivity;
      const afterSeq = timelineItems.reduce((max, item) => item.kind === "event" && item.event.event_seq !== undefined ? Math.max(max, item.event.event_seq) : max, 0);
      const sequence = compactionLedger.sequence + 1;
      const notices = [...compactionLedger.notices, { id: `compaction:${sequence}`, sessionId, afterSeq, kind }];
      setCompactionLedger({ activity: compactionActivity, sequence, notices });
    } else {
      setCompactionLedger({ ...compactionLedger, activity: compactionActivity });
    }
  }

  // 切换会话时丢弃旧会话的本地提示；断线期间范围为空但会话内容仍在，保留提示等待重连。
  useLayoutEffect(() => {
    const sessionId = timelineRuntimeRef.current.currentScope?.sessionId ?? null;
    if (sessionId === null || noticeSessionRef.current === sessionId) return;
    noticeSessionRef.current = sessionId;
    setCompactionLedger((current) => ({ ...current, notices: current.notices.filter((notice) => notice.sessionId === sessionId) }));
  }, [timelineItems, timelineRuntimeRef]);

  const standaloneTimelineRef = useRef<HTMLElement | null>(null);
  const attachStandaloneTimeline = useCallback((node: HTMLElement | null) => { standaloneTimelineRef.current = node; }, []);
  const { begin: beginSwitchOut, run: runSwitchOut, settle: settleSwitchOut, restore: restoreSwitchOut, switching, isSwitchPending, statusRef } = useSwitchOutFade(messageListRef, standaloneTimelineRef);
  const [timelineEntryGeneration, setTimelineEntryGeneration] = useState(0);
  const advanceTimelineEntry = useCallback(() => setTimelineEntryGeneration((current) => current + 1), []);
  const timelineEntry = useWorkspaceTimelineEntry(timelineEntryGeneration);
  const navigationSource = `${timelineEntryGeneration}:${settingsRoute.change}`;
  const navigationSourceRef = useRef(navigationSource);
  useLayoutEffect(() => {
    navigationSourceRef.current = navigationSource;
    settleSwitchOut();
  }, [navigationSource, settleSwitchOut]);
  useLayoutEffect(() => {
    if (standaloneTimelineRef.current) timelineEntry.start(standaloneTimelineRef.current);
  });

  const saveWorkspaceSession = useCallback((key: string) => {
    void getPwaDatabase().settings.put({ key: WORKSPACE_SESSION_SETTING, value: key })
      .catch(() => operationNotifications.show("preference-save"));
  }, [operationNotifications]);
  const attachmentLeasesRef = useRef(new Map<string, AttachmentLease>());
  const attachments = useAttachmentComposer((message) => {
    const parked = background.findReadyUpload(message.target);
    if (parked) {
      const target = parked.runtime.currentScope;
      if (!target || blocksWritesRef.current(target) || sessionDraftKey(target.deviceId, target.endpointId, target.sessionId) !== message.context.draftKey
        || !detached.canSubmit(message.clientRequestId, target, message.uploadScope)) return "not-handled";
      const result = submitInBackground(background, parked, { text: message.text, attachments: message.attachments,
        clientRequestId: message.clientRequestId, localCommand: message.context.localCommand, queueExpected: !!parked.execution?.group_id });
      if (result === "handled") {
        for (const item of message.attachments) attachmentLeasesRef.current.set(item.attachment_id, { target: message.target, uploadScope: message.uploadScope });
        const sent = detached.take(message.clientRequestId);
        if (sent) sent.settleSource?.();
        else if (launchRef.current?.cold?.key === message.clientRequestId) completeLaunchRef.current(launchRef.current);
      }
      return result;
    }
    const scope = timelineRuntimeRef.current.currentScope;
    if (!sendReadyRef.current || timelineRuntimeRef.current.replacing || !scope || blocksWritesRef.current(scope) || attachmentTargetKey(scope) !== message.target || draftKeyRef.current !== message.context.draftKey) return "not-handled";
    const attempt = launchRef.current;
    if (attempt && (!attempt.handoff?.receipt || !handoffScopeMatches(attempt.handoff, scope) ||
        attempt.handoff.receipt.target !== message.target || attempt.handoff.receipt.uploadScope !== message.uploadScope ||
        attempt.handoff.draftKey !== message.context.draftKey || attempt.cold?.key !== message.clientRequestId)) return "not-handled";
    const outcome = submitMessage({
      text: message.text, attachments: message.attachments, scope, channel: channelRef.current,
      clientRequestId: message.clientRequestId, localCommand: message.context.localCommand,
      online: connectionRef.current === "online", historyOpen: selectedHistoryRef.current !== null,
      reloadPending: reloadBlocksChat(pendingActionRef.current) || withdrawBlocksChat(pendingActionRef.current, connectionGenerationRef.current), runtime: timelineRuntimeRef.current,
      queueExpected: !attempt?.cold && piWorkingRef.current, following: followingNow,
      capture: captureOwnSend, follow: followOwnSend, apply: applyTimelineChange, onSent: beginFirstOutput,
      onPrepareError: (error) => reportSessionFailure(error instanceof PendingCapacityError ? error.message
        : error && typeof error === "object" && "invalidPayload" in error
          ? "This message is too large or invalid to send. Shorten it and try again."
          : "Could not send this message. Try again.", "message-send"),
    });
    if (outcome === "handled") {
      // 能力恢复回调可能同步触发交接，早于 React 提交；租约以交接消息为准，供明确失败后的重试比对。
      for (const attachment of message.attachments) attachmentLeasesRef.current.set(attachment.attachment_id, { target: message.target, uploadScope: message.uploadScope });
      if (attempt) completeLaunchRef.current(attempt);
    }
    return outcome;
  }, t.attachments);
  const attachmentComposer = attachments.composer;
  const [configurationSends] = useState(() => new ConfigurationSends(attachmentComposer, background));
  const localMessages = useSyncExternalStore(configurationSends.subscribe, configurationSends.snapshot);
  useLayoutEffect(() => watchDraftIdentityRemoval(configurationSends.forget), [configurationSends]);
  const configurationBusy = useCallback(() => {
    const config = sessionStatusController.current.configuration;
    return config?.changing || config?.unverified || configurationSends.has(channelRef.current);
  }, [configurationSends]);
  useLayoutEffect(() => {
    rollbackLaunchRef.current = (attempt) => {
      const handoff = attempt.handoff;
      if (!handoff) return;
      if (handoff.receipt) attachmentComposer.rollbackImport(handoff.receipt);
      // 上一条正文只属于发送意图。正式会话的草稿从一开始就是下一条，不随导入回滚。
    };
    completeLaunchRef.current = (attempt) => {
      if (launchRef.current !== attempt) return;
      if (attempt.cold && attempt.slot) {
        setOwnedLaunch({ cold: attempt.cold, deviceId: attempt.deviceId, slot: attempt.slot,
          fallback: { text: attempt.text, files: attempt.files } });
        if (attempt.configExchange) setLaunchPreset((current) => ({ key: current.key, overrides: {} }));
        saveWorkspaceSession(workspaceSessionKey(attempt.deviceId, attempt.slot.slot_id, attempt.slot.session_id));
      }
      attempt.settleSource?.();
      if ((draftVersionsRef.current.get(attempt.draftKey) ?? 0) === attempt.draftVersion) setDraftFor(attempt.draftKey, "", "settle");
      if (attempt.cold && attempt.draftKey === newDraftKey) setPmChoice(undefined);
      if (attempt.cold && attempt.draftKey === newDraftKey && getColdAttachmentVersion() === attempt.coldVersion) clearColdAttachments();
      storeLaunch(null);
    };
  }, [attachmentComposer, clearColdAttachments, getColdAttachmentVersion, newDraftKey, saveWorkspaceSession, setDraftFor, storeLaunch]);
  // 时间线和视口会频繁发布快照；附件门禁回调保持稳定，避免无关更新重渲染受控输入框。
  const { addFiles: addSessionFiles, remove: removeSessionFile, retry: retrySessionFile } = attachments;
  const mayEditSessionFiles = useCallback(() => !launchRef.current && !updateGuard.isHandingOff(), [updateGuard]);
  const addAttachmentFiles = useCallback((files: readonly File[]) => { if (mayEditSessionFiles()) addSessionFiles(files); }, [addSessionFiles, mayEditSessionFiles]);
  const removeAttachment = useCallback((id: string) => { if (mayEditSessionFiles()) removeSessionFile(id); }, [mayEditSessionFiles, removeSessionFile]);
  const retryAttachment = useCallback((id: string) => { if (mayEditSessionFiles()) retrySessionFile(id); }, [mayEditSessionFiles, retrySessionFile]);
  const mayResumeLaunch = useCallback((scope: TimelineScope, config: OnlineConfiguration) => {
    const attempt = [launchRef.current, ...detached.snapshot()].find(item => item?.handoff && handoffScopeMatches(item.handoff, scope));
    const cold = attempt?.cold;
    if (!cold || !attempt.configExchange) return true;
    if (!config.readback) return false;
    if (confirmedLaunchConfig(cold.configuration, config.readback, cold.thinking, launchExpectedGroupId(cold))) return true;
    if (launchRef.current === attempt) failLaunch();
    else { rollbackLaunchRef.current(attempt); detached.fail(attempt); }
    return false;
  }, [detached, failLaunch]);
  const connectReadyAttachments = useCallback(() => {
    if (!toolDetailsSupportedRef.current) return;
    const runtime = timelineRuntimeRef.current;
    const scope = runtime.currentScope;
    const channel = channelRef.current;
    const context = channelContextRef.current;
    if (!scope || blocksWritesRef.current(scope) || !channel || channel.closed || context?.channel !== channel || connectionRef.current !== "online" || selectedHistoryRef.current !== null) return;
    if (scope.channelId !== channel.channelId || scope.deviceId !== context.deviceId || scope.endpointId !== context.endpointId || scope.runtimeInstanceId !== context.runtimeInstanceId) return;
    const snapshot = attachmentComposer.snapshot();
    // 初始能力发现不发送消息；只有同目标的原批次可能在 connect 中同步交接，必须等待恢复提交。
    if (snapshot.active && snapshot.target === attachmentTargetKey(scope) && (!sendReadyRef.current || runtime.replacing)) return;
    if (attachmentComposer.isInterrupted(scope) && !attachmentComposer.snapshotFor(scope)) {
      const config = sessionStatusController.current.configuration;
      if (!background.handshakeFor(channel) || !sendReadyRef.current || runtime.replacing || !config?.actual
        || config.view.status !== 'success' || config.changing || config.unverified || config.actual.binding?.stale
        || !mayResumeLaunch(scope, config)) return;
      attachmentComposer.rebind(scope, request => channel.send(request), channel.sendUpload, 'foreground');
      return;
    }
    attachmentComposer.connect(scope, (request) => channel.send(request), channel.sendUpload);
  }, [attachmentComposer, background, mayResumeLaunch, timelineRuntimeRef]);

  const resetWorkspaceSelection = useCallback((keepTimeline = false) => {
    setLiveTarget(null);
    if (!keepTimeline) setOwnedLaunch(null);
    setOfflineKey(null);
    setOfflineFallback(null);
    commandResumeSelection.current = null;
    setLiveSession(null);
    operationNotifications.clearSession();
    setOnlineConfig(undefined);
    setPmBinding(undefined);
    resetActions(); setModels([]); commitModelConfiguration(EMPTY_MODEL_CONFIGURATION); setModelsStatus("idle"); setCompactionActivity(null);
    setResumeModelTarget(null);
    historyLoadTokenRef.current += 1;
    setSelectedHistory(null); setHistoryError(null);
    setLiveEndpointSnapshot(null);
    setExitedEndpoint(null);
    setSessionSwitched(false);
    if (!keepTimeline) clearTimeline();
    setError(null);
  }, [clearTimeline, commitModelConfiguration, operationNotifications, resetActions]);
  const reportRegistryFailure = useCallback(() => operationNotifications.show("registry-save"), [operationNotifications]);
  const { endpoints, onlineDevices, protocolIssues, hostBuilds, snapshotDeviceIds, pendingDeviceIds, beginRecovery, applyControl, markAllOffline, invalidatePersistence } = useEndpointRegistry({ devices, activeDevice: null, onError: reportRegistryFailure });
  const selectedDeviceId = selectedHistory?.deviceId ?? offlineKey?.split("\u0000", 1)[0] ?? liveTarget?.deviceId;
  const activeDevice = devices.find((device) => device.deviceId === selectedDeviceId) ?? null;
  const activeDeviceId = activeDevice?.id ?? null;
  const activeDeviceRef = useRef(activeDeviceId);
  useLayoutEffect(() => { activeDeviceRef.current = activeDeviceId; }, [activeDeviceId]);
  const isActiveDevice = useCallback((deviceId: string) => activeDeviceRef.current === deviceId, []);
  const activeEndpointId = liveTarget?.endpointId ?? null;

  // 切换电脑／Pi／历史会重建聊天区；断线不改变选择，因此不会触发，提示可留到重连。
  const noticeSelectionKey = `${activeDevice?.deviceId ?? ""}|${activeEndpointId ?? ""}|${selectedHistory?.id ?? ""}`;
  const [noticeSelection, setNoticeSelection] = useState(noticeSelectionKey);
  if (noticeSelection !== noticeSelectionKey) {
    setNoticeSelection(noticeSelectionKey);
    setCompactionLedger((current) => ({ ...current, notices: [] }));
  }

  const activeEndpoint = useMemo(() => liveTarget ? endpoints.find((endpoint) => endpoint.deviceId === liveTarget.deviceId && endpoint.endpointId === liveTarget.endpointId) ?? null : null, [liveTarget, endpoints]);
  useEffect(() => {
    if (!activeEndpoint) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      const snapshot = { ...activeEndpoint };
      delete snapshot.online;
      setLiveEndpointSnapshot(snapshot);
      setRetainLiveSnapshot(false);
    });
    return () => { cancelled = true; };
  }, [activeEndpoint]);
  useEffect(() => {
    // 同一 Pi 进程（runtime 实例不变）重新出现在在线列表中，说明只是 Relay 重启等短暂缺席，不是退出：恢复实时会话。
    // 同一目录再启动的 Pi 是新实例，runtime 不同，仍按「已退出」保留原位。
    if (!exitedEndpoint) return;
    const returned = endpoints.some((endpoint) => endpoint.online !== false && endpoint.deviceId === exitedEndpoint.deviceId && endpoint.endpointId === exitedEndpoint.endpointId && endpoint.runtimeInstanceId === exitedEndpoint.runtimeInstanceId);
    if (!returned) return;
    let cancelled = false;
    queueMicrotask(() => { if (!cancelled) setExitedEndpoint(null); });
    return () => { cancelled = true; };
  }, [endpoints, exitedEndpoint]);
  const liveEndpointSnapshotRef = useRef(liveEndpointSnapshot);
  const retainLiveSnapshotRef = useRef(retainLiveSnapshot);
  useLayoutEffect(() => { liveEndpointSnapshotRef.current = liveEndpointSnapshot; }, [liveEndpointSnapshot]);
  useLayoutEffect(() => { retainLiveSnapshotRef.current = retainLiveSnapshot; }, [retainLiveSnapshot]);
  const liveViewActive = liveTarget !== null && selectedHistory === null && offlineKey === null;
  const exitedDisplay = liveViewActive && exitedEndpoint && activeDevice && exitedEndpoint.deviceId === activeDevice.deviceId ? exitedEndpoint : null;
  const displayEndpoint = activeEndpoint ?? exitedDisplay ?? (liveViewActive
    && retainLiveSnapshot
    && activeDevice
    && liveEndpointSnapshot?.deviceId === activeDevice.deviceId
    ? liveEndpointSnapshot
    : null);
  const endpointDraftKey = displayEndpoint ? `${displayEndpoint.deviceId}\u0000${displayEndpoint.endpointId}` : "";
  const knownSession = offlineKey ? offlineKey.split("\u0000") : undefined;
  const draftSession = knownSession?.[2] ?? (displayEndpoint && draftSessions[`${endpointDraftKey}\u0000${displayEndpoint.runtimeInstanceId}`])
    ?? (liveSession && liveSession.deviceId === liveTarget?.deviceId && liveSession.endpointId === liveTarget.endpointId ? liveSession.sessionId : liveTarget?.preview?.sessionId ?? null);
  const draftAddress = knownSession ?? (liveTarget && [liveTarget.deviceId, liveTarget.endpointId]);
  const draftKey = draftAddress && draftSession ? sessionDraftKey(draftAddress[0], draftAddress[1], draftSession)
    : displayEndpoint ? JSON.stringify([displayEndpoint.deviceId, displayEndpoint.endpointId, displayEndpoint.runtimeInstanceId, null]) : "";
  const [inlinePanel, setInlinePanel] = useState({ scopeKey: draftKey, active: false });
  const onInlinePanelActiveChange = useCallback((active: boolean) => {
    setInlinePanel(previous => !active && previous.scopeKey !== draftKey ? previous : { scopeKey: draftKey, active });
  }, [draftKey]);
  const [activeQueueScope, setActiveQueueScope] = useState<string | null>(null);
  const onQueuedDrawerActiveChange = useCallback((active: boolean) => {
    setActiveQueueScope(previous => active ? draftKey : previous === draftKey ? null : previous);
  }, [draftKey]);
  useLayoutEffect(() => { if (draftKeyRef.current !== draftKey) { draftVersionRef.current += 1; draftKeyRef.current = draftKey; } }, [draftKey]);
  const piWorking = displayEndpoint?.working === true;
  useLayoutEffect(() => { piWorkingRef.current = piWorking; }, [piWorking]);
  const draft = drafts[draftKey] ?? "";
  const activeThinking = reportedThinking ?? safeThinkingLevel(displayEndpoint?.thinking);
  const workspaceVisibleRef = useRef(!settingsRoute.open);
  useLayoutEffect(() => { workspaceVisibleRef.current = !settingsRoute.open; }, [settingsRoute.open]);
  const workspaceVisible = useCallback(() => workspaceVisibleRef.current, []);
  const getQueueWriteScope = useCallback(() => {
    const channel = channelRef.current;
    if (!channel || channel.closed || helloRequestRef.current !== null || isSwitchPending() || launchRef.current
      || !workspaceVisibleRef.current || !sendReadyRef.current || timelineRuntimeRef.current.replacing
      || reloadBlocksChat(pendingActionRef.current) || withdrawBlocksChat(pendingActionRef.current)) return null;
    const scope = getCurrentLiveScope(channel);
    return scope && !blocksWritesRef.current(scope) ? { channel, scope } : null;
  }, [getCurrentLiveScope, isSwitchPending, pendingActionRef, timelineRuntimeRef]);
  const readQueueDraft = useCallback(() => {
    const current = getQueueWriteScope();
    if (!current) return null;
    const { scope, channel } = current;
    const key = sessionDraftKey(scope.deviceId, scope.endpointId, scope.sessionId);
    if (draftKeyRef.current !== key) return null;
    return { scope, channel, key, text: draftsRef.current[key] ?? "", version: draftVersionsRef.current.get(key) ?? 0,
      viewVersion: draftVersionRef.current, navigation: navigationSourceRef.current };
  }, [getQueueWriteScope]);
  const writeQueueDraft = useCallback((key: string, text: string) => {
    draftVersionRef.current += 1;
    if ((draftsRef.current[key] ?? "") !== text) setDraftFor(key, text);
  }, [setDraftFor]);
  const notifyQueue = useCallback((message: string) => operationNotifications.notify(message, { kind: "info", sessionScoped: true }), [operationNotifications]);
  const { prepare: prepareQueueCancel, accept: acceptQueueCancels, forget: forgetQueueCancel, resetConnection: resetQueueConnection,
    restore: restoreQueuedDraft, discard: discardQueuedDraft, forDraft: queueRestoresFor } = useQueuedRestore({
    composer: attachmentComposer, readDraft: readQueueDraft, writeDraft: writeQueueDraft, notify: notifyQueue,
  });
  const getActiveQueueGroup = useCallback(() => {
    const runtime = timelineRuntimeRef.current;
    const execution = executionRef.current;
    if (!execution?.group_id || execution.session_id !== runtime.currentScope?.sessionId || stopRequestRef.current
      || runtime.formalEvents().some(event => event.kind === "run_end" && event.group_id === execution.group_id)) return undefined;
    return execution.group_id;
  }, [executionRef, stopRequestRef, timelineRuntimeRef]);
  const getQueueGroup = useCallback(() => !configurationBusy() && getQueueWriteScope() ? getActiveQueueGroup() : undefined, [configurationBusy, getActiveQueueGroup, getQueueWriteScope]);
  const sessionDeviceId = liveViewActive ? activeDevice?.deviceId ?? null : null;
  const pairingPresence = useMemo(() => derivePairingPresence(devices, endpoints, new Set(onlineDevices.keys())), [devices, endpoints, onlineDevices]);
  useEffect(() => {
    relaySelectionRef.current = {
      deviceId: activeDevice?.deviceId ?? null,
      endpointId: activeEndpoint?.endpointId ?? liveEndpointSnapshot?.endpointId ?? null,
    };
  }, [activeDevice?.deviceId, activeEndpoint?.endpointId, liveEndpointSnapshot?.endpointId]);

  const clearSessionConnection = useCallback((options?: { preserveWorkspace?: boolean; switching?: boolean }) => {
    workspaceTransition.disconnect(options?.preserveWorkspace);
    endFirstOutput();
    const bound = attachmentComposer.boundScope();
    const context = channelContextRef.current ?? (bound ? interruptedContext.current : null);
    const matches = context && bound && context.deviceId === bound.deviceId && context.endpointId === bound.endpointId
      && context.runtimeInstanceId === bound.runtimeInstanceId && context.channel.channelId === bound.channelId;
    interruptedContext.current = !options?.switching && matches ? context : null;
    const online = context && !context.channel.closed && helloRequestRef.current === null && connectionRef.current === 'online';
    const park = options?.switching && context && (matches || online && !pendingActionRef.current) ? parkTimeline(matches ? bound : undefined) : null;
    if (park && context) {
      const synchronized = !!online && park.synchronized;
      if (!synchronized) attachmentComposer.disconnect();
      if (matches && !attachmentComposer.park(bound)) configurationSends.settle(context.channel, false);
      background.retain({ ...park, context, status: sessionStatusController.current, execution: executionRef.current },
        { synchronized, scope: matches ? bound : undefined });
      sessionStatusController.current = new SessionStatusController(id);
      setStatusController(sessionStatusController.current);
    } else {
      endDisplayBatch(timelineRuntimeRef.current, 'leave');
      // 配置关闭会同步通知待发送队列。让已完成读回的上传先进入断线保护。
      attachmentComposer.disconnect();
      sessionStatusController.current.disconnect();
    }
    if (options?.switching) clearConfirmation();
    setPmBinding(undefined);
    toolDetailsSupportedRef.current = false;
    setNegotiatedToolDetails(null);
    toolDetailsHelloRetriedRef.current = false;
    connectionGenerationRef.current += 1;
    resetQueueConnection();
    clearAgentRetry();
    if (!park) channelRef.current?.close();
    channelRef.current = null;
    channelContextRef.current = null;
    helloRequestRef.current = null;
    clearCommandCatalog();
    pingRequestRef.current = null;
    setPingState("idle");
    setModelFeedback(null);
    clearModelThinkingLevels();
    operationNotifications.clearSession({ toastsOnly: true });
    extensionInfoRequestRef.current = null;
    disconnectActions();
    setModelsStatus((current) => current === "loading" ? "error" : current);
    setCompactionActivity((current) => current?.status === "running" ? { ...current, status: "unknown" } : current);
    setExtensionVersion(null);
    if (!park) disconnectTimeline();
    else attachmentComposer.disconnect();
  }, [background, configurationSends, clearConfirmation, timelineRuntimeRef, parkTimeline, executionRef, pendingActionRef, workspaceTransition, attachmentComposer, clearAgentRetry, clearCommandCatalog, clearModelThinkingLevels, disconnectActions, disconnectTimeline, endFirstOutput, operationNotifications, resetQueueConnection, sessionStatusController, setNegotiatedToolDetails]);
  useLayoutEffect(() => {
    closeUncommittedLaunchRef.current = () => { clearSessionConnection(); resetWorkspaceSelection(); };
  }, [clearSessionConnection, resetWorkspaceSelection]);
  const finishRetry = useCallback(() => {
    retryPendingRef.current = false;
    retryDeviceIdRef.current = null;
    retryEndpointIdRef.current = null;
    setRetryPending(false);
  }, []);
  const handleRelayControl = useCallback((frame: ControlFrame, relay: import('@/lib/pi-air/relay-client').RelayClient) => {
    // 不等 React 提交离线画面，避免同一批更新里的短暂断线被下一份快照掩盖。
    const lost = applyControl(frame);
    if (lost) background.disconnectDevice(relay, lost);
  }, [applyControl, background]);
  const handleRelayDisconnect = useCallback((retainSnapshot: boolean) => {
    interruptLaunch();
    setRetainLiveSnapshot(retainSnapshot);
    background.disconnect();
    clearSessionConnection();
  }, [background, clearSessionConnection, interruptLaunch]);
  const recoverReaders = useRef<() => void>(undefined);
  const route = useReleaseRoute(startupState === "ready" && !relayBlocked, relayUrl);
  useReleaseCheck(startupState === "ready", operationNotifications.notify, locale === "en");
  const issues = devices.flatMap(device => {
    const issue = protocolIssues.get(device.deviceId);
    if (!issue) return [];
    const name = displayDevice(device);
    return [locale === "en" ? `${name}: ${issue === "last" ? "last seen with an incompatible version" : "incompatible version"}. Update Host or switch Pi Air versions.`
      : `${name}：${issue === "last" ? "上次连接的版本不匹配" : "当前版本不匹配"}，请更新 Host 或切换 Pi Air 版本。`];
  });
  if (route.unsupported) issues.unshift(locale === "en" ? "No compatible Relay. Update Pi Air in Settings." : "当前渠道已不支持此版本，请在设置中更新 Pi Air。");
  if (relayBlocked) issues.unshift(locale === "en" ? "Your saved Relay address is invalid. Save a new address or leave it blank in Settings." : "原 Relay 地址不可用，请在设置中重新填写或留空并保存。");
  const firstIssue = issues[0];
  useEffect(() => { if (firstIssue) operationNotifications.notify(firstIssue, { kind: "info" }); }, [firstIssue, operationNotifications]);
  const {
    relay: controlRelay, retryDiscovery, relayUnavailable,
    relayRef,
    onlineRef,
    relayStatus,
    relayVersion,
    generation: relayConnectionGeneration,
    reconnectNow: reconnectRelayNow,
    resubscribe: resubscribeRelay,
  } = useRelayConnection({
    identity,
    ready: startupState === "ready",
    relayUrl: route.url,
    expectedRelayBuild: route.expectedRelayBuild,
    devices,
    onControl: handleRelayControl, pendingDeviceIds,
    onRecovery: () => { beginRecovery(); recoverReaders.current?.(); },
    onSessionDisconnect: handleRelayDisconnect,
    onAllEndpointsOffline: markAllOffline,
    onRetryFinished: finishRetry,
    setConnection,
    setConnectionFeedback,
  });
  const retryRoute = route.retry;
  useEffect(() => { if (relayUnavailable) retryRoute(); }, [relayUnavailable, retryRoute]);
  const restartSession = useCallback((reason: RestartReason = "other") => {
    setError(null);
    // 分支重握手只撤下投影；首条消息仍由后续握手的完整目标身份与原超时预算把关。
    const attempt = launchRef.current;
    if (reason !== "branch_changed" || attempt?.intent) interruptLaunch();
    else if (attempt?.handoff || attempt?.configExchange?.binding) {
      // 重握手撤回尚未投递的导入；已发配置只读回，不重发写操作。
      rollbackLaunchRef.current(attempt);
      storeLaunch({ ...attempt, handoff: undefined,
        configExchange: attempt.configExchange?.binding ? { step: "list_models", recheck: true } : attempt.configExchange });
    }
    sessionRecoveryStateRef.current.replacementBye();
    preserveWorkspaceRef.current = reason === "session_replaced" && onlineRef.current;
    clearSessionConnection({ preserveWorkspace: preserveWorkspaceRef.current });
    if (!onlineRef.current) { finishRetry(); setConnection("no_network"); return; }
    setConnection("connecting");
    setSessionRestartToken((token) => token + 1);
  }, [clearSessionConnection, finishRetry, interruptLaunch, onlineRef, setError, storeLaunch]);
  const disconnectSession = useCallback(() => {
    interruptLaunch();
    sessionRecoveryStateRef.current.terminalBye();
    clearSessionConnection();
    finishRetry();
    setConnection(onlineRef.current ? "offline" : "no_network");
  }, [clearSessionConnection, finishRetry, interruptLaunch, onlineRef]);
  const retryTargetDeviceId = activeDevice?.deviceId ?? null;
  const retryTargetEndpointId = activeEndpoint?.endpointId ?? null;
  const retrySession = useCallback((force: boolean, deviceId?: string, endpointId?: string) => {
    if (retryPendingRef.current && !force || connection === "connecting" && !force) return;
    if (force) { retryPendingRef.current = false; setRetryPending(false); }
    if (!onlineRef.current) { finishRetry(); setConnectionFeedback("network"); setConnection("no_network"); return; }
    setError(null);
    retryPendingRef.current = true;
    retryDeviceIdRef.current = deviceId ?? retryTargetDeviceId;
    const targetEndpointId = endpointId ?? retryTargetEndpointId ?? liveEndpointSnapshot?.endpointId ?? null;
    retryEndpointIdRef.current = targetEndpointId;
    setRetryPending(true);
    sessionRecoveryStateRef.current.userRecover();
    clearSessionConnection();
    setConnectionFeedback("relay");
    setConnection("connecting");
    const relay = relayRef.current;
    if (!relay || relay.state !== "open") {
      reconnectRelayNow();
      return;
    }
    if (!targetEndpointId) {
      if (!resubscribeRelay()) { finishRetry(); setConnection("offline"); }
      return;
    }
    setSessionRestartToken((token) => token + 1);
  }, [clearSessionConnection, connection, finishRetry, liveEndpointSnapshot?.endpointId, onlineRef, reconnectRelayNow, relayRef, resubscribeRelay, retryTargetDeviceId, retryTargetEndpointId, setError]);
  const retryCurrentSession = useCallback(() => retrySession(false), [retrySession]);
  const wireOwnerId = identity ? publicKeyToRelayId(identity.publicKey) : null;
  const pairingScope = JSON.stringify([wireOwnerId, ...devices.map(d => [d.deviceId, d.pairedAt]).sort()]);
  const { historySessions, historyListStatus, refreshHistory, historyReady } = useHistorySessionList({
    deviceId: null, pairingScope,
    allDevices: true,
    onError: reportHistoryFailure,
    onSessionsLoaded: useCallback((sessions) => {
      setSelectedHistory((current) => current ? sessions.find((session) => session.id === current.id) ?? current : null);
    }, []),
  });
  const localSlots = useOfflineHistorySlots(startupState === "ready", refreshHistory, pairingScope);
  const activeSessionKey = liveTarget ? workspaceSessionKey(liveTarget.deviceId, liveTarget.endpointId, liveSession?.sessionId) : null;
  const unified = useUnifiedSessions({ relay: controlRelay?.ownerId === wireOwnerId ? controlRelay : null, devices, onlineDevices, histories: historySessions,
    onHistoryOrderSaved: refreshHistory, offlineSlots: localSlots.slots, selectedKey: clickKey(pendingClick) ?? offlineKey ?? activeSessionKey ?? startupSessionKey });
  const { sessions, online: onlineSessions, offline: offlineSessions, refresh: refreshSlots, deviceReads, getControlClient } = unified;
  useLayoutEffect(() => { recoverReaders.current = refreshSlots; }, [refreshSlots]);
  const pendingPins = useRef(new Map<string, { reader: symbol; finished: boolean; filter: string | null }>());
  const [pinPendingKeys, setPinPendingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const resourceSession = selectedHistory ?? (liveViewActive ? liveSession ?? liveTarget?.preview : null);
  const resourceClient = resourceSession && getControlClient(resourceSession.deviceId);
  const [invalidBranch, setInvalidBranch] = useState<string | null>(null);
  const resourceKey = resourceSession && workspaceSessionKey(resourceSession.deviceId, resourceSession.endpointId, resourceSession.sessionId);
  const mediaRead = resourceSession ? deviceReads.get(resourceSession.deviceId) : undefined;
  const mediaRow = resourceKey ? offlineSessions.find(row => row.key === resourceKey) : undefined;
  const mediaPair = resourceSession && devices.find(device => device.deviceId === resourceSession.deviceId)?.pairedAt;
  const mediaKey = resourceKey && wireOwnerId && mediaPair ? JSON.stringify([wireOwnerId, mediaPair, resourceKey]) : null;
  const mediaLive = liveViewActive && liveSession && activeEndpoint?.online && connection === "online"
    && liveSession.deviceId === liveTarget.deviceId && liveSession.endpointId === liveTarget.endpointId
    && liveSession.deviceId === activeEndpoint.deviceId && liveSession.endpointId === activeEndpoint.endpointId
    && liveSession.runtimeInstanceId === activeEndpoint.runtimeInstanceId && verifiedLiveScope?.channelId === liveSession.channel.channelId
    && verifiedLiveScope.sessionId === liveSession.sessionId ? liveSession : null;
  // discovery 先于槽位刷新到达。当前槽位一旦出现运行代，旧停机记录不能再作为取件证明。
  const mediaRuntime = selectedHistory ? onlineDevices.get(selectedHistory.deviceId)?.endpoints
    .find(endpoint => endpoint.endpoint_id === selectedHistory.endpointId)?.runtime_instance_id : mediaLive?.runtimeInstanceId;
  const mediaSlot = resourceSession ? mediaSlotState(resourceSession, mediaRead, mediaRow, !!selectedHistory, mediaRuntime) : "pending";
  const placement = mediaRead?.slots.find(slot => slot.slot_id === resourceSession?.endpointId);
  const mediaPlacement = placement && JSON.stringify([placement.project_id, placement.workspace?.worktree_id]);
  const managedMedia = selectedHistory ? timelineHistory?.managed : undefined;
  const mediaProof = useMemo((): MediaProof | null => {
    if (!resourceClient || mediaSlot !== "current" || !resourceKey || !mediaPlacement) return null;
    if (managedMedia && workspaceSessionKey(managedMedia.record.deviceId, managedMedia.record.endpointId, managedMedia.record.sessionId) === resourceKey) {
      const { deviceId, leafId } = managedMedia.record;
      return { source: managedMedia.source, client: resourceClient, leafId, placement: mediaPlacement, managedContinuity: !!managedMedia.verifiedTail,
        current: () => managedMedia.source.active && getControlClient(deviceId) === resourceClient };
    }
    if (!mediaLive || !verifiedLiveScope) return null;
    return { source: verifiedLiveScope, client: resourceClient, leafId: verifiedLiveScope.leafId, placement: mediaPlacement,
      current: () => !mediaLive.channel.closed && getCurrentLiveScope(mediaLive.channel)?.sessionId === mediaLive.sessionId
        && helloRequestRef.current === null && getControlClient(mediaLive.deviceId) === resourceClient };
  }, [resourceClient, mediaSlot, resourceKey, mediaPlacement, managedMedia, mediaLive, verifiedLiveScope, getControlClient, getCurrentLiveScope]);
  const media = useMediaAccess(mediaKey, mediaProof, mediaSlot === "invalid" || (!!resourceKey && invalidBranch === resourceKey)
    || (!!resourceClient && mediaSlot === "current" && !!selectedHistory && !!historyError), mediaPlacement);
  const { controller: fileController, tasks: fileTasks, readyRef: filesReadyRef, view: fileView, mediaAccess, onToolReading, toolConnection, invalidateResourceBranch } = useSessionFiles({
    target: resourceSession && resourceClient && invalidBranch !== resourceKey ? { client: resourceClient, deviceId: resourceSession.deviceId,
      endpointId: resourceSession.endpointId, sessionId: resourceSession.sessionId, leafId: resourceSession.leafId } : null,
    ownerId: wireOwnerId, devices, discovery: unified, workspaceVisible, setReading: setReadingDetails, toolDetailsController, media: { ...media, scope: resourceSession ?? null },
  });
  const invalidateResume = useRef<ReturnType<typeof useResumeSends>['sends']['invalidateTarget']>(undefined);
  const invalidateResources = useCallback((scope: TimelineScope) => {
    // 仅使已绑定的发送失效，保留未提交草稿的版本与撤回回填的同通道凭证。
    if (attachmentComposer.hasBoundWork(scope)) attachmentComposer.invalidateTarget(scope);
    invalidateResume.current?.(scope);
    setInvalidBranch(workspaceSessionKey(scope.deviceId, scope.endpointId, scope.sessionId));
    invalidateResourceBranch(scope);
  }, [attachmentComposer, invalidateResourceBranch]);
  useEffect(() => {
    if (!invalidBranch || catchingUp || catchupFailed) return;
    if (selectedHistory && timelineHistory?.status === "ready" || liveSession && !liveSession.channel.closed && connection === "online") {
      queueMicrotask(() => setInvalidBranch(current => current === invalidBranch ? null : current));
    }
  }, [invalidBranch, catchingUp, catchupFailed, selectedHistory, timelineHistory, liveSession, connection]);
  const viewingKey = switching || settingsRoute.open || catchingUp || catchupFailed || timelineDisplayPending ? null
    : selectedHistory && timelineHistory?.status === "ready" ? offlineKey : liveSession && (connection === "online" || !activeEndpoint) ? activeSessionKey : null;
  const pushNotifications = usePushNotifications({ ownerId: wireOwnerId, devices, getControlClient, deviceReads });
  const [noticeDevice, noticeSlot, noticeSession] = (offlineKey ?? activeSessionKey ?? "").split("\0");
  const { completedSessionKeys, completedDeviceIds, noteReply, completion, markerRef, noteNotificationClick } = useBackgroundCompletionNotices({
    ownerId: wireOwnerId, devices, sessions, getControlClient, deviceReads, viewingKey, items: timelineItems, listRef: messageListRef,
    selected: !switching && !settingsRoute.open && noticeSession
      ? { deviceId: noticeDevice, slotId: noticeSlot, sessionId: noticeSession } : null,
  });
  const completionMarker = completion && usesStandaloneCompletionMarker(completion) ? <aside className="pwa-timeline-notice" role="status"
    ref={markerRef} data-completion-id={completion.result_id} data-completion-revision={completion.revision}>
    {completion.kind === "run" ? t.settings.notificationEmpty : completion.reason === "blocked"
      ? t.settings.notificationFaultBlocked : t.settings.notificationFaultStartup}
  </aside> : null;
  const deviceActivity = useMemo(() => deriveDeviceActivity(devices, endpoints, completedDeviceIds), [completedDeviceIds, devices, endpoints]);
  useLayoutEffect(() => {
    blocksWritesRef.current = (target) => {
      if (workspaceTransition.blocks(target)) return true;
      const pending = otherLaunches.find(attempt => attempt.deviceId === target.deviceId && attempt.slot?.slot_id === target.endpointId
        && attempt.slot?.runtime_instance_id === target.runtimeInstanceId) ?? launchRef.current;
      const slot = pending?.slot;
      if (!pending || !slot || pending.deviceId !== target.deviceId || slot.slot_id !== target.endpointId || slot.runtime_instance_id !== target.runtimeInstanceId) return false;
      if (pending.controlClient && getControlClient(target.deviceId) !== pending.controlClient) return true;
      // 列表不作为首发的等待门槛；但同一运行代出现矛盾的工作树身份时不得继续交接。
      const observed = deviceReads.get(target.deviceId)?.slots.find((row) => row.slot_id === slot.slot_id && row.runtime_instance_id === target.runtimeInstanceId);
      return !!observed && observed.workspace?.worktree_id !== slot.workspace?.worktree_id;
    };
  }, [deviceReads, getControlClient, otherLaunches, workspaceTransition]);
  const connectionEndpoint = activeEndpoint;
  const sessionEndpointId = liveViewActive ? connectionEndpoint?.endpointId ?? null : null;
  const sessionRuntimeInstanceId = liveViewActive ? connectionEndpoint?.runtimeInstanceId ?? null : null;
  const sessionOnline = liveViewActive && connectionEndpoint?.online === true;
  const deviceIds = useMemo(() => devices.map((device) => device.deviceId), [devices]);
  const reportControlError = useCallback((code: keyof ReturnType<typeof getMessages>["controlErrors"]) => setError(getMessages().controlErrors[code]), []);
  const launcher = useSessionLauncher({ ownerId: wireOwnerId, deviceIds, getControlClient, refresh: refreshSlots,
    onError: reportControlError, onSettledFailure: handleSettledLaunchFailure });
  const { rememberSessionDetails, rememberSessionName, invalidateSessionDetails } = useHistorySessionDetails({ endpoint: activeEndpoint, runtimeRef: timelineRuntimeRef, channelRef, helloRequestRef, onSaved: refreshHistory, onError: reportHistoryFailure });
  const nameNetworkRef = useRef({ devices, onlineDevices, relay: controlRelay, generation: relayConnectionGeneration });
  useLayoutEffect(() => { nameNetworkRef.current = { devices, onlineDevices, relay: controlRelay, generation: relayConnectionGeneration }; }, [devices, onlineDevices, controlRelay, relayConnectionGeneration]);
  const bindNameScope = useCallback((target: SessionNameTarget): SessionNameScope | null => {
    const network = nameNetworkRef.current;
    const discovery = network.onlineDevices.get(target.deviceId);
    if (network.relay?.state !== "open" || !network.devices.some((device) => device.deviceId === target.deviceId)
      || !discovery?.endpoints.some((endpoint) => endpoint.endpoint_id === target.endpointId && endpoint.runtime_instance_id === target.runtimeInstanceId)) return null;
    return { ...target, generation: network.generation, controlRuntimeId: discovery.controlRuntimeId };
  }, []);
  const recordSessionName = useCallback((target: SessionNameTarget & { leafId: string | null }, name: string | undefined, after = Infinity) => {
    const scope = bindNameScope(target);
    if (!scope) return;
    const key = sessionNameEndpointKey(scope);
    const previous = sessionNamesRef.current.get(key);
    if (previous && matchesSessionNameScope(previous.scope, scope) && previous.revision > after) return;
    const observation = { scope, name: name?.trim() || undefined, revision: ++sessionNameRevisionRef.current };
    sessionNamesRef.current.set(key, observation);
    setSessionNames(new Map(sessionNamesRef.current));
    rememberSessionName(target, observation.name, () => {
      const current = bindNameScope(target);
      return current !== null && matchesSessionNameScope(scope, current) && sessionNamesRef.current.get(key) === observation;
    });
  }, [bindNameScope, rememberSessionName]);
  const currentNameObservation = (target: SessionNameTarget) => {
    const observation = sessionNames.get(sessionNameEndpointKey(target));
    if (controlRelay && observation && observation.scope.generation === relayConnectionGeneration
      && observation.scope.controlRuntimeId === onlineDevices.get(target.deviceId)?.controlRuntimeId
      && observation.scope.runtimeInstanceId === target.runtimeInstanceId && observation.scope.sessionId === target.sessionId) return observation;
    return undefined;
  };
  const onlineRowsRef = useRef(onlineSessions);
  useLayoutEffect(() => { onlineRowsRef.current = onlineSessions; }, [onlineSessions]);
  const canWriteSessionName = useCallback((target: SessionNameScope) => {
    const known = onlineRowsRef.current.find((row) => row.deviceId === target.deviceId && row.slotId === target.endpointId
      && row.endpoint?.runtime_instance_id === target.runtimeInstanceId && row.sessionId === target.sessionId);
    const bound = bindNameScope(target);
    if (!known?.liveReady || known.liveness !== "online" || !bound || !matchesSessionNameScope(target, bound)
      || !getControlClient(target.deviceId) || blocksWritesRef.current(target) || isSwitchPending() || launchRef.current) return false;
    const context = channelContextRef.current;
    if (context?.deviceId !== target.deviceId || context.endpointId !== target.endpointId || context.runtimeInstanceId !== target.runtimeInstanceId) return true;
    return !blockingSessionAction(pendingActionRef.current) && !stopRequestRef.current && !timelineRuntimeRef.current.replacing
      && (helloRequestRef.current !== null || timelineRuntimeRef.current.currentScope?.sessionId === target.sessionId);
  }, [bindNameScope, getControlClient, isSwitchPending, pendingActionRef, stopRequestRef, timelineRuntimeRef]);
  const renameChannelId = useRef(id());
  const renameJobRef = useRef<{ controller: AbortController; authorize: () => boolean } | null>(null);
  const renameSessionOnHost = useCallback(async (scope: SessionNameScope, name: string, sessionIsCurrent: () => boolean = () => true) => {
    const relay = nameNetworkRef.current.relay;
    const authorize = () => nameNetworkRef.current.relay === relay && canWriteSessionName(scope) && sessionIsCurrent();
    if (!relay || !authorize() || renameJobRef.current) throw new Error("Session rename is not available");
    const controller = new AbortController();
    const job = { controller, authorize };
    renameJobRef.current = job;
    let revision = sessionNameRevisionRef.current;
    try {
      const result = await requestSessionName({ relay, target: scope, name, channelId: renameChannelId.current, nextId: id, authorize, signal: controller.signal,
        onSend: () => { revision = sessionNameRevisionRef.current; } });
      if (!authorize()) throw new Error("Session rename is not current");
      recordSessionName({ ...scope, leafId: result.leafId }, result.name, revision);
    } finally { if (renameJobRef.current === job) renameJobRef.current = null; }
  }, [canWriteSessionName, recordSessionName]);
  useLayoutEffect(() => {
    const job = renameJobRef.current;
    if (job && !job.authorize()) job.controller.abort();
  });
  useEffect(() => () => { renameJobRef.current?.controller.abort(); }, []);
  useLayoutEffect(() => {
    const relay = controlRelay;
    if (!relay) return;
    return relay.on("route", (route) => {
      if (route.purpose !== "session" || route.target.kind !== "session") return;
      const { endpoint_id, runtime_instance_id } = route.target;
      const context = channelContextRef.current;
      // 当前对话沿用已有通道过滤与叶节点核对；只有未打开的行由列表核对身份。
      if (context?.deviceId === route.device_id && context.endpointId === endpoint_id && context.runtimeInstanceId === runtime_instance_id
        && helloRequestRef.current === null) return;
      const row = onlineRowsRef.current.find((candidate) => candidate.liveReady && candidate.deviceId === route.device_id
        && candidate.slotId === endpoint_id && candidate.endpoint?.runtime_instance_id === runtime_instance_id);
      if (!row?.sessionId || !getControlClient(row.deviceId)) return;
      const frame = readSessionNameBroadcast(route, relay.ownerId);
      if (frame?.session_id !== row.sessionId) return;
      recordSessionName({ deviceId: row.deviceId, endpointId: endpoint_id, runtimeInstanceId: runtime_instance_id, sessionId: frame.session_id, leafId: frame.leaf_id }, frame.session_name);
    });
  }, [controlRelay, getControlClient, recordSessionName]);
  // 转入后台或卸载前记下当前会话的位置：主屏 PWA 在后台随时可能被系统回收，之后不再有机会保存。
  useEffect(() => {
    const hidden = () => { if (document.hidden) rememberSessionPosition(); };
    window.addEventListener("pagehide", rememberSessionPosition);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", rememberSessionPosition);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [rememberSessionPosition]);
  const preparedPreview = useRef<TimelinePreview | undefined>(undefined);
  useLayoutEffect(() => { if (!switching) preparedPreview.current = undefined; }, [switching]);
  const openHistory = useCallback((history: TimelineSessionSummary, managed?: ManagedHistoryView) => {
    const sameView = managed && resourceKey === workspaceSessionKey(history.deviceId, history.endpointId, history.sessionId);
    if (!sameView) { advanceTimelineEntry(); setOwnedLaunch(null); }
    setLiveTarget(null);
    setOfflineKey(workspaceSessionKey(history.deviceId, history.endpointId, history.sessionId));
    setOfflineFallback(null);
    saveWorkspaceSession(workspaceSessionKey(history.deviceId, history.endpointId, history.sessionId));
    rememberSessionPosition();
    clearSessionConnection({ switching: true });
    operationNotifications.clearSession();
    resetActions(); setCompactionActivity(null);
    const token = ++historyLoadTokenRef.current;
    setExitedEndpoint(null);
    setSessionSwitched(false);
    setSelectedHistory(history);
    setHistoryError(null);
    const page = managed ?? preparedPreview.current;
    preparedPreview.current = undefined;
    void openTimelineHistory({ deviceId: history.deviceId, endpointId: history.endpointId, sessionId: history.sessionId }, undefined, refreshHistory, page).then((status) => {
      if (status === "error" && token === historyLoadTokenRef.current) setHistoryError("Could not read the saved conversation.");
    });
  }, [advanceTimelineEntry, clearSessionConnection, openTimelineHistory, operationNotifications, refreshHistory, rememberSessionPosition, resetActions, resourceKey, saveWorkspaceSession]);
  const previewTarget = useCallback((row?: UnifiedSession) => {
    const read = row && deviceReads.get(row.deviceId);
    return read?.controlReady && !read.slotsLoading && !read.slotError && row?.liveReady && row.sessionId && row.endpoint
      && row.hasLocalHistory && row.slot?.runtime_instance_id === row.endpoint.runtime_instance_id
      ? { deviceId: row.deviceId, endpointId: row.endpoint.endpoint_id, sessionId: row.sessionId } : null;
  }, [deviceReads]);
  const prepareSwitch = (row?: UnifiedSession) => {
    if (row && background.has(row)) { preparedPreview.current = undefined; return; }
    if (row?.history && !row.endpoint) {
      // 受管历史回看时仍等最新边界核验，不提前落到旧位置。
      const verifyPosition = row.liveness === "stopped" && sessionPositions.get(row.key)?.anchorEvent;
      preparedPreview.current = verifyPosition ? undefined : readTimelinePreview(row.history, "history");
      return;
    }
    const target = previewTarget(row);
    preparedPreview.current = target ? readTimelinePreview(target) : undefined;
  };
  const openLiveEndpoint = useCallback((deviceId: string, endpointId: string, { keepOptimisticTimeline = false } = {}) => {
    if (liveTarget?.deviceId === deviceId && liveTarget.endpointId === endpointId && !exitedEndpoint) return;
    const row = onlineRowsRef.current.find(item => item.deviceId === deviceId && item.endpoint?.endpoint_id === endpointId);
    const history = selectedHistoryRef.current;
    const resumed = launchRef.current?.slot;
    const sessionId = resumed?.slot_id === endpointId && launchRef.current?.deviceId === deviceId ? resumed.session_id : row?.sessionId;
    // 同一会话从只读转实时，保留原视口与 Control 读取；预览不授予发送权限。
    const preview = history?.deviceId === deviceId && history.endpointId === endpointId && history.sessionId === sessionId ? history : undefined;
    if (!keepOptimisticTimeline && !preview) advanceTimelineEntry();
    rememberSessionPosition();
    clearSessionConnection({ switching: true });
    resetWorkspaceSelection(!!preview || keepOptimisticTimeline);
    if (!preview && (!row || !background.has(row))) switchLiveTimeline(keepOptimisticTimeline ? null : previewTarget(row), preparedPreview.current);
    preparedPreview.current = undefined;
    clearModelThinkingLevels();
    if (onlineRef.current) setConnection("connecting");
    setLiveTarget({ deviceId, endpointId, preview });
    if (exitedEndpoint) setSessionRestartToken((token) => token + 1);
  }, [advanceTimelineEntry, background, clearSessionConnection, clearModelThinkingLevels, exitedEndpoint, liveTarget, onlineRef, previewTarget, rememberSessionPosition, resetWorkspaceSelection, switchLiveTimeline]);
  const openOfflineRow = useCallback((row: UnifiedSession) => {
    if (row.history) { openHistory(row.history); return; }
    advanceTimelineEntry();
    rememberSessionPosition();
    clearSessionConnection({ switching: true });
    resetWorkspaceSelection();
    setOfflineKey(row.key);
    setOfflineFallback(row);
    if (row.sessionId) saveWorkspaceSession(row.key);
  }, [advanceTimelineEntry, clearSessionConnection, openHistory, rememberSessionPosition, resetWorkspaceSelection, saveWorkspaceSession]);
  useEffect(() => {
    if (pendingClick || !startupSelectionPending.current || startupState !== "ready" || historyListStatus === "loading" || historyListStatus === "idle" || !devices.length) return;
    const relayUnavailable = relayStatus === "no_network" || relayStatus === "offline" || relayStatus === "retrying";
    const preferredDeviceId = startupSessionKey?.split("\u0000", 1)[0];
    if (!relayUnavailable && preferredDeviceId && devices.some((device) => device.deviceId === preferredDeviceId)) {
      if (!snapshotDeviceIds.includes(preferredDeviceId) || deviceReads.get(preferredDeviceId)?.slotsLoading) return;
    }
    if (!relayUnavailable && !onlineSessions.some((row) => row.endpoint) && !devices.every((device) => snapshotDeviceIds.includes(device.deviceId))) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || !startupSelectionPending.current) return;
      startupSelectionPending.current = false;
      const saved = sessions.find((row) => row.key === startupSessionKey);
      setStartupSessionKey(null);
      // 点击核验失败只恢复另一个已保存的会话，不回落到未核验的目标或复用槽位。
      const candidate = startupClick ? (saved?.key === clickKey(startupClick) ? undefined : saved)
        : saved ?? onlineSessions.find((row) => row.endpoint);
      if (candidate?.endpoint) openLiveEndpoint(candidate.deviceId, candidate.endpoint.endpoint_id);
      else if (candidate) openOfflineRow(candidate);
    });
    return () => { cancelled = true; };
  }, [deviceReads, devices, historyListStatus, sessions, onlineSessions, openLiveEndpoint, openOfflineRow, pendingClick, relayStatus, snapshotDeviceIds, startupClick, startupSessionKey, startupState]);
  const bindConfiguration = useCallback((scope: TimelineScope, channel: PeerChannel, retained?: RetainedSession) => {
    const status = retained?.status ?? sessionStatusController.current;
    const runtime = retained?.runtime ?? timelineRuntimeRef.current;
    const handshake = background.handshakeFor(channel);
    const current = () => {
      const target = runtime.currentScope;
      // 初次握手后历史可能仍在替换，目录读可以并行；写入和消息交接各自再检查同步门禁。
      return target && !channel.closed && handshake && background.handshakeFor(channel) === handshake
        && target.channelId === channel.channelId && attachmentTargetKey(target) === attachmentTargetKey(scope) ? target : null;
    };
    const active = () => sessionStatusController.current === status && channelRef.current === channel;
    const publish = () => {
      if (!status.configuration) return;
      const view = status.configuration.view;
      if (!active()) {
        const target = current();
        if (target && !runtime.replacing && background.findReadyUpload(attachmentTargetKey(target))?.context.channel === channel
          && !blocksWritesRef.current(target) && view.status === 'success' && !view.unverified && !view.changing
          && status.configuration.actual && !status.configuration.actual.binding?.stale && attachmentComposer.isInterrupted(target)
          && mayResumeLaunch(target, status.configuration)) {
          attachmentComposer.rebind(target, frame => channel.send(frame), channel.sendUpload, 'background');
        }
        return;
      }
      setOnlineConfig(view); setModels(view.models); setModelsStatus(view.status);
      const notice = status.configuration.takeNotice();
      if (!notice) return;
      const feedback = getMessages().operationFeedback;
      const actual = notice.actual;
      const message = !actual ? feedback.configUnconfirmed : notice.kind === 'group' ? feedback.groupIncomplete(actual.binding?.groupName ?? '—')
        : notice.kind === 'adjusted' ? feedback.configConfirmed(actual.model.name, actual.thinking)
        : feedback.modelFallback(actual.model.name, notice.kind === 'unchanged');
      operationNotifications.notify(message, { kind: 'info', sessionScoped: true });
    };
    const confirm = ({ model, thinking, levels, binding }: NonNullable<OnlineConfiguration['actual']>) => {
      if (!current()) return;
      status.syncConfiguration();
      if (!active()) { saveDisplayConfiguration(runtime, { model, thinking, binding: binding ?? null }); return; }
      setPmBinding(binding);
      confirmDisplay(scope, { model, thinking, binding: binding ?? null });
      confirmModelConfiguration(scope, { model, thinking, availableThinkingLevels: levels });
    };
    if (status.configuration) {
      if (status.configuration.actual) confirm(status.configuration.actual);
      publish(); return;
    }
    status.configuration = new OnlineConfiguration({ current, changed: publish, confirmed: confirm,
      send: frame => channel.send(frame), settled: ok => configurationSettled.current(channel, ok) });
    const exchange = retained ? undefined : launchRef.current?.configExchange;
    // 同通道从后台接回可沿用该次读回；断线后的新通道必须重新读取，不能复用旧凭据。
    if (exchange?.confirmed && exchange.binding?.channel === channel && current()) {
      status.configuration.seed(exchange.confirmed);
      if (status.configuration.actual) confirm(status.configuration.actual);
    } else if (!exchange || launchRef.current?.handoff) status.configuration.refresh();
  }, [attachmentComposer, background, confirmDisplay, confirmModelConfiguration, mayResumeLaunch, operationNotifications, timelineRuntimeRef]);





  const receiveLaunchConfiguration = useCallback((frame: ServerFrame, channel: PeerChannel): boolean => {
    const attempt = launchRef.current;
    const exchange = attempt?.configExchange;
    if (!attempt?.cold || !attempt.slot || exchange?.step !== "list_models" || !exchange.requestId || !exchange.binding
      || !("in_reply_to" in frame) || frame.in_reply_to !== exchange.requestId || channel !== exchange.binding.channel) return false;
    const scope = getCurrentLiveScope(channel);
    const preset = attempt.cold.configuration;
    const configuration = exchange.recheck ? { ...preset, expectedModel: preset.overrides.model ?? preset.expectedModel } : preset;
    const confirmed = confirmedLaunchConfig(configuration, frame, attempt.cold.thinking, launchExpectedGroupId(attempt.cold));
    if (!confirmed || !launchScopeMatches(scope, attempt.deviceId, attempt.slot) || scope.channelId !== exchange.binding.scope.channelId
      || attachmentTargetKey(scope) !== attachmentTargetKey(exchange.binding.scope)) {
      failLaunch();
      return true;
    }
    storeLaunch({ ...attempt, configExchange: { ...exchange, step: null, requestId: undefined, confirmed } });
    setPmBinding(confirmed.provider_binding);
    confirmDisplay(scope, { model: confirmed.current ?? null, thinking: confirmed.thinking_level, binding: confirmed.provider_binding ?? null, projectId: attempt.cold.projectId });
    sessionStatusController.current.configuration?.seed(confirmed);
    setModels(confirmed.models);
    setModelsStatus("success");
    confirmModelConfiguration(scope, { model: confirmed.current ?? null, thinking: confirmed.thinking_level,
      availableThinkingLevels: confirmed.available_thinking_levels ?? null }, confirmed.current ?? null);
    return true;
  }, [confirmDisplay, confirmModelConfiguration, failLaunch, getCurrentLiveScope, storeLaunch]);

  const sendExtensionInfoRequest = useCallback((scope: TimelineScope, channel: PeerChannel) => {
    const requestId = id();
    extensionInfoRequestRef.current = requestId;
    if (channel.send({ protocol_version: WIRE_SESSION_VERSION, type: "extension_info_request", id: requestId, channel_id: scope.channelId, session_id: scope.sessionId, leaf_id: scope.leafId })) return;
    if (extensionInfoRequestRef.current === requestId) extensionInfoRequestRef.current = null;
  }, []);

  const sendCommandsRequest = useCallback((scope: TimelineScope, channel: PeerChannel) => {
    const request = { requestId: id(), channel, sessionId: scope.sessionId };
    commandListRequestRef.current = request;
    if (!channel.send({ protocol_version: WIRE_SESSION_VERSION, type: "list_commands", id: request.requestId, channel_id: scope.channelId, session_id: scope.sessionId, leaf_id: scope.leafId })
      && commandListRequestRef.current === request) clearCommandCatalog();
  }, [clearCommandCatalog]);

  const isCurrentReload = useCallback((pending: PendingSessionAction, channel: PeerChannel) => {
    const scope = getCurrentLiveScope(channel);
    return helloRequestRef.current === null && scope?.channelId === channel.channelId && scope.sessionId === pending.sessionId
      && pending.reloadRequest?.connectionGeneration === channelContextRef.current?.generation
      && pending.phase !== "unknown" && Date.now() - pending.startedAt < OPERATION_CONFIRMATION_TIMEOUT_MS;
  }, [getCurrentLiveScope]);

  const receiveWithdrawReply = useCallback((frame: Extract<ServerFrame, { type: "action_ok" | "action_error" }>, channel: PeerChannel, pending: PendingSessionAction) => {
    const request = pending.withdrawRequest;
    const scope = getCurrentLiveScope(channel);
    const context = channelContextRef.current;
    if (!request || !scope || !context || helloRequestRef.current !== null || pending.phase === "unknown"
      || Date.now() - pending.startedAt >= OPERATION_CONFIRMATION_TIMEOUT_MS
      || !matchesMessageWithdrawReply(request, pending.id, frame, { ...scope, connectionGeneration: context.generation })) return;
    // 先同步结算旧连接的请求，再回填；紧随其后的 reset 只重建分支投影。
    receiveAction(frame);
    if (frame.type === "action_ok" && frame.phase === "accepted") return;
    const feedback = getMessages().operationFeedback;
    operationNotifications.clearAction(pending.action);
    if (frame.type === "action_error") {
      if (frame.error === SESSION_WITHDRAW_QUEUE_NOT_EMPTY) operationNotifications.show("withdraw-queue-not-empty");
      else if (frame.error === SESSION_WITHDRAW_BUSY || frame.error === SESSION_WITHDRAW_INVALID_TARGET) {
        operationNotifications.notify(frame.error === SESSION_WITHDRAW_BUSY ? feedback.withdrawBusy : feedback.withdrawInvalidTarget, { kind: "info", sessionScoped: true });
      } else operationNotifications.show(actionErrorFeedback(pending.action));
      return;
    }
    if (frame.phase === "cancelled") {
      operationNotifications.notify(feedback.withdrawCancelled, { kind: "info", sessionScoped: true });
      return;
    }
    const snapshot = attachmentComposer.snapshot();
    const fill = draftKeyRef.current === request.draftKey && canRestoreWithdrawDraft(draftsRef.current[request.draftKey] ?? "", snapshot);
    const reusable = frame.draft.attachments;
    let missing = frame.draft.attachments_unavailable;
    if (fill) {
      if (reusable && (snapshot.target !== attachmentTargetKey(scope) || snapshot.capability.status !== "supported"
        || snapshot.capability.uploadScope !== reusable.upload_scope
        || !attachmentComposer.restoreAttachments(withWithdrawPreviews(reusable.items, request.attachments)))) missing = true;
      // reset 会清掉在线目录。只沿用该条正式消息的来源，不用后来加载的同名命令认领旧文本。
      const text = request.skillName && request.text === `/${request.skillName}` ? `${request.text} ` : request.text;
      setDraftFor(request.draftKey, text);
      const prefix = /^\/[^\s/]+ /.exec(text)?.[0];
      if (prefix) setWithdrawnPrefix({ key: request.draftKey, prefix, skill: request.skillName ?? null });
    }
    // 这是发起端的已确认结果，不能被同批 branch reset 的会话通知清理吞掉。
    operationNotifications.notify(missing ? feedback.withdrawAttachmentsUnavailable : fill ? feedback.withdrawCompleted : feedback.withdrawDraftKept,
      { kind: missing || !fill ? "info" : "success" });
  }, [attachmentComposer, getCurrentLiveScope, operationNotifications, receiveAction, setDraftFor]);

  const handleActionReply = useCallback((frame: Extract<ServerFrame, { type: "action_ok" | "action_error" }>, channel: PeerChannel) => {
    const pending = pendingActionRef.current;
    if (pending?.id !== frame.in_reply_to || pending.action !== frame.action) return;
    if (pending.action === "session_message_withdraw") { receiveWithdrawReply(frame, channel, pending); return; }
    const submitted = pending.compactDraft;
    const scope = timelineRuntimeRef.current.currentScope;
    if (isConfigurationAction(pending.action) && (scope?.sessionId !== pending.sessionId || scope.channelId !== channel.channelId)) return;
    if (pending.action === "session_reload") {
      if (!isCurrentReload(pending, channel) || (frame.type === "action_ok" && frame.action === "session_reload" && frame.session_id !== pending.sessionId)) return;
      receiveAction(frame);
      if (frame.type === "action_error") {
        if (frame.error === SESSION_RELOAD_BUSY) operationNotifications.notify(getMessages().operationFeedback.reloadBusy, { kind: "info", sessionScoped: true });
        else {
          operationNotifications.show(actionErrorFeedback(pending.action));
          // SDK 可能已经重载了部分资源，失败时以实际命令目录为准。
          if (frame.error === SESSION_RELOAD_FAILED && scope) sendCommandsRequest(scope, channel);
        }
      } else if (frame.action === "session_reload" && frame.phase === "completed") {
        const reloadDraft = pending.reloadRequest?.draft;
        if (reloadDraft && draftKeyRef.current === reloadDraft.key && (draftVersionsRef.current.get(reloadDraft.key) ?? 0) === reloadDraft.version) {
          setDraftFor(reloadDraft.key, "", "settle");
        }
        operationNotifications.clearAction(pending.action);
        operationNotifications.notify(getMessages().operationFeedback.sessionReloaded, { sessionScoped: true });
      }
      return;
    }
    receiveAction(frame);
    if (frame.type === "action_error") {
      if (pending.action === "model_set") setModelFeedback(getMessages().minimalSession.modelFailed);
      if (pending.action === "session_compact") {
        setCompactionActivity(null);
        operationNotifications.notify(getMessages().operationFeedback.compactIncomplete, { kind: "info" });
      } else operationNotifications.show(actionErrorFeedback(pending.action));
      return;
    }
    operationNotifications.clearAction(pending.action);
    if (scope && frame.action === 'model_set') {
      // 只有最小通道的手动设置仍使用普通动作回执。
      confirmDisplay(scope, { model: frame.model, thinking: frame.thinking_level, binding: frame.provider_binding ?? null });
      confirmModelConfiguration(scope, { model: frame.model, thinking: frame.thinking_level, availableThinkingLevels: undefined });
      setModelFeedback(getMessages().minimalSession.modelUpdated(frame.model.provider, frame.model.id));
    }
    if (frame.action === "session_compact" && frame.phase !== "accepted") {
      setCompactionActivity(frame.phase === "cancelled" ? { sessionId: scope?.sessionId ?? "", status: "cancelled" } : null);
      // 重连复用线上 channel ID：旧请求终态可解除门禁，但不能再改草稿。
      if (frame.phase === "completed" && submitted && selectedHistoryRef.current === null
        && submitted.connectionGeneration === channelContextRef.current?.generation && scope?.sessionId === pending.sessionId && scope.channelId === channel.channelId
        && pending.phase !== "unknown" && Date.now() - pending.startedAt < OPERATION_CONFIRMATION_TIMEOUT_MS
        && draftKeyRef.current === submitted.key && (draftVersionsRef.current.get(submitted.key) ?? 0) === submitted.version) {
        setDraftFor(submitted.key, "", "settle");
      }
    }
  }, [confirmDisplay, confirmModelConfiguration, isCurrentReload, operationNotifications, pendingActionRef, receiveAction, receiveWithdrawReply, sendCommandsRequest, setDraftFor, timelineRuntimeRef]);

  const handleServerFrame = useCallback((frame: ServerFrame, context: ConnectionContext) => {
    const current = channelContextRef.current;
    if (!current || current.generation !== context.generation || current.deviceId !== context.deviceId || current.endpointId !== context.endpointId || current.runtimeInstanceId !== context.runtimeInstanceId || channelRef.current !== context.channel || relayRef.current !== context.relay) return;
    if ("target_channel_id" in frame && frame.target_channel_id !== context.channel.channelId) return;
    if (frame.type === "workspace_switch") {
      const scope = timelineRuntimeRef.current.currentScope;
      const active = helloRequestRef.current === null && scope?.channelId === context.channel.channelId && selectedHistoryRef.current === null;
      workspaceTransition.receive(frame, context, active ? scope : null, attachmentComposer, draftsRef.current, draftVersionsRef.current);
      return;
    }
    if (frame.type === "session_name_changed") {
      const scope = timelineRuntimeRef.current.currentScope;
      // 命名记录会推进 Pi 的原生叶节点，但标题本身不属于某个分支。
      if (helloRequestRef.current === null && scope?.channelId === context.channel.channelId && scope.sessionId === frame.session_id) {
        recordSessionName({ ...scope, leafId: frame.leaf_id }, frame.session_name);
      }
      return;
    }
    if (frame.type === "execution_state") {
      const scope = timelineRuntimeRef.current.currentScope;
      // 后台写入的原生记录也会推进叶节点；不以此快照替换时间线的叶或投递作用域。
      if (toolDetailsSupportedRef.current && helloRequestRef.current === null && scope?.channelId === context.channel.channelId && scope.sessionId === frame.session_id) {
        observeQueueExecution(frame);
      }
      return;
    }
    if (frame.type === "session_reloaded") {
      const scope = getCurrentLiveScope(context.channel);
      if (toolDetailsSupportedRef.current && helloRequestRef.current === null && scope?.channelId === context.channel.channelId && scope.sessionId === frame.session_id) {
        sendCommandsRequest({ ...scope, leafId: frame.leaf_id }, context.channel);
      }
      return;
    }
    if (receiveLaunchConfiguration(frame, context.channel)) return;
    if (receiveAgentRetry(frame, context.channel)) return;
    if (frame.type === "commands_list" || frame.type === "protocol_error") {
      const expected = commandListRequestRef.current;
      const scope = timelineRuntimeRef.current.currentScope;
      if (expected?.requestId === frame.in_reply_to && expected?.channel === context.channel
        && scope?.channelId === context.channel.channelId && scope.sessionId === expected.sessionId) {
        clearCommandCatalog();
        if (frame.type === "commands_list") setCommandCatalog({ scope, commands: frame.commands, truncated: frame.truncated });
        return;
      }
      if (frame.type === "commands_list") return;
    }
    if (sessionStatusController.current.configuration?.receive(frame)) return;
    if (frame.type === "pong") {
      if (sessionStatusController.current.receive(frame, context.channel)) return;
      const expected = pingRequestRef.current;
      if (expected?.channelId === context.channel.channelId && frame.target_channel_id === expected.channelId && frame.in_reply_to === expected.requestId) {
        pingRequestRef.current = null;
        setPingState("success");
      }
      return;
    }
    if (sessionStatusController.current.channelExpired(frame, context.channel)) { restartSession(); return; }
    const previousStatus = sessionStatusController.current.getSnapshot();
    if (sessionStatusController.current.receive(frame, context.channel)) {
      const nextStatus = sessionStatusController.current.getSnapshot();
      if (nextStatus !== previousStatus && nextStatus.kind === 'ready') {
        const { model, thinking_level, provider_binding: binding } = nextStatus.status;
        setPmBinding(binding);
        const scope = timelineRuntimeRef.current.currentScope;
        if (scope) confirmDisplay(scope, { model, thinking: thinking_level, binding: binding ?? null }, nextStatus);
        if (scope && model && !sessionStatusController.current.configuration?.actual?.levels) {
          confirmModelConfiguration(scope, { model, thinking: thinking_level ?? null, availableThinkingLevels: null });
        }
      }
      return;
    }
    if (frame.type === "protocol_error" && frame.code === "protocol_upgrade_required" && helloRequestRef.current !== null
      && frame.in_reply_to === helloRequestRef.current && !toolDetailsHelloRetriedRef.current) {
      toolDetailsHelloRetriedRef.current = true;
      const requestId = id();
      helloNameRevisionRef.current = sessionNameRevisionRef.current;
      helloRequestRef.current = requestId;
      if (!context.channel.send({ protocol_version: WIRE_SESSION_VERSION, type: "session_hello", id: requestId, channel_id: context.channel.channelId, tool_details: 1 })) interruptLaunch();
      return;
    }
    if (frame.type === "protocol_error" && helloRequestRef.current !== null && frame.in_reply_to === helloRequestRef.current) {
      helloRequestRef.current = null;
      const attempt = launchRef.current;
      interruptLaunch();
      // 首发中断已有专门提示，不再让通用协议错误覆盖。
      if (attempt && (attempt.text.trim() || attempt.files.length)) return;
    }
    if (attachmentComposer.receive(frame)) return;
    if (frame.type === "protocol_error") {
      const consumed = timelineRuntimeRef.current.consumeDeliveryStatusError(frame);
      if (consumed) { applyTimelineChange(consumed); return; }
    }
    if (frame.type === "reset" || frame.type === "bye") {
      const scope = timelineRuntimeRef.current.currentScope;
      if (!scope || scope.sessionId !== frame.session_id) return;
      // 原生会话换代由当前端点宣布；最后几个叶节点在另一标签尚未到达，也要退出旧会话。
      if (frame.type === "bye" && frame.reason !== "session_replaced" && scope.leafId !== frame.leaf_id) return;
      clearCommandCatalog();
      operationNotifications.clearSession();
      sessionStatusController.current.disconnect(false);
      if (frame.type === "reset" && frame.reason === "branch_changed") invalidateDisplayContext(timelineRuntimeRef.current);
      if (frame.type === "reset" || frame.reason === "session_replaced") {
        clearConfirmation();
        endDisplayBatch(timelineRuntimeRef.current, 'invalidate');
        invalidateResources(scope);
      }
    }
    const recoveryAction = recoverServerFrame(frame, {
      invalidateScope: () => invalidateTimelineScope((frame.type === "reset" || frame.type === "bye") && frame.reason === "session_replaced"),
      rehello: () => restartSession(frame.type === "reset" && (frame.reason === "branch_changed" || frame.reason === "session_replaced") ? frame.reason : "other"),
      reconnect: () => restartSession("session_replaced"),
      disconnect: disconnectSession,
    });
    if (recoveryAction !== "ignore") return;
    if (frame.type === "session_ready") {
      if (frame.in_reply_to !== helloRequestRef.current) return;
      const scope: TimelineScope = { deviceId: context.deviceId, endpointId: context.endpointId, runtimeInstanceId: context.runtimeInstanceId, sessionId: frame.session_id, leafId: frame.leaf_id, selfSenderRef: frame.self_sender_ref, channelId: context.channel.channelId };
      const coldAttempt = launchRef.current?.cold ? launchRef.current : null;
      if (coldAttempt?.slot && !launchScopeMatches(scope, coldAttempt.deviceId, coldAttempt.slot)) { failLaunch(); return; }
      helloRequestRef.current = null;
      clearCommandCatalog();
      clearModelThinkingLevels();
      commitModelConfiguration(EMPTY_MODEL_CONFIGURATION);
      toolDetailsSupportedRef.current = frame.tool_details === 1;
      setNegotiatedToolDetails(frame.tool_details === 1);
      const pending = pendingActionRef.current;
      if (pending && pending.sessionId !== frame.session_id) resetActions();
      setCompactionActivity((current) => current?.sessionId === frame.session_id ? current : null);
      resetQueueConnection();
      observeQueueExecution(frame);
      // 同一 Pi 进程经扩展迁移换了会话：主区跟随真实会话，并在开头标出切换。
      const runtimeKey = `${context.deviceId}\u0000${context.endpointId}\u0000${context.runtimeInstanceId}`;
      const previousSession = lastSessionByRuntimeRef.current.get(runtimeKey);
      lastSessionByRuntimeRef.current.set(runtimeKey, frame.session_id);
      // 首次握手把会话未定期间的暂存文字并入真实键；迁移与重连已有前值，不搬动其他会话的草稿。
      if (previousSession === undefined) {
        const provisionalKey = JSON.stringify([context.deviceId, context.endpointId, context.runtimeInstanceId, null]);
        const sessionKey = sessionDraftKey(context.deviceId, context.endpointId, frame.session_id);
        const migrated = migrateProvisionalDraft(draftsRef.current, sessionKey, provisionalKey, draftVersionsRef.current.get(provisionalKey) ?? 0);
        // 与 setDraftSessions 同一批更新，避免旧键与新键同时可见。
        if (migrated) { draftsRef.current = migrated; setDrafts(migrated); }
      }
      setDraftSessions((current) => current[runtimeKey] === frame.session_id ? current : { ...current, [runtimeKey]: frame.session_id });
      if (previousSession !== undefined && previousSession !== frame.session_id) {
        // 真实换代随握手提交；不等待（也不补播）旧视图退场。
        if (!coldAttempt) advanceTimelineEntry();
        operationNotifications.clearSession();
        setSessionSwitched(true);
      }
      // 同会话仅换分支时不自动聚焦；没有发起撤回的页面继续原来的操作。
      emptySessionFocusRef.current = frame.head_seq === 0 && previousSession !== frame.session_id
        ? `${context.deviceId}\u0000${context.endpointId}\u0000${frame.session_id}` : null;
      // 握手回调可同步触发附件交接；在 React 提交恢复 flags 前先关闭入口。
      sendReadyRef.current = false;
      startLive({ scope, headSeq: frame.head_seq, send: (request) => context.channel.send(request), onHistoryChanged: () => { void refreshHistory(); }, onQueueResync: (reason) => {
        if (channelContextRef.current?.generation !== context.generation) return;
        if (reason === "operation") notifyQueue(getMessages().queued.unknownDelivery);
        restartSession("other");
      }, onBranchMismatch: () => {
        // 与收到 reset(branch_changed) 相同：撤下当前投影并重新握手，按权威分支整段替换本地记录。
        if (channelContextRef.current?.generation !== context.generation) return;
        sessionStatusController.current.disconnect(false);
        clearConfirmation();
        invalidateResources(scope);
        invalidateTimelineScope();
        restartSession("branch_changed");
      } });
      if (frame.tool_details === 1) subscribeSessionStatus(sessionStatusController.current, context.channel, timelineRuntimeRef.current);
      // 等 startLive 登记本地写入代次，再捕获名称的写入身份。
      recordSessionName(scope, frame.session_name, helloNameRevisionRef.current);
      if (frame.tool_details === 1) sendCommandsRequest(scope, context.channel);
      // 无批次时允许先发现能力；原批次的恢复交接等 React 提交真实就绪后再尝试。
      connectionRef.current = "online";
      if (channelRef.current === context.channel) subscribeAgentRetry(context.channel, scope);
      connectReadyAttachments();
      if (workspaceTransition.ready(scope, previousSession, attachmentComposer, draftsRef.current, draftVersionsRef.current, (next) => {
        draftsRef.current = next;
        setDrafts(next);
      })) setSessionSwitched(false);
      const attempt = launchRef.current;
      if (attempt?.slot && !launchScopeMatches(scope, attempt.deviceId, attempt.slot)) interruptLaunch();
      setLiveSession({ deviceId: context.deviceId, endpointId: context.endpointId, sessionId: frame.session_id, runtimeInstanceId: context.runtimeInstanceId, channel: context.channel, readyHeadSeq: frame.head_seq, leafId: frame.leaf_id });
      if (previousSession !== frame.session_id) void refreshSlots(context.deviceId);
      if (!coldAttempt) saveWorkspaceSession(workspaceSessionKey(context.deviceId, context.endpointId, frame.session_id));
      rememberSessionDetails(scope);
      if (frame.tool_details === 1) {
        bindConfiguration(scope, context.channel);
        sendExtensionInfoRequest(scope, context.channel);
      }
      finishRetry();
      setConnectionFeedback(null);
      setConnection("online");
      return;
    }
    if (frame.type === "extension_info") {
      if (frame.in_reply_to !== extensionInfoRequestRef.current) return;
      extensionInfoRequestRef.current = null;
      setExtensionVersion(frame.version);
      return;
    }
    if (frame.type === "protocol_error" && frame.in_reply_to === extensionInfoRequestRef.current) {
      // 诊断请求失败只影响版本展示，不能干扰已建立的会话。
      extensionInfoRequestRef.current = null;
      return;
    }
    if (frame.type === 'models_list') return;
    if (frame.type === "action_ok" || frame.type === "action_error") { handleActionReply(frame, context.channel); return; }
    if (frame.type === "protocol_error" && frame.in_reply_to) {
      if (frame.in_reply_to === stopRequestRef.current?.id) {
        setStopRequest(null); operationNotifications.show("stop-send-failed"); return;
      }

      const pending = pendingActionRef.current;
      if (frame.in_reply_to === pending?.id) {
        if (pending.action === "session_reload" && !isCurrentReload(pending, context.channel)) return;
        if (pending.action === "session_compact") setCompactionActivity(null);
        setPendingAction(null);
        if (pending.action === "model_set") setModelFeedback(getMessages().minimalSession.modelFailed);
        operationNotifications.show(actionErrorFeedback(pending.action));
        return;
      }
    }
    if (frame.type === "cancelled") {
      const stop = stopRequestRef.current;
      if (stop && frame.in_reply_to === stop.id && stop.sessionId === timelineRuntimeRef.current.currentScope?.sessionId) {
        // 仅后台没有 run_end。受理就解除禁用，按钮是否保留仍由实际状态决定。
        setStopRequest(stop.groupId ? { ...stop, accepted: true } : null);
        operationNotifications.clearStop();
      }
      return;
    }
    if (frame.type === "compaction_activity") {
      const scope = timelineRuntimeRef.current.currentScope;
      if (scope?.sessionId !== frame.session_id || scope.leafId !== frame.leaf_id) return;
      if (frame.status === "running") {
        if (pendingActionRef.current?.action !== "session_compact") remoteCompactionPresentationRef.current = false;
        setCompactionActivity({ sessionId: frame.session_id, status: "running" });
      } else if (!remoteCompactionPresentationRef.current) {
        // 成功压缩会重建时间线，旧终态提示随之消失；失败/取消/待确认保留。
        if (frame.status === "completed") {
          setCompactionLedger((current) => ({ ...current, notices: current.notices.filter((notice) => notice.sessionId !== frame.session_id) }));
        }
        setCompactionActivity(frame.status === "completed" ? null : { sessionId: frame.session_id, status: frame.status });
      }
      return;
    }
    if (historyLoaderRef.current?.receive(frame)) return;
    receiveTimelineFrame(frame, {
      runtime: timelineRuntimeRef.current, fragmentAssemblerRef, isCurrent: () => channelRef.current === context.channel,
      applyTimelineChange: (change, reset) => {
        let applied = change;
        const target = timelineRuntimeRef.current.currentScope;
        if (target && change.newLiveEvent) for (const event of change.committed) {
          sessionHandlers.current?.noteReply(workspaceSessionKey(target.deviceId, target.endpointId, target.sessionId), event);
        }
        if (change.cancelledQueued?.length) {
          acceptQueueCancels(change.cancelledQueued);
          applied = { ...change, items: timelineRuntimeRef.current.confirmCancelledRestore(change.cancelledQueued.map(item => item.clientRequestId)).items };
        }
        if (change.queueError) {
          if ("in_reply_to" in frame && frame.in_reply_to) forgetQueueCancel(frame.in_reply_to);
          const q = getMessages().queued;
          notifyQueue(change.queueError === "not_applied" ? q.notApplied : q.unknownDelivery);
        }
        applyTimelineChange(applied, reset);
        if (change.handledCommand) {
          deliveryQueriesRef.current.checked.delete(change.handledCommand);
          operationNotifications.notify(getMessages().operationFeedback.commandHandled, { kind: "info", sessionScoped: true });
        }
        const stop = stopRequestRef.current;
        if (stop && stopHasEnded(stop, applied.items)) { setStopRequest(null); operationNotifications.clearStop(); }
        connectReadyAttachments();
      },
      receiveRealtimeOutput, setError: reportSessionFailure, setLastSyncedAt, onHistoryChanged: refreshHistory,
    });
  }, [sessionHandlers, clearConfirmation, confirmDisplay, workspaceTransition, acceptQueueCancels, advanceTimelineEntry, sessionStatusController, invalidateResources, attachmentComposer, clearCommandCatalog, clearModelThinkingLevels, commitModelConfiguration, connectReadyAttachments, applyTimelineChange, bindConfiguration, confirmModelConfiguration, disconnectSession, failLaunch, finishRetry, forgetQueueCancel, fragmentAssemblerRef, getCurrentLiveScope, handleActionReply, historyLoaderRef, interruptLaunch, invalidateTimelineScope, isCurrentReload, notifyQueue, observeQueueExecution, operationNotifications, pendingActionRef, receiveAgentRetry, receiveLaunchConfiguration, receiveRealtimeOutput, refreshHistory, refreshSlots, relayRef, recordSessionName, rememberSessionDetails, reportSessionFailure, resetActions, resetQueueConnection, restartSession, saveWorkspaceSession, sendCommandsRequest, sendExtensionInfoRequest, setLastSyncedAt, setNegotiatedToolDetails, setPendingAction, setStopRequest, startLive, stopRequestRef, subscribeAgentRetry, timelineRuntimeRef]);

  // bridge、草稿范围与就绪 refs 均已在前面的 layout effects 更新，允许能力回调同步完成原批次交接。
  useLayoutEffect(() => { connectReadyAttachments(); }, [connectReadyAttachments, sendReady, connection, liveSession, onlineConfig]);
  useLayoutEffect(() => {
    sessionHandlers.current = { active: handleServerFrame, noteReply, history: refreshHistory,
      receiveAttachment: (scope, frame) => attachmentComposer.receiveBackground(scope, frame),
      disconnected: (scope, recover) => attachmentComposer.disconnectBackground(scope, recover),
      hasTransfer: scope => attachmentComposer.hasBoundWork(scope),
      onRebound: (entry, scope, handshake) => {
        const channel = entry.context.channel;
        if (background.handshakeFor(channel) !== handshake || !attachmentComposer.isInterrupted(scope) || blocksWritesRef.current(scope)) return;
        bindConfiguration(scope, channel, entry);
      },
      onBranchInvalidated: target => {
        attachmentComposer.invalidateTarget(target);
        invalidateResume.current?.(target);
        fileTasks.invalidate(target);
      },
      canSend: (frame, context) => {
        if ((frame.type === "user_message" || frame.type === "queued_message_steer") && withdrawBlocksChat(pendingActionRef.current, context.generation)) return false;
        return !blocksWritesRef.current({ ...context, sessionId: "session_id" in frame ? frame.session_id : undefined })
          || frame.type === "session_hello" || frame.type === "session_sync" || frame.type === "user_message_observed";
      },
      onMalformed: (reason, context) => { if (channelRef.current === context.channel) reportProtocolFailure(reason); },
    };
  }, [sessionHandlers, handleServerFrame, noteReply, refreshHistory, pendingActionRef, reportProtocolFailure, attachmentComposer, background, bindConfiguration, fileTasks]);


  useLayoutEffect(() => {
    const request = pendingAction?.withdrawRequest;
    const context = channelContextRef.current;
    if (pendingAction?.phase !== "unknown" || pendingActionRef.current !== pendingAction
      || !context || request?.connectionGeneration !== context.generation) return;
    // 回执或预期的 reset 丢失时，只重新读实际分支；绝不重发撤回或在新连接补回填。
    const scope = timelineRuntimeRef.current.currentScope;
    if (scope) invalidateDisplayContext(timelineRuntimeRef.current);
    clearConfirmation();
    invalidateTimelineScope();
    restartSession("branch_changed");
  }, [clearConfirmation, invalidateTimelineScope, pendingAction, pendingActionRef, restartSession, timelineRuntimeRef]);
  useEffect(() => {
    if (stopRequest && stopHasEnded(stopRequest, timelineItems)) { setStopRequest(null); operationNotifications.clearStop(); }
  }, [operationNotifications, setStopRequest, stopRequest, timelineItems]);


  useEffect(() => {
    let cancelled = false;
    const database = getPwaDatabase();
    const removeFailure = database.onOpenFailure((failure) => { if (!cancelled) { setStartupError(describeStartupFailure(failure)); setStartupState("error"); } });
    void (async () => {
      assertBrowserCapabilities();
      const deploymentDefault = readDefaultRelayUrl();
      const db = await openPwaDatabase();
      const storedIdentity = await db.identities.get("owner");
      const nextIdentity = storedIdentity ? { privateKey: fromStoredKey(storedIdentity.secretKey), publicKey: fromStoredKey(storedIdentity.publicKey) } : await generateOwnerKeyPair();
      if (!storedIdentity) await db.identities.put({ id: "owner", publicKey: toStoredKey(nextIdentity.publicKey), secretKey: toStoredKey(nextIdentity.privateKey), createdAt: Date.now() });
      const [storedDevices, storedRelay, storedActive] = await Promise.all([listPwaDevices(), db.settings.get(RELAY_SETTING), db.settings.get(WORKSPACE_SESSION_SETTING)]);
      if (cancelled) return;
      setIdentity(nextIdentity);
      setDevices(storedDevices);
      setDefaultRelayUrl(deploymentDefault);
      const saved = releaseRuntime() ? savedRelay(storedRelay?.value, deploymentDefault, location.origin) : storedRelay?.value ?? deploymentDefault;
      setRelayBlocked(saved === null);
      setRelayUrl(saved ?? "");
      setStartupSessionKey(storedActive?.value ?? null);
      setStartupState("ready");
    })().catch((failure: unknown) => { if (!cancelled) { setStartupError(describeStartupFailure(failure)); setStartupState("error"); } });
    return () => { cancelled = true; removeFailure(); };
  }, []);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      const sessionIdentity = sessionDeviceId && sessionEndpointId && sessionRuntimeInstanceId
        ? `${sessionDeviceId}\u0000${sessionEndpointId}\u0000${sessionRuntimeInstanceId}`
        : null;
      // Relay 断线会暂时清空在线列表；保留快照期间不把缺席当作切换目标。
      if (sessionIdentityRef.current !== sessionIdentity && (sessionIdentity !== null || !retainLiveSnapshotRef.current)) {
        sessionStatusController.current.disconnect(false);
        operationNotifications.clearSession();
        sessionRecoveryStateRef.current.replacementBye();
        sessionIdentityRef.current = sessionIdentity;
        resetActions(); setCompactionActivity(null); remoteCompactionPresentationRef.current = false;
        setModels([]); commitModelConfiguration(EMPTY_MODEL_CONFIGURATION); setModelsStatus("idle");
      }
      clearSessionConnection({ preserveWorkspace: preserveWorkspaceRef.current && sessionOnline && !!sessionIdentity });
      preserveWorkspaceRef.current = false;
      if (sessionRecoveryStateRef.current.isTerminal) { setConnection("offline"); return; }
      if (!sessionDeviceId || !sessionEndpointId || !sessionRuntimeInstanceId || !sessionOnline || !identity) {
        setConnection((current) => {
          if (!onlineRef.current) return "no_network";
          if (current === "retrying" || current === "connecting" || retryPendingRef.current) return current;
          return "offline";
        });
        return;
      }
      const relay = relayRef.current;
      if (!relay || relay.state !== "open") { setConnection(onlineRef.current ? "connecting" : "no_network"); return; }
      const generation = connectionGenerationRef.current;
      const contextBase = { generation, deviceId: sessionDeviceId, endpointId: sessionEndpointId, runtimeInstanceId: sessionRuntimeInstanceId, relay };
      const target = onlineRowsRef.current.find(row => row.deviceId === sessionDeviceId && row.endpointId === sessionEndpointId && row.endpoint?.runtime_instance_id === sessionRuntimeInstanceId);
      const retained = background.take(contextBase, relay, target?.sessionId);
      if (retained?.preparation) {
        setConnection('connecting');
        void retained.preparation.then(() => {
          if (!cancelled && generation === connectionGenerationRef.current && relay === relayRef.current) setSessionRestartToken(token => token + 1);
        });
        return;
      }
      if (retained?.ready) {
        const { entry } = retained;
        const { channel } = entry.context;
        const scope = entry.runtime.currentScope!;
        entry.context.generation = generation;
        channelRef.current = channel;
        channelContextRef.current = entry.context;
        sessionStatusController.current = entry.status;
        setStatusController(entry.status);
        const retainedStatus = entry.status.getSnapshot();
        if (retainedStatus.kind === 'ready' && entry.status.isLive(channel, retainedStatus)) {
          const { model, thinking_level, provider_binding } = retainedStatus.status;
          setPmBinding(provider_binding);
          confirmDisplay(scope, { model, thinking: thinking_level, binding: provider_binding ?? null }, retainedStatus);
        }
        toolDetailsSupportedRef.current = true;
        setNegotiatedToolDetails(true);
        restoreTimeline(entry, { send: frame => channel.send(frame), onHistoryChanged: refreshHistory,
          preserveReading: liveTarget?.preview?.sessionId === scope.sessionId,
          onQueueResync: () => { if (channelRef.current === channel) restartSession(); } });
        observeQueueExecution(entry.execution);
        connectionRef.current = "online";
        setConnection("online");
        setConnectionFeedback(null);
        // take 已将后续帧切回前台；同一轮接回仍在上传的客户端，不能等下一次 React 提交。
        if (attachmentComposer.snapshotFor(scope)) attachmentComposer.connect(scope, frame => channel.send(frame), channel.sendUpload);
        setLiveSession({ ...scope, channel, readyHeadSeq: entry.runtime.formalEvents().reduce((max, item) => Math.max(max, item.event_seq ?? 0), 0) });
        saveWorkspaceSession(entry.key);
        subscribeAgentRetry(channel, scope);
        sendCommandsRequest(scope, channel);
        bindConfiguration(scope, channel);
        sendExtensionInfoRequest(scope, channel);
        finishRetry();
        return;
      }
      if (retained) {
        retained.entry.runtime.presenting = true;
        selectRuntime(retained.entry.runtime);
      }
      const context = background.connect(contextBase, sessionChannelIdRef.current);
      const { channel } = context;
      channelRef.current = channel;
      channelContextRef.current = context;
      setConnection("connecting");
      sessionRecoveryStateRef.current.beginConnection();
      const helloId = id();
      helloNameRevisionRef.current = sessionNameRevisionRef.current;
      helloRequestRef.current = helloId;
      if (!channel.send({ protocol_version: WIRE_SESSION_VERSION, type: "session_hello", id: helloId, channel_id: channel.channelId, tool_details: 1 })) {
        setConnection("offline");
        channel.close();
        finishRetry();
      }
    });
    return () => { cancelled = true; };
  }, [attachmentComposer, background, confirmDisplay, liveTarget?.preview?.sessionId, finishRetry, observeQueueExecution, bindConfiguration, refreshHistory, restartSession, restoreTimeline, saveWorkspaceSession, selectRuntime, sendCommandsRequest, sendExtensionInfoRequest, subscribeAgentRetry, sessionStatusController, clearSessionConnection, commitModelConfiguration, identity, onlineRef, operationNotifications, relayConnectionGeneration, relayRef, sessionDeviceId, sessionEndpointId, sessionOnline, sessionRestartToken, sessionRuntimeInstanceId, startupState, resetActions]);

  useEffect(() => {
    const reconcile = () => background.reconcile(controlRelay, new Set(deviceIds), snapshotDeviceIds, sessions, activeSessionKey);
    // 当前会话的握手先登记，再补连本页先前已经打开的会话。
    let cancelled = false;
    queueMicrotask(() => { if (!cancelled) reconcile(); });
    document.addEventListener("visibilitychange", reconcile);
    return () => { cancelled = true; document.removeEventListener("visibilitychange", reconcile); };
  }, [activeSessionKey, background, controlRelay, deviceIds, sessions, snapshotDeviceIds]);

  const sendCommandAction = useCallback((request: ComposerCommandRequest): boolean => {
    const scope = timelineRuntimeRef.current.currentScope; const channel = channelRef.current;
    if ((request.action === "session_compact" || request.action === "session_reload") && (isSwitchPending() || piWorkingRef.current || executionRef.current?.group_id || stopRequestRef.current || timelineRuntimeRef.current.replacing)) {
      const feedback = getMessages().operationFeedback;
      operationNotifications.notify(request.action === "session_compact" ? feedback.compactBusy : feedback.reloadBusy, { kind: "info", sessionScoped: true });
      return false;
    }
    if (!toolDetailsSupportedRef.current && request.action !== "model_set") {
      operationNotifications.notify(getMessages().minimalSession.unavailable, { kind: "info" });
      return false;
    }
    if (launchRef.current || !scope || blocksWritesRef.current(scope) || !channel || channel.closed || connectionRef.current !== "online" || selectedHistoryRef.current || blockingSessionAction(pendingActionRef.current)) return false;
    if (configurationSends.has(channel) || isSwitchPending() || timelineRuntimeRef.current.replacing) return false;
    if (request.action === 'thinking_set' || (request.action === 'model_set' && toolDetailsSupportedRef.current)) {
      const target = { provider: request.provider, id: request.modelId };
      const config = sessionStatusController.current.configuration;
      return !!config && (request.action === 'model_set' ? config.select(target) : config.select(target, request.level, request.resume));
    }
    if (configurationBusy()) return false;
    const requestId = id();
    const base = { protocol_version: WIRE_SESSION_VERSION, id: requestId, channel_id: scope.channelId, session_id: scope.sessionId, leaf_id: scope.leafId };
    let frame: ClientFrame;
    switch (request.action) {
      case "session_reload": frame = { ...base, type: request.action }; break;
      case "session_compact": frame = { ...base, type: request.action, ...(request.instructions !== undefined ? { instructions: request.instructions } : {}) }; break;
      case "model_set": frame = { ...base, type: request.action, provider: request.provider, model_id: request.modelId }; break;
    }
    if (request.action === "session_reload") operationNotifications.clearAction(request.action);
    else setCompactionActivity(null);
    if (request.action === "session_compact") remoteCompactionPresentationRef.current = true;
    if (request.action === 'model_set') setModelFeedback(null);
    setPendingAction({ id: requestId, sessionId: scope.sessionId, action: request.action, phase: "pending", startedAt: Date.now(),
      ...(request.action === "session_compact" && request.draft ? { compactDraft: request.draft } : {}),
      ...(request.action === "session_reload" ? { reloadRequest: { connectionGeneration: connectionGenerationRef.current, draft: request.draft } } : {}) });
    if (!channel.send(frame)) {
      setPendingAction(null);
      if (request.action === "session_compact") remoteCompactionPresentationRef.current = false;
      operationNotifications.show(actionSendFailureFeedback(request.action));
      return false;
    }
    return true;
  }, [configurationBusy, configurationSends, executionRef, isSwitchPending, operationNotifications, pendingActionRef, setPendingAction, stopRequestRef, timelineRuntimeRef]);

  const submitPlainMessage = useCallback((text: string, sourceDraftKey: string, clientRequestId?: string, localCommand?: LocalCommand) => {
    let prepareReported = false;
    const scope = timelineRuntimeRef.current.currentScope;
    if (scope && blocksWritesRef.current(scope)) return "not-handled";
    const resuming = !!clientRequestId && !launchRef.current?.cold;
    const outcome = submitMessage({ text, clientRequestId, localCommand, scope, channel: channelRef.current, online: connectionRef.current === "online",
      historyOpen: selectedHistoryRef.current !== null,
      reloadPending: reloadBlocksChat(pendingActionRef.current) || withdrawBlocksChat(pendingActionRef.current, connectionGenerationRef.current),
      runtime: timelineRuntimeRef.current, queueExpected: (!clientRequestId || resuming) && piWorkingRef.current, following: resuming ? () => false : followingNow,
      capture: captureOwnSend, follow: followOwnSend, apply: applyTimelineChange, onSent: beginFirstOutput,
      onPrepareError: (error) => { prepareReported = true; if (!resuming) reportSessionFailure(error instanceof PendingCapacityError ? error.message
        : error && typeof error === "object" && "invalidPayload" in error
          ? "This message is too large or invalid to send. Shorten it and try again."
          : "Could not send this message. Try again.", "message-send"); } });
    if (outcome === "handled") {
      if (!clientRequestId) setDraftFor(sourceDraftKey, "", "settle");
    } else if (!resuming && !prepareReported) reportSessionFailure("Could not send this message. Try again.", "message-send");
    return outcome;
  }, [applyTimelineChange, beginFirstOutput, captureOwnSend, followOwnSend, followingNow, pendingActionRef, reportSessionFailure, setDraftFor, timelineRuntimeRef]);

  const sendNameCommand = useCallback((command: NonNullable<ReturnType<typeof parseSessionNameCommand>>, scope: TimelineScope, channel: PeerChannel) => {
    const messages = getMessages().chat;
    const notify = (message: string) => operationNotifications.notify(message, { kind: "info", sessionScoped: true });
    if (attachmentComposer.snapshot().items.length) { notify(messages.sessionNameWithAttachments); return; }
    if (command === "invalid") { notify(messages.sessionNameInvalid); return; }
    const target = bindNameScope(scope);
    if (!target || getCurrentLiveScope(channel) !== scope) { notify(messages.sessionNameNeedsLive); return; }
    const version = draftVersionsRef.current.get(draftKey) ?? 0;
    const currentSession = () => getCurrentLiveScope(channel)?.sessionId === scope.sessionId && sendReadyRef.current && !timelineRuntimeRef.current.replacing;
    const clearSubmittedDraft = () => {
      if (currentSession() && draftKeyRef.current === draftKey && (draftVersionsRef.current.get(draftKey) ?? 0) === version && draftsRef.current[draftKey] === draft) setDraftFor(draftKey, "", "settle");
    };
    if (command === "usage") {
      const observation = sessionNamesRef.current.get(sessionNameEndpointKey(target));
      const name = observation && matchesSessionNameScope(observation.scope, target) ? observation.name
        : onlineRowsRef.current.find((row) => row.deviceId === target.deviceId && row.slotId === target.endpointId
          && row.sessionId === target.sessionId && row.endpoint?.runtime_instance_id === target.runtimeInstanceId)?.sessionName;
      notify(name ? messages.currentSessionName(name) : messages.sessionNameUsage);
      clearSubmittedDraft();
      return;
    }
    void renameSessionOnHost(target, command.name, currentSession).then(clearSubmittedDraft, () => {
      if (currentSession()) notify(getMessages().chat.sessionRenameFailed);
    });
  }, [attachmentComposer, bindNameScope, draft, draftKey, getCurrentLiveScope, operationNotifications, renameSessionOnHost, setDraftFor, timelineRuntimeRef]);

  const reloadCurrentSession = useCallback((submittedDraft?: SubmittedCommandDraft) => {
    const feedback = getMessages().operationFeedback;
    const notify = (message: string) => operationNotifications.notify(message, { kind: "info", sessionScoped: true });
    const channel = channelRef.current;
    const scope = channel && getCurrentLiveScope(channel);
    const managed = scope && onlineRowsRef.current.some((row) => row.liveReady && row.deviceId === scope.deviceId && row.slotId === scope.endpointId
      && row.sessionId === scope.sessionId && row.endpoint?.runtime_instance_id === scope.runtimeInstanceId);
    const attachments = attachmentComposer.snapshot();
    if (isSwitchPending() || launchRef.current || !channel || channel.closed || helloRequestRef.current !== null
      || !toolDetailsSupportedRef.current || !managed || !sendReadyRef.current || timelineRuntimeRef.current.replacing) {
      notify(feedback.reloadNeedsLive);
    } else if (attachments.items.length || attachments.active) {
      notify(feedback.reloadWithAttachments);
    } else if (piWorkingRef.current || stopRequestRef.current || renameJobRef.current || blockingSessionAction(pendingActionRef.current)) {
      notify(feedback.reloadBusy);
    } else return sendCommandAction({ action: "session_reload", draft: submittedDraft });
    return false;
  }, [attachmentComposer, getCurrentLiveScope, isSwitchPending, operationNotifications, pendingActionRef, sendCommandAction, stopRequestRef, timelineRuntimeRef]);
  const runMenuCommand = useCallback((action: "session_reload" | "session_compact", prefix?: string) => {
    const version = draftVersionsRef.current.get(draftKey) ?? 0;
    if (draftKeyRef.current !== draftKey || (prefix !== undefined && draftsRef.current[draftKey] !== prefix)) return false;
    const accepted = action === "session_reload" ? reloadCurrentSession() : sendCommandAction({ action });
    if (accepted && prefix !== undefined && draftKeyRef.current === draftKey && (draftVersionsRef.current.get(draftKey) ?? 0) === version) {
      setDraftFor(draftKey, "", "settle");
    }
    return accepted;
  }, [draftKey, reloadCurrentSession, sendCommandAction, setDraftFor]);
  const reloadFromMenu = useCallback((prefix?: string) => runMenuCommand("session_reload", prefix), [runMenuCommand]);

  const takeSendDraft = useCallback((): AttachmentSendContext => {
    const draftVersion = draftVersionsRef.current.get(draftKey) ?? 0;
    const settleText = setDraftFor(draftKey, "", "defer-clear");
    const clearedVersion = draftVersionsRef.current.get(draftKey);
    return { draftKey, draftVersion, settleText,
      restoreText: () => {
        if (draftVersionsRef.current.get(draftKey) !== clearedVersion || draftsRef.current[draftKey]) return false;
        setDraftFor(draftKey, draft, "settle");
        return true;
      },
      onUploaded: (target, file, item) => fileController.uploaded(target, file, item) };
  }, [draft, draftKey, fileController, setDraftFor]);

  useLayoutEffect(() => {
    configurationSettled.current = configurationSends.settle;
    const paired = new Map(devices.map(d => [d.deviceId, d.pairedAt]));
    for (const [device, read] of deviceReads) {
      if (read.slotError === 'unauthorized' || read.projectError === 'unauthorized') paired.delete(device);
    }
    configurationSends.update({ owner: wireOwnerId, paired, rows: sessions,
      blocked: target => blocksWritesRef.current(target),
      foreground: channel => connectionRef.current === 'online' && !selectedHistoryRef.current && sendReadyRef.current
        && !timelineRuntimeRef.current.replacing && channel === channelRef.current ? getCurrentLiveScope(channel) : null,
      submit: send => submitPlainMessage(send.text.trim(), send.key, send.id, send.localCommand),
      onUploaded: (target, file, item) => fileController.uploaded(target, file, item),
    });
  });
  const sendMessage = useCallback((command?: LocalCommand): boolean => {
    const scope = timelineRuntimeRef.current.currentScope; const channel = channelRef.current; const text = draft.trim();
    const localCommand = captureLocalCommand(draft, command);
    if (isSwitchPending() || launchRef.current || !sendReadyRef.current || timelineRuntimeRef.current.replacing) return false;
    if ((!text && attachmentComposer.snapshot().items.length === 0) || !scope || blocksWritesRef.current(scope) || !channel || connectionRef.current !== "online" || selectedHistoryRef.current !== null || channel.closed || attachmentComposer.snapshot().active) return false;
    setError(null);
    if (reloadBlocksChat(pendingActionRef.current) || withdrawBlocksChat(pendingActionRef.current, connectionGenerationRef.current)) return false;
    const configuration = sessionStatusController.current.configuration;
    if (configuration?.grouping || configuration?.unverified || configurationSends.has(channel)) return false;
    const reload = parseSessionReloadCommand(draft);
    if (reload !== null) {
      if (reload === "usage") operationNotifications.notify(getMessages().operationFeedback.reloadUsage, { kind: "info", sessionScoped: true });
      else if (draftKeyRef.current === draftKey && draftsRef.current[draftKey] === draft) {
        reloadCurrentSession({ key: draftKey, version: draftVersionsRef.current.get(draftKey) ?? 0, connectionGeneration: connectionGenerationRef.current });
      }
      return false;
    }
    const nameCommand = parseSessionNameCommand(draft);
    if (nameCommand !== null) {
      sendNameCommand(nameCommand, scope, channel);
      return false;
    }
    const hasFiles = attachmentComposer.snapshot().items.length > 0;
    if (configuration?.changing && (hasFiles || parseCompactCommand(text) === null)) {
      if (draftKeyRef.current !== draftKey || (draftsRef.current[draftKey] ?? '') !== draft
        || sessionDraftKey(scope.deviceId, scope.endpointId, scope.sessionId) !== draftKey) return false;
      const capture = followingNow() ? captureOwnSend() : null;
      const accepted = configurationSends.start(scope, channel, draft, piWorkingRef.current, takeSendDraft, localCommand);
      if (accepted && capture) followOwnSend(capture);
      return accepted;
    }
    if (hasFiles) {
      attachmentComposer.connect(scope, (frame) => channel.send(frame), channel.sendUpload);
      const capture = followingNow() ? captureOwnSend() : null;
      const context = takeSendDraft();
      const started = attachmentComposer.start(text, { ...context, localCommand, queueExpected: piWorkingRef.current });
      if (!started) { context.restoreText?.(); return false; }
      if (capture && attachmentComposer.snapshot().active) followOwnSend(capture);
      return true;
    }
    const compact = parseCompactCommand(text);
    if (compact !== null) {
      const feedback = getMessages().operationFeedback;
      if (compact === "invalid" || blockingSessionAction(pendingActionRef.current)) {
        operationNotifications.notify(compact === "invalid" ? feedback.compactInvalidInstructions : feedback.compactBusy, { kind: "info", sessionScoped: true });
        return false;
      }
      if (draftKeyRef.current !== draftKey || draftsRef.current[draftKey] !== draft) return false;
      return sendCommandAction({ action: "session_compact", ...compact, draft: { key: draftKey, version: draftVersionsRef.current.get(draftKey) ?? 0, connectionGeneration: connectionGenerationRef.current } });
    }
    return submitPlainMessage(text, draftKey, undefined, localCommand) === "handled";
  }, [attachmentComposer, configurationSends, captureOwnSend, draft, draftKey, followOwnSend, followingNow, isSwitchPending, operationNotifications, pendingActionRef, reloadCurrentSession, sendCommandAction, sendNameCommand, submitPlainMessage, takeSendDraft, timelineRuntimeRef]);

  useLayoutEffect(() => {
    for (const attempt of otherLaunches) {
      if (wireOwnerId !== attempt.owner || !devices.some(device => device.deviceId === attempt.deviceId && device.pairedAt === attempt.pairedAt)) {
        detached.forget(attempt.deviceId);
      }
    }
    detached.advance({
      composer: attachmentComposer, background, text: firstMessageText, timeout: DEFAULT_CONTROL_TIMEOUT_MS,
      blocked: scope => blocksWritesRef.current(scope),
      valid: ({ deviceId, slot }) => {
        const observed = deviceReads.get(deviceId)?.slots.find(item => item.slot_id === slot?.slot_id);
        return !observed || !!slot && observed.runtime_instance_id === slot.runtime_instance_id && observed.session_id === slot.session_id
          && observed.project_id === slot.project_id && observed.workspace?.worktree_id === slot.workspace?.worktree_id
          && (observed.state === 'running' || observed.state === 'ready');
      },
      prepare: ({ deviceId, slot }) => {
        if (!slot?.runtime_instance_id || !controlRelay || controlRelay.state !== 'open' || controlRelay.ownerId !== wireOwnerId) return null;
        return background.prepare({ relay: controlRelay, generation: relayConnectionGeneration, deviceId, endpointId: slot.slot_id,
          runtimeInstanceId: slot.runtime_instance_id, sessionId: slot.session_id }, sessionChannelIdRef.current, undefined, { recover: true });
      },
    });
  }, [otherLaunches, attachments.snapshot, attachmentComposer, background, controlRelay, detached, deviceReads, devices, relayConnectionGeneration, wireOwnerId]);

  const executeLaunch = async (attempt: LaunchAttempt, execute: () => Promise<SlotSummary | null>) => {
    startupSelectionPending.current = false;
    setError(null);
    storeLaunch(attempt);
    const result = await execute();
    if (launchRef.current !== attempt) {
      if (attempt.cold && detached.get(attempt.cold.key) === attempt) {
        if (!result?.runtime_instance_id || !result.session_id) detached.fail(attempt);
        else detached.put({ ...attempt, slot: result, cold: { ...attempt.cold, unsettledRequest: undefined } });
      }
      return;
    }
    if (!result?.runtime_instance_id) { if (attempt.intent) cancelLaunch(); else failLaunch(); return; }
    const hasFirstMessage = Boolean(attempt.intent || attempt.text.trim() || attempt.files.length);
    const launched = attempt.cold ? { ...attempt, slot: result, cold: { ...attempt.cold, unsettledRequest: undefined } } : { ...attempt, slot: result };
    storeLaunch(hasFirstMessage ? launched : null);
    openLiveEndpoint(attempt.deviceId, result.slot_id, { keepOptimisticTimeline: hasFirstMessage && Boolean(attempt.cold) });
    if (!attempt.cold && result.session_id) {
      const target = { deviceId: attempt.deviceId, endpointId: result.slot_id, runtimeInstanceId: result.runtime_instance_id, sessionId: result.session_id };
      const history = historySessions.find((session) => session.deviceId === target.deviceId && session.endpointId === target.endpointId && session.sessionId === target.sessionId);
      const presentation = modelPresentations.get(workspaceSessionKey(target.deviceId, target.endpointId, target.sessionId))
        ?? (history?.model ? { modelName: history.model, thinking: safeThinkingLevel(history.thinking) } : undefined);
      if (presentation) setResumeModelTarget({ ...target, presentation });
    }
  };
  const startColdLaunch = (deviceId: string, intent: ColdLaunch,
    { text, files, draftVersion, coldVersion }: Pick<LaunchAttempt, "text" | "files" | "draftVersion" | "coldVersion">) => {
    const unsettledRequest = { id: null as string | null };
    const draftKey = newSessionDraftKey(deviceId, intent.projectId, intent.worktree?.id);
    const client = getControlClient(deviceId);
    if (intent.worktree && (!client || draftKey !== newDraftKey || worktreeChoice?.client !== client)) {
      cancelLaunch();
      setError(t.workspace.reselectWorktree);
      return;
    }
    const attempt: LaunchAttempt = { deviceId, text, files, draftKey, draftVersion, coldVersion,
      owner: wireOwnerId ?? undefined, pairedAt: devices.find(device => device.deviceId === deviceId)?.pairedAt,
      controlClient: intent.worktree && client ? client : undefined,
      cold: { ...intent, phase: "launching", failure: undefined, unsettledRequest }, configExchange: launchReadback(intent) };
    void executeLaunch(attempt, () => launcher.start(deviceId, intent.projectId, (requestId, rejection) => {
      unsettledRequest.id = requestId;
      if (!rejection) return;
      if (launchRef.current !== attempt) { detached.fail(attempt, rejection, true); return; }
      if (rejection === 'missing_credentials' || rejection === 'stale') {
        cancelLaunch();
        setPmChoice(undefined);
        setLaunchPreset({ key: '', overrides: {} });
        setPmVersion(v => v + 1);
        operationNotifications.notify(t.controlErrors[rejection]);
        return;
      }
      if (worktreeChoice && (rejection === "slot_active" || rejection.startsWith("worktree_"))) {
        // 明确的工作树预检拒绝回到同一份草稿；已经进入启动的失败留在原气泡。
        selectWorktree({ ...worktreeChoice, rejection: rejection === "slot_active" ? "busy" : "stale" });
        cancelLaunch();
        return;
      }
      failLaunch({ settled: true, error: rejection });
    }, intent.worktree?.id, intent.selection, files.length ? intent.key : undefined));
  };
  const retryMessage = (requestId: string) => {
    const attempt = launchRef.current;
    if (!attempt?.cold) { retryFailed(requestId); return; }
    if (attempt.cold.key !== requestId || attempt.cold.phase !== "failed" || attempt.cold.failure === "slot_unknown") return;
    if (attempt.slot) {
      const { slot, cold } = attempt;
      const observedRuntime = deviceReads.get(attempt.deviceId)?.slots.find((row) => row.slot_id === slot.slot_id)?.runtime_instance_id;
      const current = activeEndpoint?.deviceId === attempt.deviceId && activeEndpoint.endpointId === slot.slot_id ? activeEndpoint : null;
      if ((observedRuntime && observedRuntime !== slot.runtime_instance_id) || (current && current.runtimeInstanceId !== slot.runtime_instance_id)) {
        operationNotifications.notify(t.timeline.deliveryFailed.invalid_target, { kind: "info" });
        return;
      }
      storeLaunch({ ...attempt, cold: { ...cold, unsettledRequest: undefined, phase: "launching" }, handoff: undefined,
        configExchange: launchReadback(cold) });
      openLiveEndpoint(attempt.deviceId, slot.slot_id, { keepOptimisticTimeline: true });
      retrySession(true, attempt.deviceId, slot.slot_id);
      return;
    }
    startColdLaunch(attempt.deviceId, attempt.cold, attempt);
  };
  const checkColdLaunch = (requestId: string) => {
    const attempt = launchRef.current;
    if (attempt?.cold?.key !== requestId || attempt.cold.phase !== "unconfirmed") return;
    const original = attempt.cold.unsettledRequest?.id;
    if (original) void launcher.checkStart(attempt.deviceId, original);
  };
  const launchSlot = launchAttempt?.slot;
  const launchHandoff = launchAttempt?.handoff;
  useEffect(() => {
    if (!launchSlot || launchHandoff || launchAttempt?.cold && launchAttempt.cold.phase !== "launching") return;
    const timer = window.setTimeout(() => {
      const current = launchRef.current;
      if (current?.slot === launchSlot && !current.handoff && (!current.cold || current.cold.phase === "launching")) failLaunch();
    }, DEFAULT_CONTROL_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [failLaunch, launchAttempt, launchHandoff, launchSlot]);
  useLayoutEffect(() => {
    const attempt = launchRef.current;
    if (!attempt) return;
    const slot = attempt.slot;
    const observedRuntime = slot ? deviceReads.get(attempt.deviceId)?.slots.find((row) => row.slot_id === slot.slot_id)?.runtime_instance_id : undefined;
    const runtimeChanged = slot && ((observedRuntime && observedRuntime !== slot.runtime_instance_id)
      || (activeEndpoint?.deviceId === attempt.deviceId && activeEndpoint.endpointId === slot.slot_id
        && activeEndpoint.runtimeInstanceId !== slot.runtime_instance_id));
    if (settingsRoute.open && !attempt.files.length && (!attempt.slot || attempt.intent)) cancelLaunch();
    else if (attempt.controlClient && getControlClient(attempt.deviceId) !== attempt.controlClient) interruptLaunch();
    else if (runtimeChanged) failLaunch();
    else if (catchupFailed || (slot && !onlineDevices.has(attempt.deviceId))) interruptLaunch();
  }, [activeEndpoint, cancelLaunch, catchupFailed, deviceReads, failLaunch, getControlClient, interruptLaunch, launchAttempt, onlineDevices, settingsRoute.open]);
  const confirmLaunchOverrides = useCallback((attempt: LaunchAttempt, scope: TimelineScope, channel: PeerChannel): boolean => {
    const exchange = attempt.configExchange;
    if (!exchange || !attempt.cold) return true;
    const scopeKey = attachmentTargetKey(scope);
    let currentExchange = exchange;
    if (exchange.binding) {
      if (attachmentTargetKey(exchange.binding.scope) !== scopeKey) { failLaunch(); return false; }
      if (exchange.binding.channel !== channel) {
        currentExchange = { step: 'list_models', binding: { channel, scope }, recheck: true };
        storeLaunch({ ...attempt, configExchange: currentExchange });
      } else if (exchange.binding.scope.channelId !== scope.channelId) { failLaunch(); return false; }
    }
    if (currentExchange.step === null) return true;
    if (!toolDetailsSupportedRef.current) { failLaunch(); return false; }
    if (currentExchange.requestId) return false;
    const requestId = id();
    const frame = launchConfigFrame(scope, requestId);
    storeLaunch({ ...attempt, configExchange: { ...currentExchange, binding: { channel, scope }, requestId } });
    if (!channel.send(frame)) failLaunch();
    return false;
  }, [failLaunch, storeLaunch]);
  // 等齐附件能力与预设读回才搬移冷稿。
  useLayoutEffect(() => {
    const attempt = launchRef.current;
    const slot = attempt?.slot;
    if (!attempt || !slot || attempt.cold && attempt.cold.phase !== "launching" || !liveSession || !activeEndpoint || connection !== "online" || !sendReady
      || settingsRoute.open && !attempt.files.length || !sendReadyRef.current || timelineRuntimeRef.current.replacing) return;
    const channel = liveSession.channel;
    const scope = getCurrentLiveScope(channel);
    if (channel.closed || !launchScopeMatches(scope, attempt.deviceId, slot) || scope.channelId !== channel.channelId
      || liveSession.sessionId !== scope.sessionId || activeEndpoint.runtimeInstanceId !== slot.runtime_instance_id) return;
    if (blocksWritesRef.current(scope) || !attempt.cold && (draftVersionsRef.current.get(attempt.draftKey) ?? 0) !== attempt.draftVersion) { failLaunch(); return; }
    if (attempt.handoff) {
      if (attachmentComposer.isInterrupted(scope)) return;
      const snapshot = attachmentComposer.snapshotFor(scope);
      if (!handoffScopeMatches(attempt.handoff, scope) || (attempt.handoff.receipt &&
          (!snapshot?.active || snapshot.capability.status === "unsupported" || snapshot.capability.status === "supported" && !attachmentComposer.ownsImport(attempt.handoff.receipt, scope)))) failLaunch();
      return;
    }
    if (!attempt.cold) return;
    const targetDraft = sessionDraftKey(scope.deviceId, scope.endpointId, scope.sessionId);
    if (draftKeyRef.current !== targetDraft) return;
    const snapshot = attachmentComposer.snapshot();
    if (attempt.files.length && !toolDetailsSupported) { failLaunch(); return; }
    if (attempt.files.length && (snapshot.capability.status === "checking" || snapshot.capability.status === "unknown")) return;
    if (attempt.files.length && snapshot.capability.status !== "supported") { failLaunch(); return; }
    if (snapshot.items.length || snapshot.active) { failLaunch(); return; }
    if (!confirmLaunchOverrides(attempt, scope, channel)) return;
    let receipt;
    if (attempt.files.length) {
      if (snapshot.target !== attachmentTargetKey(scope) || !snapshot.capability.uploadScope) { failLaunch(); return; }
      const prepared = prepareLaunchAttachments(attachmentComposer, scope, attempt.files);
      if (prepared.state !== 'imported') { failLaunch(); return; }
      receipt = prepared.receipt;
    }
    attempt.handoff = { scope: { ...scope }, draftKey: targetDraft,
      ...(receipt ? { receipt } : {}) };
    if (receipt) {
      // 控制阶段的超时到整批导入为止；之后由上传逐请求超时与失败负责收口。
      storeLaunch({ ...attempt });
      if (!attachmentComposer.startImported(scope, receipt, firstMessageText(attempt), { draftKey: targetDraft, draftVersion: draftVersionRef.current, clientRequestId: attempt.cold.key,
        localCommand: attempt.cold.localCommand, onUploaded: (target, file, item) => fileController.uploaded(target, file, item) })) failLaunch();
    } else {
      if (submitPlainMessage(firstMessageText(attempt), targetDraft, attempt.cold.key, attempt.cold.localCommand) !== "handled") { failLaunch(); return; }
      completeLaunchRef.current(attempt);
    }
  }, [activeEndpoint, attachmentComposer, attachments.snapshot, confirmLaunchOverrides, connection, draftKey, failLaunch, fileController, getCurrentLiveScope, launchAttempt, liveSession, modelConfiguration, sendReady, settingsRoute.open, storeLaunch, submitPlainMessage, timelineRuntimeRef, toolDetailsSupported]);
  // 查询超时后的自动重查到期时由定时器递增，重新运行下方的自动查询。
  const [deliveryRetryTick, setDeliveryRetryTick] = useState(0);
  const checkDeliveryStatus = useCallback((clientRequestId: string) => {
    if (!toolDetailsSupportedRef.current) return;
    const channel = channelRef.current;
    if (!channel || channel.closed || connectionRef.current !== "online" || selectedHistoryRef.current) return;
    const query = timelineRuntimeRef.current.requestDeliveryStatus(clientRequestId);
    if (!query) return;
    const pending = timelineRuntimeRef.current.findPendingOrUnknown(clientRequestId);
    if (pending) deliveryQueriesRef.current.checked.set(clientRequestId, JSON.stringify([pending.requestId, pending.queuedActionRequestId ?? null]));
    applyTimelineChange(query.change);
    if (!channel.send(query.frame)) applyTimelineChange(timelineRuntimeRef.current.clearDeliveryStatusQuery(clientRequestId));
  }, [applyTimelineChange, timelineRuntimeRef]);
  const retryFailed = useCallback((clientRequestId: string) => {
    const runtime = timelineRuntimeRef.current;
    const scope = runtime.currentScope;
    const channel = channelRef.current;
    if (launchRef.current || !scope || blocksWritesRef.current(scope) || !channel || channel.closed || connectionRef.current !== "online" || selectedHistoryRef.current
      || reloadBlocksChat(pendingActionRef.current) || withdrawBlocksChat(pendingActionRef.current, connectionGenerationRef.current)) return;
    if (configurationSends.isFailed(clientRequestId)) {
      const config = sessionStatusController.current.configuration;
      if (!config || config.changing || isSwitchPending() || runtime.replacing || !sendReadyRef.current
        || draftKeyRef.current !== sessionDraftKey(scope.deviceId, scope.endpointId, scope.sessionId)
        || !configurationSends.retry(clientRequestId, channel, piWorkingRef.current)) return;
      // 只由用户重试重新登记等待；普通重连和目录刷新不持有失败消息的发送权。
      if (!config.actual || config.unverified) {
        if (config.unverified) operationNotifications.clearSession({ toastsOnly: true });
        if (!config.refresh(true)) configurationSends.settle(channel, false);
      } else configurationSends.settle(channel, true);
      return;
    }
    if (configurationBusy()) return;
    const pending = runtime.findPendingOrUnknown(clientRequestId);
    if (!pending || pending.delivery !== "failed" || !pending.deliveryFailure?.retryable) return;
    if (pending.attachments?.length) {
      const decision = attachmentRetryDecision({ attachments: pending.attachments, target: attachmentTargetKey(scope),
        composer: attachmentComposer.snapshot(), leases: attachmentLeasesRef.current });
      if (decision === "wait") return;
      if (decision === "invalid") {
        applyTimelineChange(runtime.markDeliveryFailed(clientRequestId, "invalid_target", false));
        return;
      }
    }
    const retry = runtime.retryFailed(clientRequestId);
    if (!retry) return;
    applyTimelineChange(retry.change);
    if (!channel.send(retry.frame)) applyTimelineChange(runtime.markDeliveryFailed(clientRequestId, "transport_unavailable", true));
    else if (!piWorkingRef.current) {
      const sent = runtime.findPendingOrUnknown(clientRequestId);
      if (sent?.requestId === retry.frame.id) beginFirstOutput(scope, sent);
    }
  }, [applyTimelineChange, attachmentComposer, beginFirstOutput, configurationBusy, configurationSends, isSwitchPending, operationNotifications, pendingActionRef, sessionStatusController, timelineRuntimeRef]);
  useEffect(() => {
    const channel = channelRef.current;
    const runtime = timelineRuntimeRef.current;
    const sessionId = runtime.currentScope?.sessionId ?? null;
    if (!toolDetailsSupportedRef.current) return;
    if (connection !== "online") { deliveryQueriesRef.current = { channel: null, sessionId: null, checked: new Map() }; return; }
    if (!channel || !queueSnapshotReady || selectedHistory || catchingUp || catchupFailed) return;
    if (deliveryQueriesRef.current.channel !== channel || deliveryQueriesRef.current.sessionId !== sessionId) {
      deliveryQueriesRef.current = { channel, sessionId, checked: new Map() };
    }
    const checked = deliveryQueriesRef.current.checked;
    const now = Date.now();
    let nextRetryAt: number | null = null;
    for (const pending of runtime.pendingItems) {
      if (pending.scopeInvalid === true || pending.delivery !== "unknown_delivery" || pending.statusQuery || pending.statusQueryUnsupported
        || pending.messageId || pending.senderRef !== runtime.currentScope?.selfSenderRef) continue;
      if (checked.get(pending.clientRequestId) === JSON.stringify([pending.requestId, pending.queuedActionRequestId ?? null])) {
        // 已查过的消息只在上次查询超时、未获任何答复时按退避自动重查。
        const retryAt = runtime.deliveryQueryRetryAt(pending.clientRequestId);
        if (retryAt === null) continue;
        if (retryAt > now) { nextRetryAt = nextRetryAt === null ? retryAt : Math.min(nextRetryAt, retryAt); continue; }
      }
      checkDeliveryStatus(pending.clientRequestId);
    }
    if (nextRetryAt === null) return;
    const timer = window.setTimeout(() => setDeliveryRetryTick((tick) => tick + 1), nextRetryAt - now);
    return () => window.clearTimeout(timer);
  }, [catchingUp, catchupFailed, checkDeliveryStatus, connection, deliveryRetryTick, pendingAction, queueSnapshotReady, selectedHistory, timelineItems, timelineRuntimeRef]);
  useEffect(() => {
    if (connection !== "online") return;
    const runtime = timelineRuntimeRef.current;
    const deadline = runtime.nextDeliveryDeadline();
    if (deadline === null) return;
    const timer = window.setTimeout(() => {
      runtime.expireDeliveryStatusQueries();
      applyTimelineChange(runtime.expireDeliveryConfirmations());
    }, Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [applyTimelineChange, connection, timelineItems, timelineRuntimeRef]);
  // 阅读意图由视口在前插前登记（内容不足一屏的补页保持跟随），这里只做连接门禁。
  const loadEarlier = useCallback((budget?: Parameters<typeof loadEarlierTimeline>[0]) => {
    if (connection !== "online" || loadingEarlier) return;
    loadEarlierTimeline(budget);
  }, [connection, loadEarlierTimeline, loadingEarlier]);
  const stopCurrentTask = useCallback(() => {
    const scope = timelineRuntimeRef.current.currentScope; const channel = channelRef.current;
    const active = executionRef.current;
    if (!scope || blocksWritesRef.current(scope) || !channel || stopRequestRef.current?.unknown === false || connectionRef.current !== "online"
      || reloadBlocksChat(pendingActionRef.current) || withdrawBlocksChat(pendingActionRef.current)) return;
    if (active?.session_id !== scope.sessionId || scope.channelId !== channel.channelId || (!active.group_id && !active.background_active)) return;
    const groupId = active.group_id;
    if (groupId && timelineRuntimeRef.current.formalEvents().some((event) => event.kind === "run_end" && event.group_id === groupId)) return;
    const requestId = id();
    setStopRequest({ id: requestId, groupId, sessionId: scope.sessionId, leafId: scope.leafId, startedAt: Date.now(), unknown: false });
    if (!channel.send({ protocol_version: WIRE_SESSION_VERSION, type: "cancel", id: requestId, channel_id: scope.channelId, session_id: scope.sessionId, leaf_id: scope.leafId, ...(groupId && { group_id: groupId }) })) {
      setStopRequest(null); operationNotifications.show("stop-send-failed");
    }
  }, [executionRef, operationNotifications, pendingActionRef, setStopRequest, stopRequestRef, timelineRuntimeRef]);
  const sendPing = useCallback(() => {
    const scope = timelineRuntimeRef.current.currentScope;
    const channel = channelRef.current;
    if (!scope || !channel || channel.closed || connectionRef.current !== "online" || pingRequestRef.current) return;
    const requestId = id();
    pingRequestRef.current = { channelId: channel.channelId, requestId };
    setPingState("pending");
    if (!channel.send({ protocol_version: WIRE_SESSION_VERSION, type: "ping", id: requestId, channel_id: channel.channelId, session_id: scope.sessionId, leaf_id: scope.leafId })) {
      pingRequestRef.current = null;
      setPingState("error");
    }
  }, [timelineRuntimeRef]);
  useEffect(() => {
    if (pingState !== "pending") return;
    const timer = setTimeout(() => {
      pingRequestRef.current = null;
      setPingState("error");
    }, OPERATION_CONFIRMATION_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [pingState]);
  const requestModels = useCallback(() => {
    if (!toolDetailsSupportedRef.current) {
      operationNotifications.notify(getMessages().minimalSession.modelHelp, { kind: "info" });
      return;
    }
    const scope = timelineRuntimeRef.current.currentScope; const channel = channelRef.current;
    if (!scope || !channel || connection !== "online") return;
    const config = sessionStatusController.current.configuration;
    if (config?.unverified) operationNotifications.clearSession({ toastsOnly: true });
    config?.refresh();
  }, [connection, operationNotifications, timelineRuntimeRef]);
  const targets = devices.map((device) => {
    const read = deviceReads.get(device.deviceId);
    return {
      device, online: onlineDevices.has(device.deviceId) && read?.error !== "unauthorized", projects: read?.projects ?? [], loading: read?.projectsLoading ?? false,
      error: read?.projectError ? t.controlErrors[read.projectError] : undefined, more: Boolean(read?.projectCursor),
    };
  });
  const { computerFilter, clearFilter, target, needsComputerChoice, prepareNewSession, selectTarget, setPairedTarget } = useWorkspaceComputers(targets, startupState === "ready");
  const persistPairedDevice = useCallback(async ({ device }: DevicePairingResult) => {
    await savePairedDevice(device);
    setDevices(await listPwaDevices());
    startupSelectionPending.current = false;
    cancelLaunch();
    rememberSessionPosition();
    clearSessionConnection({ switching: true });
    resetWorkspaceSelection();
    selectWorktree(undefined);
    setPairedTarget({ deviceId: device.deviceId, projectId: null });
    operationNotifications.notify(getMessages().pairing.paired(displayDevice(device)));
  }, [cancelLaunch, clearSessionConnection, rememberSessionPosition, resetWorkspaceSelection, operationNotifications, selectWorktree, setPairedTarget]);
  const getOwnerRelay = useCallback(() => relayRef.current, [relayRef]);
  const pairing = useDevicePairing({ getOwnerRelay, relayUrl, onPaired: persistPairedDevice });
  const openPairing = () => {
    const focusOrigin = focusedElement();
    setPairingFocusOrigin(focusOrigin);
    if (focusOrigin?.closest(".pwa-session-sheet") || document.querySelector(".pwa-session-sheet")) {
      requestAnimationFrame(pairing.open);
      return;
    }
    pairing.open();
  };
  const removePairing = useCallback(async (device: PwaDeviceRecord) => {
    background.clear(device.deviceId);
    if (isActiveDevice(device.id)) {
      clearConfirmation();
      endDisplayBatch(timelineRuntimeRef.current, 'invalidate');
      sessionStatusController.current.disconnect(false);
      clearSessionConnection();
    }
    await invalidatePersistence();
    await invalidateSessionDetails();
    fileTasks.forget(device.deviceId);
    await removePwaDeviceData(device.deviceId, device.id, undefined, getControlClient(device.deviceId));
    removeDevicePosition(device.deviceId);
    await refreshHistory();
    await clearStoredDeviceDrafts(device.deviceId);
    forgetDevice(device.deviceId);
    setDrafts((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !draftBelongsToDevice(key, device.deviceId))));
    const remaining = await listPwaDevices(); setDevices(remaining);
    if (launchRef.current?.deviceId === device.deviceId) cancelLaunch();
    if (isActiveDevice(device.id)) resetWorkspaceSelection();
  }, [background, fileTasks, getControlClient, clearConfirmation, timelineRuntimeRef, cancelLaunch, clearSessionConnection, forgetDevice, invalidatePersistence, invalidateSessionDetails, isActiveDevice, refreshHistory, removeDevicePosition, resetWorkspaceSelection, sessionStatusController]);
  const clearLocalData = useCallback(async () => {
    await invalidatePersistence();
    await invalidateSessionDetails();
    fileTasks.forget();
    await clearPwaData(getControlClient);
    setDevices([]);
    await getPwaDatabase().settings.delete(WORKSPACE_SESSION_SETTING);
    await clearStoredDrafts();
    clearFilter();
    sessionPositions.clear();
  }, [clearFilter, fileTasks, getControlClient, invalidatePersistence, invalidateSessionDetails, sessionPositions]);
  const saveDeviceNickname = useCallback(async (device: PwaDeviceRecord, nickname: string) => {
    await getPwaDatabase().devices.where("id").equals(device.id).and(row => row.pairedAt === device.pairedAt).modify({ nickname });
    setDevices(await listPwaDevices());
  }, []);
  const saveRelayUrl = useCallback(async (value: string) => {
    const normalized = releaseRuntime() ? customRelay(value, defaultRelayUrl) : value.trim().replace(/\/$/, "") || defaultRelayUrl;
    const db = getPwaDatabase();
    await db.transaction("rw", db.settings, db.devices, async () => {
      await db.settings.put({ key: RELAY_SETTING, value: normalized });
      await db.devices.toCollection().modify({ relayUrl: normalized });
    });
    setRelayBlocked(false);
    setRelayUrl(normalized); setDevices(await listPwaDevices());
    operationNotifications.notify(getMessages().settings.saved);
  }, [defaultRelayUrl, operationNotifications]);
  const { requestConfirmation, isConfirmationOpen, focusAfterConfirmation, closeBackgroundOverlay, finishConfirmationTransition } =
    useConfirmationOverlay(setConfirmAction, setConfirmError, confirmPendingRef);
  const confirmRequestedAction = useCallback(async () => {
    if (!confirmAction || confirmAction.kind === "withdraw-message" || confirmPendingRef.current) return;
    if (confirmAction.kind === 'clear-local-data' || confirmAction.kind === 'remove-pairing') {
      const device = confirmAction.kind === 'remove-pairing' ? confirmAction.device.deviceId : undefined;
      detached.forget(device);
      configurationSends.forget(device);
      fileTasks.forget(device);
      background.clear(device);
      if (launchRef.current && (!device || launchRef.current.deviceId === device)) cancelLaunch();
    }
    if (confirmAction.kind !== "reset-settings" && (confirmAction.kind !== "remove-pairing" || isActiveDevice(confirmAction.device.id))) {
      attachmentComposer.cancelIntent();
      fileController.reset(); filesReadyRef.current = false;
    }
    await runConfirmAction(confirmAction, { removePairing, invalidateConnection: () => {
      endDisplayBatch(timelineRuntimeRef.current, 'invalidate');
      clearConfirmation();
      clearSessionConnection();
    }, clearLocalData, reload: reloadWorkspace }, { pendingRef: confirmPendingRef, setPending: setConfirmPending, setError: setConfirmError, onSuccess: () => setConfirmAction(null) });
  }, [attachmentComposer, background, cancelLaunch, configurationSends, detached, fileController, fileTasks, filesReadyRef, clearLocalData, clearConfirmation, timelineRuntimeRef, clearSessionConnection, confirmAction, isActiveDevice, removePairing]);
  const navigate = (next: () => void, animate = false) => {
    if (navigationSourceRef.current !== navigationSource) return;
    const complete = () => {
      if (navigationSourceRef.current !== navigationSource) return;
      filesReadyRef.current = false;
      next();
    };
    if (animate) runSwitchOut(complete);
    else { settleSwitchOut(); complete(); }
  };
  const liveIdentity = activeEndpoint ?? liveSession ?? liveEndpointSnapshot;
  const verifiedLiveSessionId = liveSession?.runtimeInstanceId === liveIdentity?.runtimeInstanceId ? liveSession?.sessionId : undefined;
  const matchingLiveRow = !activeEndpoint && activeSessionKey ? offlineSessions.find(row => row.key === activeSessionKey) : undefined;
  const selectedViewKey = offlineKey ?? matchingLiveRow?.key ?? activeSessionKey;
  const messageTarget = draftAddress && draftSession ? workspaceSessionKey(draftAddress[0], draftAddress[1], draftSession) : selectedViewKey;
  const { list: preparing, sends } = useResumeSends({ owner: wireOwnerId, devices: deviceIds, launcher, background,
    attachments: attachmentComposer, relay: controlRelay, generation: relayConnectionGeneration, channelId: sessionChannelIdRef.current,
    selected: messageTarget, rows: sessions, getClient: getControlClient, refresh: deviceId => { void refreshSlots(deviceId); }, blocked: scope => blocksWritesRef.current(scope),
    foreground: () => {
      const channel = channelRef.current;
      const runtime = timelineRuntimeRef.current;
      return channel && !channel.closed && connectionRef.current === "online" && toolDetailsSupportedRef.current
        && !selectedHistoryRef.current && sendReadyRef.current && !runtime.replacing && !isSwitchPending() && getCurrentLiveScope(channel)
        ? { channel, runtime, loader: historyLoaderRef.current } : null;
    },
    submit: send => submitPlainMessage(send.text.trim(), send.context.draftKey, send.id, send.localCommand),
  });
  useLayoutEffect(() => { invalidateResume.current = sends.invalidateTarget; }, [sends]);
  const preparingMessage = messageTarget ? preparing.get(messageTarget) : undefined;
  const preparingFiles = !!preparingMessage?.files.length;
  const waitForResume = preparingMessage && preparingMessage.phase !== "failed" && preparingMessage.phase !== "unknown";
  const findRuntimeRow = (row: UnifiedSession) => row.endpoint && row.deviceId === liveTarget?.deviceId && row.endpointId === liveTarget.endpointId
    && row.endpoint.runtime_instance_id === liveIdentity?.runtimeInstanceId;
  const selectedRow = offlineKey ? offlineSessions.find((row) => row.key === offlineKey) : matchingLiveRow
    ?? (verifiedLiveSessionId !== undefined ? onlineSessions.find((row) => findRuntimeRow(row) && row.sessionId === verifiedLiveSessionId) : undefined);
  const runtimeRow = !selectedRow && liveViewActive && !matchingLiveRow ? onlineSessions.find(findRuntimeRow) : undefined;
  const detachedLive = liveViewActive && !displayEndpoint && (liveSession !== null || matchingLiveRow !== undefined) && connection !== "retrying";
  const offlineRow = offlineKey || exitedDisplay || detachedLive || matchingLiveRow ? matchingLiveRow ?? offlineSessions.find((row) => row.key === selectedViewKey) ?? offlineFallback : null;
  useHistoryCache({
    enabled: startupState === "ready", getControlClient, deviceReads, list: messageListRef,
    viewing: selectedHistory ?? offlineRow ?? liveSession ?? runtimeRow ?? liveTarget,
    hasHistory: !!selectedHistory || !!selectedRow?.hasLocalHistory,
    active: onlineSessions, drafts,
    files: [...attachmentComposer.draftScopes(), ...fileTasks.protectedSessions()], pending: () => [...timelineRuntimeRef.current.pendingScopes(), ...background.pendingScopes()],
    launching: [launchAttempt, ...otherLaunches, ownedLaunch?.fallback ? ownedLaunch : null, ...preparing.values()], operations: launcher.pendingOperations,
  });
  const managedHistory = useManagedHistory(launchAttempt || waitForResume || switching || !offlineRow ? null : selectedRow,
    getControlClient, view => { openHistory(view.record, view); void refreshHistory(); },
    failed => setHistoryError(failed ? "Could not read session history. Try again." : null), claimHistoryEntryBudget);
  // 旧位置能否恢复取决于最新正文；已明确在读的预览和离线历史仍直接显示。
  const awaitingHistoryHead = managedHistory.loading && timelineHistory?.awaitingHead;
  const resumingTarget = Boolean(launchAttempt?.intent && draftKey === launchAttempt.draftKey);
  const resumable = offlineRow?.canResume && offlineRow.slot && selectedRow?.canResume ? offlineRow : null;
  const resumeControl = resumable && deviceReads.get(resumable.deviceId)?.controlRuntimeId;
  const resumeCatalog = useProjectLaunchCatalog(resumeControl && resumable?.projectId && !settingsRoute.open
    ? { deviceId: resumable.deviceId, projectId: resumable.projectId, controlRuntimeId: resumeControl, pairedAt: activeDevice?.pairedAt } : null, getControlClient);
  useLayoutEffect(() => {
    const target = resumable ?? (offlineKey ? preparingMessage?.row : null);
    if (!target?.slotId || !target.sessionId || launchRef.current?.slot) return;
    attachmentComposer.selectLocal({ deviceId: target.deviceId, endpointId: target.slotId, sessionId: target.sessionId });
  }, [attachmentComposer, resumable, launchAttempt, preparingMessage, offlineKey]);
  useEffect(() => {
    // 查账没有接管资格。已收到直接回包后握手失败或发现另一端抢先恢复，仍沿用原实时阅读行为。
    const reconnectAfterDirectReply = preparingMessage?.phase === "failed"
      && (preparingMessage.slot.runtime_instance_id || preparingMessage.error === "slot_active");
    if (!offlineKey || switching || launchRef.current || commandResumeSelection.current === offlineKey
      || preparingMessage && preparingMessage.phase !== "ready" && !reconnectAfterDirectReply) return;
    const live = onlineSessions.find(row => row.key === offlineKey && row.endpoint);
    let cancelled = false;
    if (live?.endpoint) queueMicrotask(() => {
      if (cancelled || launchRef.current || isSwitchPending()) return;
      if (preparingMessage && live.sessionId && live.slotId) {
        const runtime = live.endpoint!.runtime_instance_id;
        const runtimeKey = `${live.deviceId}\u0000${live.slotId}\u0000${runtime}`;
        setDraftSessions(current => ({ ...current, [runtimeKey]: live.sessionId! }));
        openLiveEndpoint(live.deviceId, live.slotId, { keepOptimisticTimeline: true });
        const presentation = modelPresentations.get(live.key) ?? (selectedHistory?.model
          ? { modelName: selectedHistory.model, thinking: safeThinkingLevel(selectedHistory.thinking) } : undefined);
        if (presentation) setResumeModelTarget({ deviceId: live.deviceId, endpointId: live.slotId, sessionId: live.sessionId, runtimeInstanceId: runtime, presentation });
      } else openLiveEndpoint(live.deviceId, live.endpoint!.endpoint_id);
    });
    return () => { cancelled = true; };
  }, [offlineKey, switching, launchAttempt, onlineSessions, openLiveEndpoint, preparingMessage, isSwitchPending, modelPresentations, selectedHistory]);
  const leaveLaunch = () => {
    startupSelectionPending.current = false;
    const attempt = launchRef.current;
    if (!attempt?.cold || !attempt.files.length) { cancelLaunch(); return; }
    // 只交出输入框，不清除尚未送达的持久草稿。后续编辑会使旧 settle 自动作废。
    if ((draftVersionsRef.current.get(attempt.draftKey) ?? 0) === attempt.draftVersion) {
      attempt.settleSource = setDraftFor(attempt.draftKey, '', 'defer-clear') ?? undefined;
    }
    if (attempt.draftKey === newDraftKey && attempt.coldVersion === getColdAttachmentVersion()) clearColdAttachments();
    detached.put(attempt);
    storeLaunch(null);
  };
  const freshSelection = !coldLaunch && !liveTarget && !offlineKey && !selectedHistory;
  const newWorkspace = () => {
    if (navigationSourceRef.current !== navigationSource) return;
    leaveLaunch();
    setPmChoice(undefined);
    setLaunchPreset({ key: '', overrides: {} });
    setPmVersion(v => v + 1);
    if (freshSelection) { selectWorktree(undefined); prepareNewSession(); restoreSwitchOut(); return; }
    navigate(() => {
      selectWorktree(undefined);
      prepareNewSession();
      advanceTimelineEntry();
      rememberSessionPosition();
      clearSessionConnection({ switching: true });
      resetWorkspaceSelection();
    }, !coldLaunch);
  };
  const sessionWindow = useSessionWindow({ owner: wireOwnerId, devices, unified, online: onlineDevices,
    pending: pendingDeviceIds, unavailable: relayUnavailable, retryDiscovery, filter: computerFilter.deviceId,
    localPins: pinPendingKeys, localReady: historyReady && localSlots.ready,
    localFailed: historyListStatus === "error" || localSlots.failed, retryLocal: () => {
      if (historyListStatus === "error") void refreshHistory();
      if (localSlots.failed) localSlots.retry();
    } });
  useLayoutEffect(() => {
    let changed = false;
    for (const [key, action] of pendingPins.current) {
      const read = deviceReads.get(key.split("\0", 1)[0]);
      if (read?.readerId === action.reader && read.error !== "unauthorized" && (!action.finished ||
        (!sessionWindow.settled && !sessionWindow.paging.failed && action.filter === computerFilter.deviceId && !read.slotError && !read.slotAppendError))) continue;
      pendingPins.current.delete(key);
      changed = true;
    }
    if (changed) setPinPendingKeys(new Set(pendingPins.current.keys()));
  }, [deviceReads, pinPendingKeys, sessionWindow.settled, sessionWindow.paging.failed, computerFilter.deviceId]);
  const detachedNavigation = detached.navigation(sessionWindow.rows);
  const sessionsByKey = useMemo(() => new Map(sessions.map(row => [row.key, row])), [sessions]);
  const resolveRow = (row: UnifiedSession) => {
    const current = sessionsByKey.get(row.key) ?? (detachedNavigation.targets.has(row.key) ? detachedNavigation.rows.find(item => item.key === row.key) : undefined);
    if (!current || current.sessionId !== row.sessionId || current.endpoint?.runtime_instance_id !== row.endpoint?.runtime_instance_id
      || current.slot?.runtime_instance_id !== row.slot?.runtime_instance_id) return;
    return current;
  };
  const selectionRef = useRef<{ scope: string; resolve: typeof resolveRow; select: (row: UnifiedSession) => void; commit: (row: UnifiedSession) => void }>(undefined);
  const latestRow = (row: UnifiedSession) => selectionRef.current?.scope === pairingScope ? selectionRef.current.resolve(row) : undefined;
  const selectRow = (candidate: UnifiedSession) => {
    const row = latestRow(candidate);
    if (!row || navigationSourceRef.current !== navigationSource) { restoreSwitchOut(); return; }
    selectionRef.current?.select(row);
  };
  const beginSelection = (row: UnifiedSession) => {
    const openConfirmedLiveRow = offlineKey === row.key && row.liveReady && (commandResumeSelection.current === row.key
      || preparingMessage?.phase === "failed" || preparingMessage?.phase === "unknown");
    if (!openConfirmedLiveRow && (selectedViewKey === row.key || row.endpoint && findRuntimeRow(row) && !exitedEndpoint)) { restoreSwitchOut(); return; }
    leaveLaunch();
    // 移动端在抽屉退场开始时已预读；桌面改选只保留最后一行。
    if (!coldLaunch && !attachmentComposer.snapshot().active
        && (!isSwitchPending() || preparedPreview.current?.target.endpointId !== row.endpointId
          || preparedPreview.current?.target.deviceId !== row.deviceId || preparedPreview.current?.target.sessionId !== row.sessionId)) prepareSwitch(row);
    navigate(() => {
      const target = latestRow(row);
      if (!target) { restoreSwitchOut(); return; }
      selectionRef.current?.commit(target);
    }, !coldLaunch);
  };
  useLayoutEffect(() => {
    selectionRef.current = { scope: pairingScope, resolve: resolveRow, select: beginSelection, commit: row => {
      const key = detachedNavigation.targets.get(row.key);
      const attempt = key && detached.take(key);
      if (attempt) {
        storeLaunch(attempt);
        if (attempt.slot) openLiveEndpoint(attempt.deviceId, attempt.slot.slot_id, { keepOptimisticTimeline: true });
        else { clearSessionConnection({ switching: true }); resetWorkspaceSelection(); advanceTimelineEntry(); }
        return;
      }
      const send = preparing.get(row.key);
      if (send && send.phase !== "ready" && send.phase !== "failed" && send.phase !== "unknown") openOfflineRow(send.row);
      else if (row.endpoint) openLiveEndpoint(row.deviceId, row.endpoint.endpoint_id);
      else openOfflineRow(row);
    } };
    return () => { selectionRef.current = undefined; };
  });
  useNotificationNavigation({ pending: pendingClick, setPending: setPendingClick, startupSelectionPending, invalidClick,
    ready: startupState === "ready" && historyListStatus !== "loading" && historyListStatus !== "idle",
    ownerId: wireOwnerId, devices, unified, cache: localSlots, incompatible: protocolIssues, discovered: snapshotDeviceIds,
    offline: relayStatus === "no_network" || relayStatus === "offline" || relayStatus === "retrying",
    noteClick: noteNotificationClick, navigation: navigationSource,
    unavailable: () => operationNotifications.notify(getMessages().settings.notificationTargetUnavailable),
    open: row => {
      if (confirmAction || confirmPending || isSwitchPending() || launchRef.current && !launchRef.current.files.length) return false;
      startupSelectionPending.current = false;
      exitForNotification();
      setNotificationEntry(n => n + 1);
      preparedPreview.current = undefined;
      forceLatest(row.key);
      if (selectedViewKey === row.key) return true;
      leaveLaunch();
      if (detachedNavigation.targets.has(row.key)) selectionRef.current?.commit(row);
      else if (row.endpoint) openLiveEndpoint(row.deviceId, row.endpoint.endpoint_id);
      else openOfflineRow(row);
      return true;
    },
  });
  const launchNavigation = coldLaunch && launchAttempt && (coldLaunch.phase === 'launching' || launchAttempt.files.length)
    ? coldLaunchNavigation(detachedNavigation.rows, launchAttempt.deviceId, coldLaunch, launchAttempt.slot) : null;
  // 只有在线发现、没有声明会话 ID 的入口按实例高亮；不借用会话行或停止权限。
  const endpointSelection = liveViewActive && !selectedRow ? onlineSessions.find((row) => !row.sessionId && findRuntimeRow(row))?.key : undefined;
  const navigationSelection = launchNavigation?.selectedKey ?? (coldLaunch ? null : preparingMessage?.row.key ?? selectedRow?.key ?? (sessionWindow.rows.some(row => row.key === selectedViewKey) ? selectedViewKey : endpointSelection ?? selectedViewKey));
  const switchesTo = (target: NavigationSwitchTarget) => target.kind === "chat" && (target.key === null ? !freshSelection : target.key !== navigationSelection);
  const targetDevice = targets.find((candidate) => candidate.device.deviceId === target?.deviceId);
  const targetClient = target ? getControlClient(target.deviceId) : null;
  const choiceCurrent = !worktreeChoice || (worktreeChoice.deviceId === target?.deviceId && worktreeChoice.projectId === target.projectId
    && worktreeChoice.client === targetClient && !worktreeChoice.rejection);
  const controlRuntimeId = target ? deviceReads.get(target.deviceId)?.controlRuntimeId : undefined;
  // 已选项目仍在加载更多列表时保留目录和浮层，不把翻页当成切目标。
  const hasLaunchTarget = Boolean(target?.projectId && targetDevice?.online && !targetDevice.error && controlRuntimeId);
  const canLaunchTarget = hasLaunchTarget && !targetDevice?.loading && choiceCurrent;
  // 普通新会话共用草稿键，分组选择还需限定在当前电脑与项目。
  const pmDraftScope = JSON.stringify([target?.deviceId, target?.projectId, newDraftKey, controlRuntimeId]);
  // 分组和模型同属本次预选。切换目标后不能只复活旧分组，绕过新项目默认。
  if (pmChoice && pmChoice.key !== pmDraftScope) setPmChoice(undefined);
  const pmSelection = pmChoice?.key === pmDraftScope ? pmChoice.value : undefined;
  const launchCatalog = useProjectLaunchCatalog(hasLaunchTarget && target?.projectId && controlRuntimeId && !liveTarget && !coldLaunch && !selectedHistory && !offlineKey && !settingsRoute.open
    ? { deviceId: target.deviceId, projectId: target.projectId, controlRuntimeId, selection: pmSelection, version: pmVersion,
      worktreeId: worktreeChoice?.tree.worktree_id, pairedAt: targetDevice?.device.pairedAt } : null, getControlClient);
  const overrideKey = pmDraftScope;
  if (launchPreset.key !== overrideKey) setLaunchPreset({ key: overrideKey, overrides: {} });
  const preset = launchPreset.key === overrideKey ? launchPreset : { key: overrideKey, overrides: {} };
  const launchOverrides = preset.overrides;
  const { model: launchModel, thinking: launchThinking, selection: launchSelection, start, invalidDefault, unavailableDefault } = draftChoice(launchCatalog.launch, preset, pmSelection);
  const draftDisplay = launchDisplay(launchCatalog.launch, launchModel, launchSelection,
    launchCatalog.launchStatus === 'ready' && choiceCurrent && !invalidDefault ? targetClient?.channelId : undefined);
  const setLaunchModel = (model: WireModel) => {
    if (launchRef.current || launcher.busy || sameLaunchModel(model, launchModel)) return;
    const selected = launchCatalog.models.find((candidate) => sameLaunchModel(candidate, model));
    if (!selected) return;
    const selection = launchCatalog.modelSelection ?? pmSelection;
    if (selected.provider === 'pm' && !selection) return;
    setLaunchPreset({ key: overrideKey, model: selected, selection, unavailableDefault,
      overrides: { model: selected, thinkingLevel: switchLevel(selected, launchThinking ?? invalidDefault?.thinkingLevel ?? null) } });
  };
  const setLaunchThinking = (thinking: ThinkingLevel) => {
    if (launchRef.current || launcher.busy || !launchModel?.available_thinking_levels.includes(thinking)) return;
    setLaunchPreset({ ...preset, model: launchModel, selection: launchSelection, overrides: { ...launchOverrides, thinkingLevel: thinking } });
  };
  useEffect(() => {
    if (worktreeChoice || liveTarget || selectedHistory || offlineKey || launchRef.current || coldAttachments.getFiles().length) return;
    const selection = JSON.stringify(target);
    const previousSelection = legacyRecoverySelectionRef.current;
    if (previousSelection === selection) return;
    legacyRecoverySelectionRef.current = selection;
    const recovered = recoverNewSessionDraft(draftsRef.current, draftMetadataRef.current, target, previousSelection === undefined);
    if (recovered.drafts === draftsRef.current) return;
    draftsRef.current = recovered.drafts;
    draftMetadataRef.current = recovered.metadata;
    setDraftMetadata(recovered.metadata);
    setDrafts(recovered.drafts);
  }, [coldAttachments, liveTarget, offlineKey, selectedHistory, target, worktreeChoice]);
  const resumeFor = (intent: ResumeIntent) => {
    const slot = resumable?.slot;
    if (!resumable || !slot || !draftKey || isSwitchPending() || launchRef.current || launcher.busy || settingsRoute.open) return false;
    const { deviceId } = resumable;
    const client = getControlClient(deviceId);
    if (!client || draftKey !== sessionDraftKey(deviceId, slot.slot_id, slot.session_id) || draftKeyRef.current !== draftKey) return false;
    if (intent.kind === "send" && (!draft.trim() && !intent.attachments.length || !attachmentComposer.canSubmitLocal())) return false;
    const tail = timelineItems.findLast(item => item.kind === "event" && item.event.event_seq !== undefined);
    const anchor = tail?.kind === "event" ? { seq: tail.event.event_seq!, id: tail.event.event_id } : undefined;
    // 手打内置命令仍在恢复后按原草稿执行，动态命令和普通消息走同一投递入口。
    if (sends.has(resumable.key)) return false;
    if (intent.kind === "send" && !parseSessionReloadCommand(draft) && !parseSessionNameCommand(draft)
      && (intent.attachments.length || !parseCompactCommand(draft.trim()))) {
      const capture = followingNow() ? captureOwnSend() : null;
      const requestId = id();
      const send: ResumeSend = { id: requestId, deviceId, slot, row: resumable, client, anchor, phase: "restoring",
        files: intent.attachments, text: draft, createdAt: Date.now(), context: { ...takeSendDraft(), clientRequestId: requestId },
        localCommand: captureLocalCommand(draft, intent.localCommand) };
      if (!sends.start(send)) { send.context.restoreText?.(); return false; }
      if (!offlineKey) {
        // 刚回收的实时页面保留正文，但不让发现事件再打开第二条通道。
        setOfflineKey(resumable.key);
        setOfflineFallback(resumable);
        setLiveTarget(null);
      }
      if (capture) followOwnSend(capture);
      return true;
    }
    if (intent.kind === "command" && intent.request.action === "session_reload" && attachmentComposer.snapshot().items.length) {
      operationNotifications.notify(getMessages().operationFeedback.reloadWithAttachments, { kind: "info", sessionScoped: true });
      return false;
    }
    const attempt = { deviceId, draftKey, text: draft, files: [], draftVersion: draftVersionsRef.current.get(draftKey) ?? 0,
      controlClient: client, intent, anchor };
    commandResumeSelection.current = resumable.key;
    void executeLaunch(attempt, async () => {
      const result = await launcher.resume(deviceId, slot);
      if (!result && launchRef.current === attempt && getControlClient(deviceId) === client) {
        // 占用可能来自另一端刚启动了同一会话。只更新视图，不用查询结果补做写操作。
        const page = await client.listSlotsById([slot.slot_id]).catch(() => null);
        const active = page?.items.find(item => item.slot_id === slot.slot_id && item.session_id === slot.session_id && item.runtime_instance_id);
        if (active && launchRef.current === attempt && getControlClient(deviceId) === client) void refreshSlots(deviceId);
      }
      return result;
    });
    return true;
  };
  const controlNotice = (row?: UnifiedSession | null) => row?.slot?.workspace?.removed ? t.workspace.worktreeRemoved
    : row?.slot?.workspace?.available === false ? t.workspace.unavailable
    : row?.liveness === "unknown" ? t.chat.unknown
    : row?.liveness === "device_offline" ? t.chat.offline
      : row?.liveness === "history_only" ? t.chat.readOnly
        : row?.liveness === "stopped" ? t.chat.stopped : t.chat.unavailable;
  const manageComputers = () => {
    const desktop = document.querySelector<HTMLButtonElement>(".pwa-desktop-navigation .pwa-manage-computers");
    if (desktop?.getClientRects().length) desktop.click();
    else document.querySelector<HTMLButtonElement>(".pwa-session-trigger")?.click();
  };
  const shownLiveSession = liveSession && liveViewActive && liveSession.deviceId === liveTarget.deviceId && liveSession.endpointId === liveTarget.endpointId
    && (!connectionEndpoint || liveSession.runtimeInstanceId === connectionEndpoint.runtimeInstanceId) ? liveSession : null;
  const confirmedEmpty = connection === "online" && shownLiveSession?.readyHeadSeq === 0;
  const belongsToShownSession = (item: TimelineViewItem) => shownLiveSession === null || item.kind === "pending"
    || (item.kind === "event" ? item.event.session_id : item.partial.session_id) === shownLiveSession.sessionId;
  const sessionLoading = selectedHistory === null && activeDevice !== null && displayEndpoint !== null
    && !timelineItems.some(belongsToShownSession) && (connection === "connecting" || catchingUp && !confirmedEmpty);
  const focusEmptySession = useCallback(() => {
    const scope = timelineRuntimeRef.current.currentScope;
    const sessionKey = scope ? `${scope.deviceId}\u0000${scope.endpointId}\u0000${scope.sessionId}` : null;
    if (!sessionKey || sessionKey === lastFocusedSessionRef.current || connection !== "online" || selectedHistory !== null) return;
    // 弹窗退出后才聚焦新会话；连接／会话变化时仍须重新核对身份和空态。
    if (emptySessionFocusRef.current !== sessionKey || timelineItems.length !== 0 || window.matchMedia(MOBILE_LAYOUT_QUERY).matches) return;
    if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
    const input = document.querySelector<HTMLTextAreaElement>(".pwa-composer-input:not(:disabled)");
    if (!input) return;
    input.focus({ preventScroll: true });
    if (document.activeElement === input) lastFocusedSessionRef.current = sessionKey;
  }, [connection, selectedHistory, timelineItems, timelineRuntimeRef]);
  useEffect(() => {
    const frame = requestAnimationFrame(focusEmptySession);
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
    if (!dialog) return () => cancelAnimationFrame(frame);
    let retryFrame = 0;
    const observer = new MutationObserver(() => {
      if (dialog.isConnected) return;
      observer.disconnect();
      retryFrame = requestAnimationFrame(focusEmptySession);
    });
    observer.observe(dialog.closest(".pwa-root") ?? document.body, { childList: true, subtree: true });
    return () => { cancelAnimationFrame(frame); cancelAnimationFrame(retryFrame); observer.disconnect(); };
  }, [focusEmptySession]);
  // 未打开会话时的等待用主区骨架屏；已打开会话时骨架行显示在消息列表内，列表保持挂载以免打断滚动锚点。
  const mainLoading = liveViewActive && !displayEndpoint && !detachedLive;
  const skeletonVisible = useDelayedVisibility(mainLoading);
  // 加载延迟与最短展示期只属于当前会话，不延续到接管的新会话。
  const sessionSkeletonVisible = useDelayedVisibility(sessionLoading, undefined, undefined, timelineEntryGeneration);
  const statusConnecting = sessionOnline && connection === "connecting";
  const statusLive = !selectedHistory && !exitedDisplay && !detachedLive && sessionOnline && connection === "online"
    && shownLiveSession !== null && !shownLiveSession.channel.closed && shownLiveSession.channel === channelRef.current;
  const statusView = statusLive && (sessionStatusView.kind !== "ready" || statusController.isLive(shownLiveSession.channel, sessionStatusView)) ? sessionStatusView
    : statusConnecting ? { kind: "loading" as const }
    : selectedHistory || offlineKey || exitedDisplay ? { kind: "offline" as const } : { kind: "unavailable" as const };
  const liveStatusSessionId = shownLiveSession?.sessionId ?? runtimeRow?.sessionId
    ?? (displayEndpoint && draftSessions[`${endpointDraftKey}\u0000${displayEndpoint.runtimeInstanceId}`]) ?? liveTarget?.preview?.sessionId;
  const statusScope = selectedHistory ?? (offlineKey && knownSession?.[2]
    ? { deviceId: knownSession[0], endpointId: knownSession[1], sessionId: knownSession[2] }
    : liveTarget && liveStatusSessionId ? { ...liveTarget, sessionId: liveStatusSessionId } : null);
  const statusId = statusScope ? makeTimelineScopeId(statusScope) : undefined;
  const record = useSessionDisplayRecord(statusScope, shownLiveSession?.channel, reportHistoryFailure);
  const confirmed = liveViewActive && confirmation?.id === statusId && (statusLive || record.kind !== 'missing') ? confirmation : undefined;
  const savedStatus = confirmedDisplay(record.details, confirmed);
  // 未打开会话时（没有在线 Pi、等待选择或等待快照），标题区与连接提示条只反映 Relay 与网络；没有可连接的 Pi 不是连接故障。
  const liveSessionShown = !coldLaunch && selectedHistory === null && !detachedLive && Boolean(activeDevice && displayEndpoint);
  const recoveryFailed = catchupFailed && !catchingUp;
  const recoveringRecords = liveSessionShown && connection === "online" && catchingUp;
  const recoveringHintVisible = useDelayedVisibility(recoveringRecords, 300, 0);
  const displayConnection = liveSessionShown ? connection : relayStatus;
  const rawConnectionIssue: ConnectionIssueKind | null = selectedHistory !== null || exitedDisplay !== null
    ? null
    : displayConnection === "no_network"
      ? "network"
      : displayConnection === "offline" || displayConnection === "retrying" || displayConnection === "connecting" && connectionFeedback
        ? "relay"
        : liveSessionShown ? connectionFeedback : null;
  // 连接问题在输入区提示行（未打开会话时为主区空态）呈现（ADR-20261105）：3 秒内的抖动不提示，
  // 3 秒后说明正在重连，10 秒后说明原因并提供立即重试；标题区不再显示连接状态。
  const connectionReconnectingDue = useDelayedVisibility(rawConnectionIssue !== null, CONNECTION_HINT_TIMING.reconnectingMs, 0);
  const connectionRetryDue = useDelayedVisibility(rawConnectionIssue !== null, CONNECTION_HINT_TIMING.retryMs, 0);
  const connectionIssue = connectionReconnectingDue ? rawConnectionIssue : null;
  const connectionStage: ConnectionHintStage | null = connectionIssue === null ? null : connectionRetryDue ? "retry" : "reconnecting";
  // 曾经在线后断线、且出现过「无法连接」提示时，恢复连接后以 Toast 提示「连接已恢复」；首次连接不提示。
  const connectionIssueShownRef = useRef(false);
  const everOnlineRef = useRef(false);
  const connectionIssueVisible = connectionRetryDue && rawConnectionIssue !== null;
  useEffect(() => {
    if (connectionIssueVisible) { if (everOnlineRef.current) connectionIssueShownRef.current = true; return; }
    if (displayConnection === "online") everOnlineRef.current = true;
    if (connectionIssueShownRef.current && displayConnection === "online") {
      connectionIssueShownRef.current = false;
      operationNotifications.notify(getMessages().connection.restored);
    }
  }, [connectionIssueVisible, displayConnection, operationNotifications]);
  const currentOwnedLaunch = !selectedHistory && ownedLaunch && launchScopeMatches(liveSession, ownedLaunch.deviceId, ownedLaunch.slot)
    ? ownedLaunch : null;
  const releaseLaunchFallback = currentOwnedLaunch && timelineItems.some((item) => item.kind === "pending"
    ? item.clientRequestId === currentOwnedLaunch.cold.key
    : item.kind === "event" && item.event.kind === "user" && item.event.message_id === currentOwnedLaunch.messageId);
  if (currentOwnedLaunch?.fallback && releaseLaunchFallback) setOwnedLaunch({ ...currentOwnedLaunch, fallback: null });
  const waitScope = connection === "online" && !selectedHistory && liveViewActive && liveSession
    && liveSession.runtimeInstanceId === sessionRuntimeInstanceId ? { ...liveSession, channelId: liveSession.channel.channelId } : null;
  const waitingForOutput = useWaitingForFirstOutput(firstOutput, waitScope, timelineItems, endFirstOutput);
  const compactingNow = displayEndpoint !== null && exitedDisplay === null
    && (compactionActivity?.status === "running" || (pendingAction?.action === "session_compact" && pendingAction.phase !== "unknown"));
  // 压缩已经在消息末尾（进行中或终态）时，不再用「请求未确认」占用输入区提示，避免同一件事出现两处。
  const compactionVisible = compactingNow || (pendingAction?.action === "session_compact" && compactionActivity !== null);
  const operationNotice = useMemo(() => compactionVisible ? null : operationHint(pendingAction, stopRequest, t.operationFeedback), [compactionVisible, pendingAction, stopRequest, t.operationFeedback]);
  const changeComposerDraft = useCallback((value: string) => {
    if (launchRef.current && launchRef.current.handoff?.draftKey !== draftKey) return;
    draftVersionRef.current += 1;
    setDraftFor(draftKey, value);
  }, [draftKey, setDraftFor]);
  const currentLiveSessionOnline = liveSession !== null && sessionOnline && connection === "online"
    && !liveSession.channel.closed && liveSession.deviceId === sessionDeviceId && liveSession.endpointId === sessionEndpointId
    && liveSession.runtimeInstanceId === sessionRuntimeInstanceId && liveSession.sessionId === draftSession;
  const showMinimalSessionControls = currentLiveSessionOnline && negotiatedToolDetails === false;
  const compactCurrentSession = useCallback((prefix?: string) => runMenuCommand("session_compact", prefix), [runMenuCommand]);
  const pmProject = liveTarget ? onlineSessions.find(findRuntimeRow)?.projectId : target?.projectId;
  const pmModel = liveTarget ? currentModel : launchModel;
  const pmScope = liveTarget ? JSON.stringify([liveTarget.deviceId, liveTarget.endpointId, liveIdentity?.runtimeInstanceId,
    shownLiveSession?.sessionId, pmProject]) : pmDraftScope;
  const pmClient = liveTarget ? getControlClient(liveTarget.deviceId) : targetClient;
  // 首份状态可能早于附件交接，也可能晚于首条气泡。接管一次后，重连只走同会话最近确认路径。
  const first = coldLaunch ?? currentOwnedLaunch?.cold;
  const matched = coldLaunch ? launchAttempt?.slot && launchScopeMatches(shownLiveSession, launchAttempt.deviceId, launchAttempt.slot) : currentOwnedLaunch;
  const takingOver = first && matched && statusView.kind === 'ready';
  if (takingOver && confirmedLaunchKey !== first.key) setConfirmedLaunchKey(first.key);
  const quotaSource = useProviderQuotaSource(settingsRoute.open ? null : pmClient, first?.projectId ?? pmProject);
  const pm = useProviderControls({
    scope: pmScope, project: pmProject, client: pmClient,
    model: pmModel, live: !!liveTarget, notify: operationNotifications.notify,
    binding: liveTarget ? pmBinding ?? { groupId: null, stale: false } : launchSelection ? { groupId: launchSelection.groupId, stale: false } : undefined,
    saved(choice, revision) {
      const device = liveTarget ? activeDevice : targetDevice?.device;
      if (!device || !pmProject) return;
      const key = previewKey(device.deviceId, pmProject, device.pairedAt);
      const cached = savedPreview(choice, revision, pmModel, liveTarget ? availableThinkingLevels : launchModel?.available_thinking_levels);
      if (!cached) return;
      if (!liveTarget) {
        launchCatalog.confirmPreview(cached);
        setLaunchPreset(current => current.key === overrideKey && current.unavailableDefault ? { ...current, unavailableDefault: undefined } : current);
      } else void storePreview(key, cached).catch(() => {});
    },
    updated(snapshot, operation) {
      const device = liveTarget ? activeDevice : targetDevice?.device;
      const deleted = operation.kind === 'update' && ['delete_group', 'delete_provider', 'delete_account'].includes(operation.mutation.kind);
      if (deleted && device && pmProject) void pruneProjectQuotas({ deviceId: device.deviceId, pairedAt: device.pairedAt, projectId: pmProject },
        snapshot.groups.map(group => group.id), [...snapshot.providers, ...snapshot.codexAccounts].map(account => account.id)).catch(() => {});
      setPmVersion(v => v + 1);
      if (liveTarget) requestModels();
      else if (pmSelection) {
        const group = snapshot.groups.find(g => g.id === pmSelection.groupId);
        setPmChoice(group?.routes.length ? { key: pmDraftScope, value: { groupId: group.id, revision: snapshot.revision } } : undefined);
      }
    },
    async apply(selection) {
      if (!liveTarget) {
        if (launchRef.current || launcher.busy || !targetClient || !pmProject) throw new Error();
        if (invalidDefault) {
          setLaunchPreset({ key: overrideKey, overrides: {}, unavailableDefault: invalidDefault });
        } else if (launchModel) {
          const model = await modelInGroup(targetClient, pmProject, selection, launchModel);
          if (launchRef.current || getControlClient(target!.deviceId) !== targetClient) throw new Error();
          setLaunchPreset(current => current.key === overrideKey
            ? { ...current, model, selection, overrides: { model, thinkingLevel: switchLevel(model, launchThinking) } }
            : current);
        }
        setPmChoice({ key: pmDraftScope, value: selection });
        return;
      }
      const scope = timelineRuntimeRef.current.currentScope, channel = channelRef.current;
      const configuration = sessionStatusController.current.configuration;
      if (!configuration || configurationSends.has(channel) || timelineRuntimeRef.current.replacing || !scope || !channel || channel !== shownLiveSession?.channel || scope.sessionId !== shownLiveSession.sessionId || piWorkingRef.current
        || blocksWritesRef.current(scope) || blockingSessionAction(pendingActionRef.current) || attachmentComposer.snapshot().active) throw new Error();
      return configuration.group(selection);
    },
  });
  const previewing = first ? !takingOver && confirmedLaunchKey !== first.key : freshSelection && hasLaunchTarget;
  const display = first ? first.display : draftDisplay;
  const binding = statusLive && (!coldLaunch || matched) ? pmBinding : undefined;
  const sameGroup = !binding || !binding.stale && binding.groupId === display?.quota?.groupId;
  const channel = sameGroup && display?.channel ? channelLabel(display.channel, locale === 'en') : undefined;
  const group = sameGroup ? display?.group : undefined;
  const previewLease = previewing && display?.quota?.channelId === pmClient?.channelId ? display?.quota?.groupId : undefined;
  const quotaGroupId = binding ? !binding.stale ? binding.groupId ?? undefined : undefined : previewLease;
  const quotaDevice = devices.find(device => device.deviceId === (first ? launchAttempt?.deviceId ?? currentOwnedLaunch?.deviceId : statusScope?.deviceId ?? target?.deviceId));
  const quotaProject = first?.projectId ?? pmProject ?? undefined;
  const draftOwner = JSON.stringify(['launch', quotaDevice?.deviceId, quotaDevice?.pairedAt, quotaProject]);
  const draftGroup = !first && previewing && choiceCurrent && !invalidDefault && launchSelection
    && (!launchCatalog.launch?.provider_selection || launchCatalog.launch.provider_selection.groupId === launchSelection.groupId
      && launchCatalog.launch.provider_selection.revision === launchSelection.revision) ? launchSelection.groupId : undefined;
  const formal = statusLive && binding && (!first || matched && (!pmProject || first.projectId === pmProject));
  const quota = useWorkspaceQuota({ runtime: timelineRuntimeRef, deviceId: quotaDevice?.deviceId, pairedAt: quotaDevice?.pairedAt,
    projectId: quotaProject, owner: first || previewing ? draftOwner : statusId,
    previewGroup: previewing && !formal ? first ? previewLease : draftGroup : undefined,
    onlineGroup: quotaSource && (formal || previewLease) ? quotaGroupId : undefined,
    invalidated: savedStatus?.displayMeta?.quotaInvalidated,
    sessionId: formal ? statusId : undefined, channelId: formal ? shownLiveSession?.channel.channelId : undefined });
  const channelKind = pm.channelKind ?? (sameGroup && display?.channel?.name === binding?.channel
    && first?.configuration.expectedModel?.id === currentModel?.id ? display?.channel?.kind : undefined);
  useEffect(() => {
    if (!channelKind || !binding?.channel || !currentModel || !formal || !shownLiveSession || shownLiveSession.channel !== channelRef.current) return;
    saveDisplayConfiguration(timelineRuntimeRef.current, { model: currentModel, binding, channelKind, projectId: quotaProject });
  }, [channelKind, binding, currentModel, formal, shownLiveSession, quotaProject, timelineRuntimeRef]);
  const providerContext = { ...pm, chooseModelRequest: pmModelRequest, invalidDefault: liveTarget ? undefined : invalidDefault,
    unavailableDefault: liveTarget ? undefined : unavailableDefault };
  const setComposerModel = useCallback((model: WireModel) => { sendCommandAction({ action: "model_set", provider: model.provider, modelId: model.id }); }, [sendCommandAction]);
  const setComposerThinking = (level: ThinkingLevel) => {
    const target = onlineConfig?.preview?.model ?? currentModel;
    if (target) sendCommandAction({ action: 'thinking_set', provider: target.provider, modelId: target.id, level });
  };
  // 恢复只是取得运行权。原操作必须在同一会话、同一分支的同步完成后，走和在线点击相同的入口。
  const continueIntent = useEffectEvent((attempt: LaunchAttempt, channel: PeerChannel, matchesBranch: boolean) => {
    if (launchRef.current !== attempt || !attempt.intent) return;
    const scope = getCurrentLiveScope(channel);
    const intent = attempt.intent;
    if (!attempt.slot || !launchScopeMatches(scope, attempt.deviceId, attempt.slot) || !matchesBranch || channel.closed
      || !sendReadyRef.current || timelineRuntimeRef.current.replacing || isSwitchPending() || settingsRoute.open
      || getControlClient(attempt.deviceId) !== attempt.controlClient || draftKey !== attempt.draftKey
      || draftKeyRef.current !== draftKey || (draftVersionsRef.current.get(draftKey) ?? 0) !== attempt.draftVersion
      || blocksWritesRef.current(scope)) { failLaunch(); return; }
    // 先消费意图，避免同步回包或 React 的 Effect 重放导致再次提交。
    storeLaunch(null);
    if (intent.kind === "withdraw-message") { confirmWithdraw(intent); return; }
    if (intent.kind === "command") {
      // 恢复成功不是命令受理。与在线共用最终门禁和按版本清理，恢复失败仍保留查询串。
      const { action } = intent.request;
      if (action === "session_compact" || action === "session_reload") runMenuCommand(action, intent.menuPrefix);
      else sendCommandAction(intent.request);
      return;
    }
    const items = attachmentComposer.snapshot().items;
    if (items.length !== intent.attachments.length || items.some((item, i) => item.id !== intent.attachments[i])
      || !attachmentComposer.canSubmitLocal() || draft !== attempt.text) { setError(LAUNCH_FAILED_FEEDBACK); return; }
    sendMessage(intent.localCommand);
  });
  useEffect(() => {
    const attempt = launchAttempt;
    if (!attempt?.intent || !attempt.slot || !liveSession || !currentLiveSessionOnline || !sendReady || !toolDetailsSupported
      || !launchScopeMatches(getCurrentLiveScope(liveSession.channel), attempt.deviceId, attempt.slot)) return;
    if (attempt.intent.kind === "send" && attempt.intent.attachments.length && attachments.snapshot.capability.status !== "supported") {
      if (attachments.snapshot.capability.status === "unsupported") failLaunch();
      return;
    }
    const { anchor } = attempt;
    const current = anchor && timelineRuntimeRef.current.formalEvents().find(event => event.event_seq === anchor.seq);
    if (!anchor || current) { continueIntent(attempt, liveSession.channel, !anchor || current?.event_id === anchor.id); return; }
    const loader = historyLoaderRef.current;
    if (!loader) { failLaunch(); return; }
    let cancelled = false;
    void loader.fetchEventId(anchor.seq).then(eventId => { if (!cancelled) continueIntent(attempt, liveSession.channel, eventId === anchor.id); });
    return () => { cancelled = true; };
  }, [launchAttempt, liveSession, currentLiveSessionOnline, sendReady, toolDetailsSupported, getCurrentLiveScope, attachments.snapshot.capability.status, failLaunch, timelineRuntimeRef, historyLoaderRef]);
  const startupLoadingVisible = useDelayedVisibility(startupState === "loading");
  const canAttach = !preparingFiles && !workspaceBusy && !launchAttempt && toolDetailsSupported && connection === "online" && attachments.snapshot.capability.status === "supported" && !attachments.snapshot.active;
  const liveScopeForRow = (row: UnifiedSession): SessionNameTarget | null => {
    if (!row.liveReady || row.liveness !== "online" || row.slotId === undefined || row.sessionId === undefined
      || !row.slot?.runtime_instance_id || row.endpoint?.endpoint_id !== row.slotId || row.endpoint.runtime_instance_id !== row.slot.runtime_instance_id) return null;
    const scope = { deviceId: row.deviceId, endpointId: row.slotId, runtimeInstanceId: row.slot.runtime_instance_id, sessionId: row.sessionId };
    if (blocksWritesRef.current(scope) || findRuntimeRow(row) && verifiedLiveSessionId !== undefined && row.sessionId !== verifiedLiveSessionId) return null;
    return scope;
  };
  const resolvePinRow = (row: UnifiedSession, generation: number, controlRuntimeId?: string) => {
    if (generation !== relayConnectionGeneration || controlRuntimeId !== deviceReads.get(row.deviceId)?.controlRuntimeId
      || !getControlClient(row.deviceId)) return null;
    const current = sessionsByKey.get(row.key);
    if (!current?.slot || current.slotId !== row.slotId || current.sessionId !== row.sessionId
      || (current.slot.state === "unknown" && current.pinnedAt === undefined)) return null;
    // 已核实原生会话被替换时不能借旧列表投递；Worker 正在换代本身不限制元数据操作。
    if (findRuntimeRow(current) && verifiedLiveSessionId !== undefined && current.sessionId !== verifiedLiveSessionId) return null;
    return current;
  };
  const canPinRow = (row: UnifiedSession) => !!resolvePinRow(row, relayConnectionGeneration, deviceReads.get(row.deviceId)?.controlRuntimeId);
  const resolvePinRowRef = useRef<typeof resolvePinRow | null>(null);
  useLayoutEffect(() => {
    resolvePinRowRef.current = resolvePinRow;
    return () => { resolvePinRowRef.current = null; };
  });
  // 本地工作区通常很快打开：300ms 内完成不显示加载屏，只留与启动图同色的底，避免启动后闪一下；出现后至少保留 500ms。
  useLayoutEffect(() => updateGuard.register(() => startupState === 'ready' && !confirmPendingRef.current && !launchRef.current && !hasColdFiles()
    && !detached.snapshot().length && !fileTasks.busy && !attachmentComposer.draftScopes().length && !configurationSends.snapshot().pending.length
    && !preparing.size && draftsSaved(draftsRef.current)
    && !Array.from(document.querySelectorAll<HTMLMediaElement>('video,audio')).some(element => !element.paused && !element.ended)),
  [updateGuard, startupState, hasColdFiles, detached, fileTasks, attachmentComposer, configurationSends, preparing, draftsSaved]);
  if (startupState === "loading" || (startupState === "ready" && startupLoadingVisible)) return <StartupLoading visible={startupLoadingVisible} />;
  if (startupState === "error") return <StartupErrorView error={startupError} onRetry={() => window.location.reload()} />;
  const renameScopeForRow = (row: UnifiedSession): SessionNameScope | null => {
    const scope = liveScopeForRow(row);
    const discovered = onlineDevices.get(row.deviceId);
    if (!scope || !discovered || launcher.busy || launchAttempt) return null;
    if (findRuntimeRow(row) && ((pendingAction?.action === "session_message_withdraw" ? blockingSessionAction(pendingAction) : pendingAction)
      || stopRequest)) return null;
    return { ...scope, generation: relayConnectionGeneration, controlRuntimeId: discovered.controlRuntimeId };
  };
  const rowObservation = (row: UnifiedSession) => row.endpoint && row.sessionId ? currentNameObservation({ deviceId: row.deviceId,
    endpointId: row.endpoint.endpoint_id, runtimeInstanceId: row.endpoint.runtime_instance_id, sessionId: row.sessionId }) : undefined;
  const liveObservation = shownLiveSession && !detachedLive ? currentNameObservation(shownLiveSession) : undefined;
  const displaySessionRow = (row: UnifiedSession): UnifiedSession => {
    if (completedSessionKeys.has(row.key)) row = { ...row, completedUnseen: true };
    const observation = rowObservation(row);
    if (!observation) return row;
    const sessionName = observation.name;
    const title = sessionName || row.history?.firstUserPreview || row.fallbackTitle || row.title;
    return title === row.title && sessionName === row.sessionName ? row : { ...row, title, sessionName };
  };
  // 发现常早于槽位清单；准备期间不把同槽位的无身份端点另画成一条项目行，也不据此授予会话身份。
  const navigationRows = launchNavigation?.sessions ?? detachedNavigation.rows;
  const displayedSessions = navigationRows.filter(row => row.sessionId || !row.endpointId || !preparing.size || !navigationRows.some(original => {
    if (row.deviceId !== original.deviceId || row.endpointId !== original.endpointId) return false;
    const send = preparing.get(original.key);
    return send && send.phase !== "failed" && send.phase !== "unknown";
  })).map(displaySessionRow);
  const navigation: WorkspaceNavigationProps = {
    devices, pairingPresence, deviceActivity, onPair: openPairing,
    onSettings: () => { if (!launchRef.current?.files.length) cancelLaunch(); openSettings({ kind: "workspace" }); },
    onSwitchIntent: (target) => {
      if (!switchesTo(target)) return;
      if (!launchRef.current?.files.length) leaveLaunch();
      if (!coldLaunch) {
        if (target.kind === "chat" && target.key) prepareSwitch(sessions.find(row => row.key === target.key));
        beginSwitchOut();
      }
    },
    onRename: (device) => { setRenameFocusOrigin(focusedElement()); setRenameDevice(device); },
    onRemove: (device) => requestConfirmation({ kind: "remove-pairing", label: displayDevice(device), device }),
    chat: {
      computerFilter,
      sessions: displayedSessions, selectedKey: navigationSelection, busy: launcher.busy,
      paging: sessionWindow.paging, scopeKey: sessionWindow.scopeKey, pinMotion: sessionWindow.pinMotion,
      canSelect: row => !!resolveRow(row),
      onNew: newWorkspace, onSelect: selectRow, onReselect: restoreSwitchOut,
      pinPendingKeys,
      canPin: canPinRow,
      onSetPinned: (row, pinned) => {
        if (pendingPins.current.has(row.key)) return false;
        const current = resolvePinRowRef.current?.(row, relayConnectionGeneration, deviceReads.get(row.deviceId)?.controlRuntimeId);
        if (!current || (current.pinnedAt !== undefined) === pinned) return false;
        const reader = deviceReads.get(row.deviceId)?.readerId;
        if (!reader || !latestRow(row)) return false;
        const action = { reader, finished: false, filter: computerFilter.deviceId };
        pendingPins.current.set(row.key, action);
        const active = () => pendingPins.current.get(row.key) === action;
        setPinPendingKeys(new Set(pendingPins.current.keys()));
        void unified.setSessionPin(current, pinned, () => { if (active()) setError(t.chat.pinUnknown); }).then(() => {
          if (!active()) return;
          action.finished = true;
          setPinPendingKeys(new Set(pendingPins.current.keys()));
        }, () => {
          if (!active()) return;
          pendingPins.current.delete(row.key);
          setPinPendingKeys(new Set(pendingPins.current.keys()));
          setError(t.chat.pinFailed);
        });
        return true;
      },
      canRename: (row) => !preparing.has(row.key) && (row.canResume && !launchAttempt || renameScopeForRow(row) !== null),
      onRename: (candidate, origin) => {
        const row = latestRow(candidate);
        if (!row) return;
        const client = getControlClient(row.deviceId);
        if (row.canResume && row.slot && client && !launchRef.current) {
          setRenameSession({ row, client, origin, initialName: row.sessionName ?? "" });
          return;
        }
        const scope = renameScopeForRow(row);
        if (scope && (!findRuntimeRow(row) || currentLiveSessionOnline && row.sessionId === liveSession?.sessionId)
          && canWriteSessionName(scope)) setRenameSession({ scope, origin, initialName: row.sessionName ?? "" });
      },
      onRefresh: () => {
        void unified.manualRefresh();
        void refreshHistory();
        if (localSlots.failed) localSlots.retry();
      },
    },
  };
  const computerName = activeDevice ? displayDevice(activeDevice) : t.navigation.fallbackLabel;
  const titleRow = preparingMessage?.row ?? selectedRow ?? offlineRow ?? (verifiedLiveSessionId === undefined ? runtimeRow : undefined);
  const titleRowObservation = titleRow ? rowObservation(titleRow) : undefined;
  const activeTitle = titleRow ? (titleRowObservation ? titleRowObservation.name : titleRow.sessionName) || titleRow.fallbackTitle
    : liveObservation?.name || (selectedHistory ? selectedHistory.name?.trim() || selectedHistory.sessionId.slice(0, 8)
      : runtimeRow?.fallbackTitle || (displayEndpoint ? displayEndpoint.name?.trim() || displayEndpoint.endpointId.slice(0, 8) : undefined));
  const projectLabel = selectedRow?.projectName ?? runtimeRow?.projectName ?? offlineRow?.projectName ?? cwdName(displayEndpoint?.cwd);
  const workspace = titleRow?.slot?.workspace;
  const liveReadOnly = !coldLaunch && workspace?.kind === "worktree" && workspaceReadOnly(workspace);
  const titleContext = activeDevice ? sessionLocation(computerName, projectLabel, workspace, t.sessionStatus.worktree) : null;
  const titleBar: PwaWorkspaceTitleBar = coldLaunch ? { title: coldLaunch.projectName,
    prefix: sessionLocation(coldLaunch.deviceName, coldLaunch.projectName, undefined, t.sessionStatus.worktree, coldLaunch.worktree?.name),
    showTitle: true, navigationNotice: completedSessionKeys.size > 0 } : {
    title: activeTitle ?? "Pi Air", prefix: titleContext, showTitle: Boolean(activeTitle),
    statusLabel: liveReadOnly ? t.common.readOnly : undefined,
    navigationNotice: completedSessionKeys.size > 0,
  };
  const connectionHintView = connectionHint(connectionIssue, connectionStage, displayConnection === "connecting" || displayConnection === "retrying", {
    reconnecting: t.connection.reconnectingHint, relayAutoRetrying: t.connection.relayAutoRetrying, unavailable: t.connection.unavailable, networkWaiting: t.connection.networkWaiting,
  });
  const composerCatalog = connection === "online" && commandCatalog?.scope.deviceId === displayEndpoint?.deviceId
    && commandCatalog?.scope.endpointId === displayEndpoint?.endpointId && commandCatalog?.scope.runtimeInstanceId === displayEndpoint?.runtimeInstanceId
    && commandCatalog?.scope.sessionId === draftSession ? commandCatalog : null;
  const workspaceHint: OperationHint | null = workspaceBusy
    ? { transitionKey: "workspace:switch", text: t.workspace.switching, busy: true, tone: "running", exitImmediately: true } : null;
  const composerRecoveryHint: OperationHint | null = liveSessionShown && connection === "online" && !sendReady
    ? recoveryFailed ? { transitionKey: "history:recovery-failed", text: t.composer.historyRecoveryFailed, tone: "error", busy: false }
      : recoveringRecords && recoveringHintVisible ? { transitionKey: "history:recovering", text: t.composer.historyRecovering, tone: "running", busy: true, exitImmediately: true } : null
    : null;
  const composerRetryHint = liveSessionShown && connection === "online" && !exitedDisplay && !compactionVisible ? agentRetryHint : null;
  const retryDisabled = retryPending || displayConnection === "connecting";
  const composerConnectionHint: OperationHint | null = connectionHintView ? {
    transitionKey: connectionIssue === "network" ? "connection:offline" : !connectionHintView.retry ? "connection:reconnecting"
      : connectionHintView.busy ? "connection:auto-retry" : "connection:manual-retry",
    text: connectionHintView.text, tone: "neutral", busy: connectionHintView.busy,
    action: connectionHintView.retry ? { label: t.connection.retryNow, onAction: retryCurrentSession, disabled: retryDisabled } : undefined,
  } : null;
  const showReloadConnectionHint = pendingAction?.action === "session_reload" && pendingAction.phase === "unknown" && connectionIssue !== null;
  // 时间线展示状态（展开选择、阅读器选择）只属于同一真实会话；会话尚未确认属于当前 Pi 时不沿用旧来源。
  const liveSourceKey = resourceKey ?? preparingMessage?.row.key;
  // 首发气泡交给正式正文后沿用原 DOM 键；仅展示身份跨运行代，旧投递仍由 currentOwnedLaunch 严格核对。
  const timelineKey = coldLaunch?.key ?? (ownedLaunch && resourceKey === workspaceSessionKey(ownedLaunch.deviceId, ownedLaunch.slot.slot_id, ownedLaunch.slot.session_id)
    ? ownedLaunch.cold.key : undefined);
  const fallbackLaunch = currentOwnedLaunch?.fallback && !releaseLaunchFallback ? currentOwnedLaunch : null;
  const projectedLaunch = coldLaunch ?? fallbackLaunch?.cold;
  const launchPayload = coldLaunch ? launchAttempt : fallbackLaunch?.fallback;
  const optimisticMessage = projectedLaunch && launchPayload ? coldLaunchMessage(projectedLaunch, launchPayload.text) : null;
  const withdrawInProgress = withdrawBlocksChat(pendingAction);
  const canWithdraw = !coldLaunch && !selectedHistory && !offlineKey && !exitedDisplay && !detachedLive && !liveReadOnly
    && currentLiveSessionOnline && toolDetailsSupported;
  const waitingConfig = localMessages.pending.find(item => item.key === draftKey);
  const configBusy = !!(onlineConfig?.changing || onlineConfig?.unverified || waitingConfig);
  const withdrawDisabled = configBusy || !!preparingMessage || !sendReady || switching || withdrawInProgress || blockingSessionAction(pendingAction) !== null;
  const getWithdrawBinding = (target: MessageWithdrawTarget) => {
    if (!canWithdraw || withdrawDisabled || configurationBusy() || isSwitchPending() || launchRef.current || !sendReadyRef.current || timelineRuntimeRef.current.replacing
      || !toolDetailsSupportedRef.current || helloRequestRef.current !== null || blockingSessionAction(pendingActionRef.current)) return null;
    const channel = channelRef.current;
    const scope = channel && getCurrentLiveScope(channel);
    if (!channel || channel.closed || !scope || scope.sessionId !== target.sessionId || blocksWritesRef.current(scope)) return null;
    const connectionGeneration = connectionGenerationRef.current;
    const key = sessionDraftKey(scope.deviceId, scope.endpointId, scope.sessionId);
    return key === draftKeyRef.current ? { channel, scope, connectionGeneration, draftKey: key } : null;
  };
  const requestWithdraw = (target: MessageWithdrawTarget, origin: HTMLButtonElement) => {
    if (resumable && target.sessionId === resumable.sessionId && !withdrawDisabled && !isConfirmationOpen()) {
      requestConfirmation({ target, kind: "withdraw-message", draftKey }, origin);
      return;
    }
    const binding = getWithdrawBinding(target);
    if (!binding || isConfirmationOpen() || confirmPendingRef.current) return;
    requestConfirmation({ target, kind: "withdraw-message", draftKey: binding.draftKey, selfSenderRef: binding.scope.selfSenderRef }, origin);
  };
  function confirmWithdraw(action: WithdrawConfirmation) {
    setConfirmAction(null);
    const { target } = action;
    if (resumable && action.draftKey === draftKeyRef.current && target.sessionId === resumable.sessionId) { resumeFor(action); return; }
    const binding = getWithdrawBinding(target);
    // 弹窗期间可能重握手。首次发送前重新核对电脑、槽位、运行实例、会话、Owner 与当前分支；已发出的请求仍只认原连接。
    if (!binding || binding.draftKey !== action.draftKey || action.selfSenderRef !== undefined && binding.scope.selfSenderRef !== action.selfSenderRef
      || !timelineRuntimeRef.current.formalEvents().some(event => event.kind === "user" && event.session_id === target.sessionId && event.message_id === target.messageId)) {
      operationNotifications.notify(t.operationFeedback.withdrawNotSent, { kind: "info" });
      return;
    }
    const { channel, scope, connectionGeneration, draftKey } = binding;
    const requestId = id();
    const type = "session_message_withdraw";
    operationNotifications.clearAction(type);
    setPendingAction({ id: requestId, sessionId: scope.sessionId, action: type, phase: "pending", startedAt: Date.now(),
      withdrawRequest: { ...target, channelId: scope.channelId, connectionGeneration, draftKey } });
    if (!channel.send({ protocol_version: WIRE_SESSION_VERSION, type, id: requestId, channel_id: scope.channelId, session_id: scope.sessionId, leaf_id: scope.leafId, message_id: target.messageId })) {
      setPendingAction(null);
      operationNotifications.show(actionSendFailureFeedback(type));
      return;
    }
    // 交接只发生在确认退出时，不随 Host 回执或重握手再次抢焦点。
    focusAfterConfirmation(() => navigationSourceRef.current === navigationSource && draftKeyRef.current === draftKey && !isSwitchPending()
      ? document.querySelector<HTMLTextAreaElement>(".pwa-workspace-view .pwa-composer-input:not([readonly])") : null);
  }
  const sending = attachments.snapshot.sending;
  const localSending = !!sending && !sending.waitingForConfiguration && sending.context.draftKey === draftKey && !coldLaunch;
  const bubbleUpload = localSending && !sending.context.queueExpected;
  const upload = localSending ? {
    clientRequestId: sending.id, text: sending.text, tiles: attachments.items, disabled: attachments.snapshot.committing,
    onRemove: removeAttachment, onRetry: retryAttachment,
  } : undefined;
  const waiting = localSending ? undefined : waitingConfig;
  const queuedUpload = waiting?.context.queueExpected ? { clientRequestId: waiting.id, text: waiting.text.trim(), tiles: [],
    onRemove: removeAttachment, onRetry: retryAttachment, disabled: true } : sending?.context.queueExpected ? upload : undefined;
  const liveItems = coldLaunch && optimisticMessage ? [optimisticMessage] : timelineItems
    .filter((item): boolean => !isQueuedMessage(item) && belongsToShownSession(item));
  const retryScope = currentLiveSessionOnline && toolDetailsSupported && !selectedHistory && !offlineKey && !liveReadOnly
    && !detachedLive && !exitedDisplay && sendReady && !switching && !launchAttempt && !waitingConfig && !preparingMessage
    && !attachments.snapshot.active && !onlineConfig?.changing && onlineConfig?.status !== 'loading' && !withdrawInProgress && !reloadBlocksChat(pendingAction)
    ? timelineRuntimeRef.current.currentScope : null;
  const shownDraft = selectedHistory ? sessionDraftKey(selectedHistory.deviceId, selectedHistory.endpointId, selectedHistory.sessionId) : draftKey;
  const failures = localMessages.failed.filter(item => !coldLaunch && item.key === shownDraft);
  if (selectedHistory && awaitingHistoryHead && failures.length) liveItems.length = 0;
  // 早先的失败消息重试时，等待、上传及再次失败都沿用第一次点击的时间，不跳到新消息后面。
  const insertLocal = (bubble: Extract<TimelineViewItem, { kind: 'pending' }>) => {
    const index = liveItems.findIndex(next => next.kind === 'pending' && next.createdAt > bubble.createdAt);
    if (index < 0) liveItems.push(bubble);
    else liveItems.splice(index, 0, bubble);
  };
  for (const item of failures) insertLocal(configurationSends.bubble(item, retryScope ?? undefined));
  if (!coldLaunch && optimisticMessage) liveItems.push(optimisticMessage);
  // 仅在本窗口投影上传，不把它登记为待查账或已占队位的消息。交接复用相同的 pending key。
  if (waiting && !waiting.context.queueExpected) insertLocal({ kind: 'pending', id: `pending:${waiting.id}`,
    clientRequestId: waiting.id, requestId: waiting.id, createdAt: waiting.createdAt, text: waiting.text.trim(), delivery: 'pending',
    localCommand: waiting.localCommand, localFiles: waiting.attachmentCount ? attachments.items : undefined });
  if (bubbleUpload) insertLocal({ kind: "pending", id: `pending:${sending.id}`,
    clientRequestId: sending.id, requestId: sending.id, createdAt: waitingConfig?.createdAt ?? sending.createdAt, text: sending.text,
    localCommand: sending.context.localCommand, delivery: "pending" });
  const waitingItem: TimelineViewItem | undefined = preparingMessage && {
    kind: "pending", id: `pending:${preparingMessage.id}`, clientRequestId: preparingMessage.id, requestId: preparingMessage.id,
    text: preparingMessage.text.trim(), localCommand: preparingMessage.localCommand, createdAt: preparingMessage.createdAt,
    delivery: waitForResume ? "pending" : preparingMessage.phase === "unknown" ? "unknown_delivery" : "failed",
    deliveryFailure: preparingMessage.phase === "failed" ? { code: "unavailable", retryable: preparingMessage.error !== "slot_unknown" } : undefined,
  };
  if (waitingItem) liveItems.push(waitingItem);
  const recoveryMessage = preparingMessage ? {
    clientRequestId: preparingMessage.id, tiles: attachments.items.filter(item => preparingMessage.files.includes(item.id)),
    unconfirmed: preparingMessage.phase === "unknown", recovery: {
      reason: preparingMessage.error ? t.controlErrors[preparingMessage.error] : undefined,
      retry: resumable || currentLiveSessionOnline || sessions.some(row => row.key === preparingMessage.row.key && row.liveReady)
        ? () => sends.retry(preparingMessage) : undefined,
      check: preparingMessage.requestId && getControlClient(preparingMessage.deviceId)
        ? () => { void launcher.checkResume(preparingMessage.deviceId, preparingMessage.requestId!); } : undefined,
      restore: preparingMessage.error === "slot_unknown" ? undefined : () => {
        if (isSwitchPending() || draftKeyRef.current !== preparingMessage.context.draftKey || preparingMessage.phase !== "failed") return;
        const { deviceId, slot, files } = preparingMessage;
        if (draftsRef.current[draftKey] || attachmentComposer.hasOtherFiles({ deviceId, endpointId: slot.slot_id, sessionId: slot.session_id }, files)) {
          notifyQueue(t.queued.processDraftFirst); return;
        }
        setDraftFor(draftKey, preparingMessage.text);
        sends.remove(preparingMessage);
      },
    },
  } : undefined;
  const uploadingResume = bubbleUpload && !!sending.context.clientRequestId && !attachments.snapshot.issue;
  const immediateWorking = coldLaunch?.phase === "launching" || waitingForOutput || !!waitForResume || uploadingResume;
  const hasOnlineComputer = targets.some((entry) => entry.online);
  const freshWithComputer = hasOnlineComputer && !liveViewActive && !offlineKey && !selectedHistory;
  const showLiveSkeleton = !freshWithComputer && !coldLaunch;
  const launchSource = launchAttempt?.cold && launchAttempt.draftKey === newDraftKey && launchAttempt.coldVersion === getColdAttachmentVersion()
    ? coldAttachments.items : [];
  const importing = !!coldLaunch && !!launchAttempt?.handoff?.receipt && sending?.id === coldLaunch.key;
  const removeLaunchFile = (id: string) => {
    const attempt = launchRef.current;
    if (!attempt?.cold || attempt !== launchAttempt || attempt.cold.phase !== "launching" || attempt.coldVersion !== getColdAttachmentVersion()) return;
    const index = launchSource.findIndex(item => item.id === id);
    if (index < 0) return;
    const receipt = attempt.handoff?.receipt;
    const snapshot = attachmentComposer.snapshot();
    if (receipt && (snapshot.committing || snapshot.sending?.id !== attempt.cold.key)) return;
    // 先收缩原始意图，避免最后一件被移除后，同步提交或重试又带回它。
    coldAttachments.remove(id);
    attempt.files = coldAttachments.getFiles();
    attempt.coldVersion = getColdAttachmentVersion();
    if (receipt) removeSessionFile(snapshot.items[index].id);
    if (!attempt.files.length && !attempt.text.trim() && attempt.slot && launchRef.current === attempt) {
      rollbackLaunchRef.current(attempt);
      storeLaunch(null);
    }
  };
  const liveTimeline = <MessageList completionMarker={completionMarker} commands={composerCatalog?.commands} sourceKey={liveSourceKey} entry={timelineEntry} timelineKey={timelineKey} items={liveItems}
    coldMessage={recoveryMessage ?? (bubbleUpload ? { ...upload!, unconfirmed: false } : projectedLaunch && launchPayload ? { clientRequestId: projectedLaunch.key,
      tiles: launchTiles(launchPayload.files, launchSource, launchAttempt?.handoff?.receipt, attachments.snapshot),
      disabled: attachments.snapshot.committing, onRemove: coldLaunch?.phase === "launching" ? removeLaunchFile : undefined,
      onRetry: importing ? id => {
        const index = launchSource.findIndex(item => item.id === id);
        const item = attachments.snapshot.items[index];
        if (item && launchAttempt === launchRef.current) retrySessionFile(item.id);
      } : undefined, unconfirmed: projectedLaunch.phase === "unconfirmed",
      failureReason: projectedLaunch.failure ? t.controlErrors[projectedLaunch.failure] : undefined } : undefined)}
    initialBudget={initialBudget} cachedPreview={cachedPreview}
    hasEarlier={!coldLaunch && hasEarlier} catchupLoading={!coldLaunch && catchupLoading}
    loadingEarlier={!coldLaunch && loadingEarlier} onLoadEarlier={loadEarlier}
    resolvePosition={resolvePosition} earlierAttempt={earlierAttempt}
    loadEarlierFailed={loadEarlierFailed} autoLoadEarlier={!followingOutput} listRef={messageListRef} bottomSentinelRef={bottomSentinelRef} onScroll={handleScroll}
    isLive={freshWithComputer || Boolean(coldLaunch) || connection === "online" && !detachedLive}
    fileSourceCurrent={!coldLaunch} liveEmpty={confirmedEmpty || undefined}
    immediateWorking={immediateWorking} running={!coldLaunch && (displayEndpoint?.working === true || timelineDisplayPending)}
    compacting={!coldLaunch && compactingNow} notices={coldLaunch ? undefined : compactionLedger.notices} onReadingChange={onToolReading}
    loading={showLiveSkeleton && (sessionLoading || sessionSkeletonVisible)}
    skeletonVisible={showLiveSkeleton && sessionSkeletonVisible} topNotice={!coldLaunch && sessionSwitched ? t.workspace.sessionSwitched : null}
    onRetryFailed={retryMessage} onCheckStatus={coldLaunch ? checkColdLaunch : toolDetailsSupported ? checkDeliveryStatus : undefined}
    onWithdrawMessage={canWithdraw || resumable ? requestWithdraw : undefined} withdrawDisabled={withdrawDisabled} />;
  const actualChannel = binding?.channel && channelKind ? channelLabel({ name: binding.channel, kind: channelKind }, locale === 'en')
    : displayChannelName(savedStatus, locale === 'en');
  const sessionStatus: SessionStatusProps | undefined = previewing ? {
    view: { kind: 'loading' }, title: titleBar.title, identity: first?.key ?? pmDraftScope, ...quota,
    deviceName: first?.deviceName ?? (targetDevice && displayDevice(targetDevice.device)), quotaSource: quota.quotaScope ? quotaSource : undefined,
    preview: {
      model: first && matched && confirmed?.model !== undefined ? savedStatus?.model : (first ? first.configuration.expectedModel : launchModel)?.name,
      thinking: first && matched && confirmed?.thinking !== undefined ? savedStatus?.thinking : (first ? first.thinking : launchThinking) ?? undefined,
      branch: display?.branch,
      groupName: binding?.groupName ?? group?.groupName,
      channel: binding?.stale ? undefined : binding?.channel ? actualChannel : channel,
      imageAccount: binding?.stale ? undefined : binding?.imageAccount ?? group?.imageAccount,
      quotaGroupId,
    },
  } : statusScope || !detachedLive && activeDevice && displayEndpoint ? {
    view: statusView, confirmedConfig: confirmed ? savedStatus : undefined,
    title: titleBar.title, saved: savedStatus, identity: statusId, ...quota,
    providerBinding: binding, providerChannel: actualChannel, providerModel: savedStatus?.model,
    quotaSource: formal && quota.quotaScope ? quotaSource : undefined,
    deviceName: workspace?.kind === 'worktree' ? [computerName, projectLabel].filter(Boolean).join(' · ') : computerName,
  } : undefined;
  const values = statusValues(sessionStatus);
  const displayProps = { modelName: values.model ?? null, thinking: safeThinkingLevel(values.thinking), displayChannel: values.channel };
  const buttonDisplay = values.model ? { modelName: values.model, thinking: displayProps.thinking } : undefined;
  const resumeModel = resolveEndpointModel(resumeCatalog.models, selectedHistory?.model);
  // 历史与实时页的底栏兄弟节点数量不同，稳定键保留正在输入的 textarea、选区和软键盘。
  const recoveryComposer = resumable || preparingMessage ? <MessageComposer key="session-composer" displayChannel={values.channel} commandButtonPresentation={buttonDisplay} commandPendingAction={null} menuScopeKey={draftKey} draft={draft} onDraftChange={changeComposerDraft}
    launchPending={resumingTarget} operationHint={resumingTarget ? { text: t.chat.resumingNotice, tone: "running", busy: true } : null} isOnline sendReady={!preparingMessage && !switching && !launcher.busy && attachmentComposer.canSubmitLocal()} isWorking={false} stopping={false}
    commandsEnabled={!preparingMessage} modelSettingsEnabled={!preparingMessage}
    attachments={preparingFiles ? [] : attachments.items} attachmentNotice={attachments.notice} canAttach={!resumingTarget && !preparingFiles} sendingAttachments={false}
    onAddFiles={addAttachmentFiles} onRemoveAttachment={removeAttachment} onRetryAttachment={retryAttachment}
    onSend={(localCommand?: LocalCommand) => resumeFor({ kind: "send", localCommand, attachments: attachmentComposer.snapshot().items.map(item => item.id) })} onStop={() => {}}
    commandModels={resumeCatalog.models} commandModelsStatus={resumeCatalog.modelsStatus === "ready" ? "success" : resumeCatalog.modelsStatus}
    commandModelsHasMore={resumeCatalog.modelsHasMore} onMoreModels={resumeCatalog.loadMoreModels} onRetryModels={resumeCatalog.retryModels}
    commandCurrentModel={resumeModel ?? null} commandAvailableThinkingLevels={resumeModel?.available_thinking_levels ?? null}
    commandCurrentModelFallback={selectedHistory?.model ?? null} commandThinking={safeThinkingLevel(selectedHistory?.thinking)}
    commands={resumeCatalog.commands} commandsStatus={resumeCatalog.commandsStatus === "ready" ? "success" : resumeCatalog.commandsStatus}
    commandsTruncated={resumeCatalog.commandsTruncated} onCommandMenuOpen={resumeCatalog.openCommands} onRetryCommands={resumeCatalog.retryCommands}
    onCommandsOpen={resumeCatalog.openModels} showSessionNameCommand onReloadSession={menuPrefix => resumeFor({ kind: "command", request: { action: "session_reload" }, menuPrefix })}
    onCompactSession={menuPrefix => resumeFor({ kind: "command", request: { action: "session_compact" }, menuPrefix })}
    onSetModel={model => resumeFor({ kind: "command", request: { action: "model_set", provider: model.provider, modelId: model.id } })}
    onSetThinking={level => resumeModel && resumeFor({ kind: 'command', request: { action: 'thinking_set', level,
      provider: resumeModel.provider, modelId: resumeModel.id, resume: true } })} />
    : offlineRow ? <ReadOnlyComposer notice={controlNotice(offlineRow)} {...displayProps} /> : null;
  const selectNewTarget = (next: NewSessionTarget) => {
    leaveLaunch();
    selectWorktree(undefined);
    selectTarget(next);
  };
  const freshWorkspace = <TimelineWorkspace
    timeline={hasOnlineComputer ? liveTimeline : <NewSessionWorkspace contentRef={attachStandaloneTimeline} target={target} devices={targets} onSelect={selectNewTarget} onMore={(deviceId) => { void unified.loadMoreProjects(deviceId); }} onManage={manageComputers} />}
    footer={<MessageComposer newSession displayChannel={values.channel} readOnly={!hasOnlineComputer || needsComputerChoice} hideBuiltins commandsEnabled={canLaunchTarget} modelSettingsEnabled={canLaunchTarget}
      operationHint={hasOnlineComputer && needsComputerChoice ? { text: t.chat.filteredComputerOffline, tone: "neutral", busy: false }
        : !choiceCurrent ? { text: worktreeChoice?.rejection === "busy" ? t.workspace.worktreeInUse : t.workspace.reselectWorktree, tone: "neutral", busy: false } : null}
      menuScopeKey={JSON.stringify([target, newDraftKey, launchCatalog.selectionSeq])} launchPending={Boolean(launchAttempt) || launcher.busy}
      topTray={hasOnlineComputer ? <TargetSelectionTray target={target} devices={targets} onSelect={selectNewTarget}
        client={hasLaunchTarget ? targetClient : null} worktree={worktreeChoice?.tree} onWorktreeChange={(tree) => {
          if (launchRef.current || !target?.projectId || !targetClient || getControlClient(target.deviceId) !== targetClient) return;
          startupSelectionPending.current = false;
          selectWorktree(tree ? { deviceId: target.deviceId, projectId: target.projectId, client: targetClient, tree } : undefined);
        }}
        onMore={(deviceId) => { void unified.loadMoreProjects(deviceId); }} disabled={Boolean(launchAttempt) || launcher.busy} /> : null}
      draft={drafts[newDraftKey] ?? ""} onDraftChange={(value) => { if (!launchRef.current) setDraftFor(newDraftKey, value); }}
      attachments={coldAttachments.items} attachmentNotice={coldAttachments.notice} canAttach={canLaunchTarget && !launchAttempt && !launcher.busy} sendingAttachments={false}
      isOnline={canLaunchTarget} sendReady={!invalidDefault && !switching && canLaunchTarget && !launcher.busy} isWorking={false} stopping={false}
      onAddFiles={(files) => { if (canLaunchTarget && !launchRef.current && !launcher.busy) coldAttachments.addFiles(files); }}
      onRemoveAttachment={(id) => { if (!launchRef.current && !launcher.busy) coldAttachments.remove(id); }} onRetryAttachment={() => {}}
      commandModels={launchCatalog.models} commandModelsStatus={launchCatalog.modelsStatus === "ready" ? "success" : launchCatalog.modelsStatus}
      commandModelsHasMore={launchCatalog.modelsHasMore} onMoreModels={launchCatalog.loadMoreModels} onRetryModels={launchCatalog.retryModels}
      commandCurrentModel={launchModel} commandCurrentModelFallback={invalidDefault?.modelId ?? (launchCatalog.launchStatus === "loading" || targetDevice?.loading ? t.commands.launchModelLoading : "—")}
      commandThinking={launchModel ? launchThinking : null} commandAvailableThinkingLevels={launchModel?.available_thinking_levels ?? null} commandPendingAction={null}
      commands={launchCatalog.commands} commandsStatus={launchCatalog.commandsStatus === "ready" ? "success" : launchCatalog.commandsStatus}
      commandsTruncated={launchCatalog.commandsTruncated} onCommandMenuOpen={launchCatalog.openCommands} onRetryCommands={launchCatalog.retryCommands}
      onStop={() => {}} onCompactSession={() => {}} onProvider={setPmPage} providerContext={providerContext} onSetModel={setLaunchModel} onSetThinking={setLaunchThinking} onCommandsOpen={launchCatalog.openModels}
      onSend={(command?: LocalCommand) => {
        if (invalidDefault || isSwitchPending() || !targetDevice || !canLaunchTarget || launcher.busy || launchRef.current) return false;
        const project = targetDevice.projects.find((entry) => entry.project_id === target?.projectId);
        const text = draftsRef.current[newDraftKey] ?? "";
        const reload = parseSessionReloadCommand(text);
        if (reload !== null) {
          operationNotifications.notify(reload === "usage" ? t.operationFeedback.reloadUsage : t.operationFeedback.reloadNeedsLive, { kind: "info" });
          return false;
        }
        if (parseSessionNameCommand(text) !== null) {
          operationNotifications.notify(t.chat.sessionNameNeedsLive, { kind: "info" });
          return false;
        }
        const files = coldAttachments.getFiles();
        if (!project || (!text.trim() && !files.length)) return false;
        const intent: ColdLaunch = { selection: start, key: id(), createdAt: Date.now(), projectId: project.project_id, projectName: project.name,
          localCommand: captureLocalCommand(text, command),
          worktree: worktreeChoice ? { id: worktreeChoice.tree.worktree_id, name: worktreeChoice.tree.name } : undefined,
          deviceName: displayDevice(targetDevice.device), configuration: { expectedModel: launchModel, overrides: launchOverrides },
          display: draftDisplay, thinking: launchThinking, phase: "launching" };
        startColdLaunch(targetDevice.device.deviceId, intent, { text, files,
          draftVersion: draftVersionsRef.current.get(newDraftKey) ?? 0, coldVersion: getColdAttachmentVersion() });
        return true;
      }} />}
  />;
  const composerLaunchModel = coldLaunch?.configuration.expectedModel ?? null;
  const modelFallback = displayEndpoint?.model ?? currentOwnedLaunch?.cold.configuration.expectedModel?.name ?? null;
  const modelBinding = sessionDeviceId && sessionEndpointId && sessionRuntimeInstanceId
    ? { deviceId: sessionDeviceId, endpointId: sessionEndpointId, runtimeInstanceId: sessionRuntimeInstanceId } : null;
  const resumePresentation = modelBinding && resumeModelTarget && runtimeModelKey(modelBinding) === runtimeModelKey(resumeModelTarget)
    && (!verifiedLiveSessionId || verifiedLiveSessionId === resumeModelTarget.sessionId) ? resumeModelTarget.presentation : undefined;
  const modelPresentation = !coldLaunch && modelBinding && !modelConfiguration.confirmed
    ? modelPresentations.get(runtimeModelKey(modelBinding)) ?? resumePresentation : undefined;
  const preview = onlineConfig?.preview;
  const mainContent = selectedHistory
    ? <TimelineWorkspace completionMarker={completionMarker} timelineKey={timelineKey} coldMessage={recoveryMessage} immediateWorking={!!waitForResume} initialBudget={initialBudget} cachedPreview={cachedPreview} retryHistory={managedHistory.retry} fileSourceCurrent={!!resourceClient} onWithdrawMessage={resumable ? requestWithdraw : undefined} withdrawDisabled={withdrawDisabled || resumingTarget} sourceKey={resourceKey ?? selectedHistory.id} entry={timelineEntry} onReadingChange={onToolReading} items={waitingItem || failures.length ? liveItems : awaitingHistoryHead ? [] : timelineItems} resolvePosition={resolvePosition} earlierAttempt={earlierAttempt} savedEvents={timelineHistory?.events ?? NO_EVENTS} related={timelineHistory?.related} hasEarlier={hasEarlier} loadingEarlier={loadingEarlier} loadEarlierFailed={loadEarlierFailed} onLoadEarlier={loadEarlierTimeline} loading={!!awaitingHistoryHead || timelineHistory?.status === "loading"} viewport={{ messageListRef, bottomSentinelRef, handleScroll, followingOutput, latestEntryVisible, showLatest }} {...displayProps} footer={recoveryComposer ?? undefined} />
    : (offlineKey && offlineRow) || exitedDisplay || detachedLive || liveReadOnly
      ? <TimelineWorkspace timeline={liveViewActive || preparingMessage || failures.length ? liveTimeline : <><WorktreeSourceLink /><div ref={attachStandaloneTimeline} className="pwa-chat-empty">{completionMarker ?? (managedHistory.loading ? t.workspace.historyLoading : offlineRow?.liveness === "device_offline" ? t.chat.offlineNoCache : t.chat.noCache)}</div></>} footer={<>
        <PwaMessageActions show={!!managedHistory.retry} showRetry={!!managedHistory.retry} showLatest={false} unreadOutput={0} onRetry={() => managedHistory.retry?.()} onLatest={showLatest} />
        {recoveryComposer ?? <ReadOnlyComposer notice={liveReadOnly ? controlNotice(titleRow) : t.chat.unavailable} {...displayProps} />}
      </>} />
      : coldLaunch || activeDevice && displayEndpoint
      ? <TimelineWorkspace timeline={liveTimeline} footer={<>
        {!coldLaunch ? <PwaMessageActions inlinePanelActive={(inlinePanel.scopeKey === draftKey && inlinePanel.active) || activeQueueScope === draftKey} show={recoveryFailed || latestEntryVisible} showRetry={recoveryFailed} showLatest={latestEntryVisible} unreadOutput={unreadOutput} onRetry={() => { void retryCatchup(); }} onLatest={showLatest} /> : null}
        {!coldLaunch && showMinimalSessionControls ? <MinimalSessionControls key={liveSourceKey} online currentModel={currentModel} modelPending={pendingAction?.action === "model_set" ? pendingAction.phase : null} modelFeedback={modelFeedback} pingState={pingState} onSetModel={(provider, modelId) => sendCommandAction({ action: "model_set", provider, modelId })} onPing={sendPing} /> : null}
        <MessageComposer key="session-composer" onInlinePanelActiveChange={onInlinePanelActiveChange} launchPending={Boolean(launchAttempt && (!coldLaunch || coldLaunch.phase === "launching"))} readOnly={Boolean(coldLaunch) && !importing} menuScopeKey={draftKey}
          queuedDrawer={!coldLaunch && toolDetailsSupported ? <QueuedMessagesPanel items={timelineItems} upload={queuedUpload} restores={queueRestoresFor(draftKey)}
            onRestore={restoreQueuedDraft} onDiscardRestore={discardQueuedDraft} onPrepareCancel={prepareQueueCancel} onCancelNotSent={forgetQueueCancel}
            onCommit={reportQueueCommit} onActiveChange={onQueuedDrawerActiveChange}
            isOnline={connection === "online" && !switching && sendReady && !reloadBlocksChat(pendingAction) && !withdrawInProgress}
            insertionGroupId={!configBusy && !stopRequest && !timelineItems.some(item => item.kind === "event" && item.event.kind === "run_end" && item.event.group_id === executionGroup) ? executionGroup : undefined} getInsertionGroupId={getQueueGroup}
            isWorking={piWorking} runtimeRef={timelineRuntimeRef} channelRef={channelRef} applyChange={applyTimelineChange} onError={notifyQueue} /> : null}
          attachments={coldLaunch || sending || preparingFiles ? [] : attachments.items} canAttach={canAttach} sendingAttachments={importing || localSending && !waitingConfig}
          attachmentNotice={coldLaunch ? null : attachments.notice} operationHint={coldLaunch || showReloadConnectionHint ? null : workspaceHint ?? operationNotice ?? composerRetryHint ?? composerRecoveryHint}
          connectionHint={coldLaunch ? null : composerConnectionHint} sendReady={!waitingConfig && !onlineConfig?.grouping && !onlineConfig?.unverified && !preparingMessage && !switching && !coldLaunch && sendReady && !withdrawInProgress} isOnline={!coldLaunch && connection === "online"} isWorking={!coldLaunch && piWorking}
          withdrawnSkill={withdrawnPrefix?.key === draftKey && draft.startsWith(withdrawnPrefix.prefix) ? withdrawnPrefix.skill : undefined}
          canStop={!preparingMessage && !coldLaunch && canStop} stopping={stopRequest?.unknown === false || withdrawInProgress} draft={coldLaunch && !importing ? "" : draft} onDraftChange={changeComposerDraft} onSend={sendMessage} onStop={stopCurrentTask}
          onAddFiles={addAttachmentFiles} onRemoveAttachment={removeAttachment} onRetryAttachment={retryAttachment} commandModels={models} commandModelsStatus={modelsStatus}
          configuration={onlineConfig} configurationHeld={!!waitingConfig}
          commandCurrentModel={coldLaunch ? composerLaunchModel : currentModel} commandCurrentModelFallback={coldLaunch ? null : modelFallback}
          commandThinking={coldLaunch ? coldLaunch.thinking : preview ? preview.thinking : activeThinking ?? currentOwnedLaunch?.cold.thinking ?? null}
          commandAvailableThinkingLevels={preview ? preview.levels : availableThinkingLevels}
          displayChannel={values.channel} commandButtonPresentation={preview ? { modelName: preview.model.name, thinking: preview.thinking } : buttonDisplay ?? (record.kind === 'loading' || !statusId ? modelPresentation : undefined)} commandsEnabled={!preparingMessage && !workspaceBusy} modelSettingsEnabled={!preparingMessage && !workspaceBusy}
          showSessionNameCommand={!coldLaunch && currentLiveSessionOnline && toolDetailsSupported}
          onReloadSession={!coldLaunch && currentLiveSessionOnline && selectedRow?.liveReady && toolDetailsSupported && sendReady ? reloadFromMenu : undefined}
          commandPendingAction={blockingSessionAction(pendingAction)} commands={composerCatalog?.commands} commandsTruncated={composerCatalog?.truncated} onCompactSession={compactCurrentSession} onProvider={setPmPage} providerContext={providerContext} onSetModel={setComposerModel} onSetThinking={setComposerThinking} onRetryModels={requestModels} onCommandsOpen={() => { if (modelsStatus === 'idle' || modelsStatus === 'error') requestModels(); }} /></>} />
      : devices.length > 0 && connectionIssue !== null && connectionStage !== null
        ? <ConnectionIssueWorkspace kind={connectionIssue} stage={connectionStage} busy={connectionHintView?.busy ?? false} onRetry={retryCurrentSession} retryDisabled={retryDisabled} />
        : skeletonVisible || mainLoading
        ? <WorkspaceSkeleton visible={skeletonVisible} />
        : devices.length === 0 ? <UnpairedWorkspace onPair={openPairing} /> : freshWorkspace;
  const managedDeviceId = worktreeDevice && deviceIds.includes(worktreeDevice) ? worktreeDevice
    : targets.find((entry) => entry.online)?.device.deviceId ?? devices[0]?.deviceId ?? "";
  const toolDetailsScope = identity && (selectedHistory ?? liveSession) ? { ownerId: toStoredKey(identity.publicKey), deviceId: (selectedHistory ?? liveSession)!.deviceId, endpointId: (selectedHistory ?? liveSession)!.endpointId, sessionId: (selectedHistory ?? liveSession)!.sessionId } : null;
  return <ToolDetailsProvider value={{ controller: toolDetailsController, scope: toolDetailsScope, sourceKey: resourceKey ?? undefined, online: !!toolConnection(), connection: toolConnection }}><PublishedFilesProvider value={fileView}><MediaContext.Provider value={{ access: mediaAccess, navigation: notificationEntry }}><PwaWorkspaceLayout notificationEntry={notificationEntry} sessionStatus={sessionStatus} unpaired={devices.length === 0} statusMotion={{ ref: statusRef, switching, generation: timelineEntryGeneration, offlineKey }} navigation={navigation} titleBar={titleBar} connectionState={displayConnection} toast={<PwaStatusError message={historyError ?? error ?? recoveryError} onDismiss={() => { if (historyError) setHistoryError(null); else if (error !== null) setError(null); else setRecoveryError(null); }} />} operationNotifications={standalone ? <PwaOperationNotifications controller={operationNotifications} /> : null} settingsRoute={settingsRoute} onOpenSettings={openSettings} onSettingsBack={closeSettings} renderSettings={({ backLabel, titleRef, onShowShortcuts }) => <>
    {settingsRoute.worktrees ? <WorktreeManagement devices={devices.map((device) => ({ id: device.deviceId, name: displayDevice(device) }))}
      client={getControlClient(managedDeviceId)} deviceId={managedDeviceId} onDeviceChange={setWorktreeDevice} onBack={closeSettings}
      onRemoved={() => {
        if (worktreeChoice?.deviceId === managedDeviceId) selectWorktree({ ...worktreeChoice, rejection: "stale" });
        void refreshSlots(managedDeviceId);
      }} /> : null}
    <SettingsPage onRefreshApp={() => refreshPwaApp({ guard: updateGuard })} pushNotifications={pushNotifications} issues={issues} hostBuild={activeDevice ? hostBuilds.get(activeDevice.deviceId) : undefined} worktreesOpen={settingsRoute.worktrees} onOpenWorktrees={() => { setWorktreeDevice(managedDeviceId); openWorktrees(); }} viewportDiagnostics viewportDiagnosticsOnline={sessionOnline && selectedHistory === null} onShowShortcuts={onShowShortcuts} relayUrl={relayUrl} defaultRelayUrl={defaultRelayUrl} relayVersion={relayVersion} relayStatus={relayStatus} extensionVersion={extensionVersion} extensionStatus={connection} extensionTarget={sessionOnline && activeDevice && activeEndpoint ? `${displayDevice(activeDevice)} · ${displayPi(activeEndpoint)}` : null} onSave={saveRelayUrl} onBack={closeSettings} backLabel={backLabel} titleRef={titleRef} onClearData={() => requestConfirmation({ kind: "clear-local-data" })} onResetSettings={(reset) => requestConfirmation({ kind: "reset-settings", reset: () => { reset(); operationNotifications.notify(getMessages().settings.restoredDefaults); } })} /></>} overlays={<>{pmPage && <ProviderManager key={pmScope} page={pmPage} close={() => setPmPage(undefined)}
      computer={liveTarget && activeDevice ? displayDevice(activeDevice) : targetDevice ? displayDevice(targetDevice.device) : pm.unavailable}
      binding={pm.binding} model={pmModel} busy={piWorking || configBusy} execute={pm.execute} select={pm.select}
      onChooseModel={() => { setPmPage(undefined); setPmModelRequest(value => value + 1); }} />}{renameDevice ? <RenamePairingDialog device={renameDevice} onSave={(nickname) => saveDeviceNickname(renameDevice, nickname)} onClose={() => setRenameDevice(null)} focusOrigin={renameFocusOrigin} focusFallbackSelectors={[".pwa-session-sheet .pwa-navigation-close", ".pwa-session-trigger"]} /> : null}
    {renameSession ? <RenameSessionDialog initialName={renameSession.initialName} focusOrigin={renameSession.origin}
      onSave={async name => {
        if ("scope" in renameSession) return renameSessionOnHost(renameSession.scope, name);
        const { row, client } = renameSession;
        const slot = sessions.find(item => item.key === row.key && item.canResume)?.slot;
        const relay = nameNetworkRef.current.relay;
        const authorized = () => getControlClient(row.deviceId) === client && nameNetworkRef.current.relay === relay;
        if (!slot || !relay || !authorized() || renameJobRef.current) throw new Error();
        const controller = new AbortController();
        const job = { controller, authorize: authorized };
        renameJobRef.current = job;
        try {
          const resumed = await launcher.resume(row.deviceId, slot);
          if (!authorized() || controller.signal.aborted || !resumed?.runtime_instance_id || resumed.session_id !== slot.session_id) throw new Error();
          const target = { deviceId: row.deviceId, endpointId: slot.slot_id, sessionId: slot.session_id, runtimeInstanceId: resumed.runtime_instance_id };
          const result = await requestSessionName({ relay, target, name, channelId: renameChannelId.current, nextId: id, authorize: authorized, signal: controller.signal });
          if (!authorized()) throw new Error();
          recordSessionName({ ...target, leafId: result.leafId }, result.name);
          void refreshSlots(row.deviceId);
        } finally { if (renameJobRef.current === job) renameJobRef.current = null; }
      }} onClose={() => setRenameSession(null)} /> : null}
    <PairingDialog opened={pairing.state !== "idle"} connecting={pairing.state === "pairing"} error={pairing.error} onSubmit={(code) => { void pairing.pairFromCode(code); }} onClearError={pairing.clearError} onClose={pairing.close} focusOrigin={pairingFocusOrigin} focusFallbackSelectors={[".pwa-session-trigger"]} />
    <ConfirmActionDialog action={confirmAction?.kind === "remove-pairing" ? { kind: "remove-pairing", label: confirmAction.label }
      : confirmAction?.kind === "withdraw-message" ? { kind: "withdraw-message", running: piWorking || canStop } : confirmAction}
      fetchingFiles={fileView.active && confirmAction?.kind !== "withdraw-message" && (confirmAction?.kind !== "remove-pairing" || activeDeviceId === confirmAction.device.id)}
      pending={confirmPending} error={confirmError} onConfirm={() => { if (confirmAction?.kind === "withdraw-message") confirmWithdraw(confirmAction); else void confirmRequestedAction(); }}
      onClose={() => { if (!confirmPendingRef.current) { setConfirmAction(null); setConfirmError(null); } }}
      onExitTransitionEnd={finishConfirmationTransition} /></>} closeBackgroundOverlay={closeBackgroundOverlay}>
      <SessionWorktreeContext current={coldLaunch ? null : titleRow} sessions={sessions.map(displaySessionRow)}
        items={selectedHistory ? timelineItems : liveItems} onSelect={selectRow}>
        {mainContent}
      </SessionWorktreeContext>
    </PwaWorkspaceLayout></MediaContext.Provider></PublishedFilesProvider></ToolDetailsProvider>;
}
