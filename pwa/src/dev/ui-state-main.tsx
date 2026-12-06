import { createRef, useMemo, useState } from "react";
import { NativeSelect } from "@mantine/core";
import { PwaInstallContext, type InstallOffer, type PwaInstallState } from "@/components/pwa/pwa-install";
import { ConnectionIssueWorkspace, TimelineWorkspace, UnpairedWorkspace } from "@/components/pwa/workspace-content";
import { NewSessionWorkspace, TargetSelectionTray, type NewSessionTarget } from "@/components/pwa/new-session-workspace";
import { describeStartupFailure, StartupErrorView, StartupLoading } from "@/components/pwa/pwa-startup";
import { PwaStatusError } from "@/components/pwa/pwa-app-actions";
import { ServiceWorkerNotice } from "@/components/pwa/service-worker-register";
import { MessageList } from "@/components/pwa/message-list";
import { MessageComposer, ReadOnlyComposer } from "@/components/pwa/message-composer";
import { useColdAttachmentDraft } from "@/lib/pwa/use-cold-attachment-draft";
import { useI18n } from "@/lib/i18n";
import { galleryItems } from "./ui-state-fixtures";
import { GALLERY_DEVICES, GALLERY_PROJECTS, gallerySessionTargets } from "./ui-state-shell-fixtures";

const noop = () => {};

export function GalleryNewSession({ onResult }: { onResult: (message: string) => void }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState("");
  const [target, setTarget] = useState<NewSessionTarget>({ deviceId: GALLERY_DEVICES[0].deviceId, projectId: GALLERY_PROJECTS[0].project_id });
  const attachments = useColdAttachmentDraft(t.attachments);
  const targets = useMemo(() => gallerySessionTargets(GALLERY_DEVICES), []);
  return <TimelineWorkspace
    timeline={<NewSessionWorkspace target={target} devices={targets} onSelect={setTarget} onMore={noop} />}
    footer={<MessageComposer newSession enterSends topTray={<TargetSelectionTray target={target} devices={targets} onSelect={setTarget} onMore={noop} />}
      menuScopeKey={JSON.stringify(target)} draft={draft} onDraftChange={setDraft} isOnline sendReady isWorking={false} stopping={false}
      attachments={attachments.items} attachmentNotice={attachments.notice} canAttach sendingAttachments={false}
      onAddFiles={attachments.addFiles} onRemoveAttachment={attachments.remove} onRetryAttachment={noop}
      onSend={() => onResult("已演示首条消息；未启动 Worker 或发送消息。")} onStop={noop}
      commandsEnabled={false} modelSettingsEnabled={false} hideBuiltins commandModels={[]} commandCurrentModel={null}
      commandCurrentModelFallback="—" commandThinking="off" commandAvailableThinkingLevels={null} commandPendingAction={null}
      onNewSession={noop} onCompactSession={noop} onSetModel={noop} onSetThinking={noop} onCommandsOpen={noop} />}
  />;
}

type MainScene = "first-run-prompt" | "first-run-ios" | "first-run-mac" | "new-session" | "relay-reconnecting" | "relay-retry" | "network"
  | "startup-loading" | "startup-error" | "status-error" | "exited" | "browser-notice";

const SCENES: { value: MainScene; label: string }[] = [
  { value: "first-run-prompt", label: "首次使用 · 可直接安装" },
  { value: "first-run-ios", label: "首次使用 · 添加到主屏幕" },
  { value: "first-run-mac", label: "首次使用 · 添加到程序坞" },
  { value: "new-session", label: "新会话 · 选择电脑与项目" },
  { value: "relay-reconnecting", label: "无法连接 Relay · 重连中" },
  { value: "relay-retry", label: "无法连接 Relay · 可立即重试" },
  { value: "network", label: "网络不可用" },
  { value: "startup-loading", label: "启动加载" },
  { value: "startup-error", label: "启动失败" },
  { value: "status-error", label: "会话内局部错误" },
  { value: "exited", label: "Pi 已退出 · 只读" },
  { value: "browser-notice", label: "浏览器能力提示" },
];
const FIRST_RUN_OFFERS: Partial<Record<MainScene, InstallOffer>> = { "first-run-prompt": "prompt", "first-run-ios": "ios", "first-run-mac": "mac-safari" };

/** 首次使用的安装引导：受控安装状态，不调起系统安装、不写偏好。 */
function FirstRun({ offer, onResult }: { offer: InstallOffer; onResult: (message: string) => void }) {
  const [deferred, setDeferred] = useState(false);
  const install: PwaInstallState = useMemo(() => ({ offer, deferred, setDeferred, install: async () => onResult("已演示安装；未调起系统安装。") }), [offer, deferred, onResult]);
  return <PwaInstallContext.Provider value={install}><UnpairedWorkspace onPair={() => onResult("已演示开始配对；未打开配对弹窗。")} /></PwaInstallContext.Provider>;
}

/** 主区空态、启动页与局部提示：直接复用正式组件，只由本页内存状态驱动。 */
export function UiStateMain() {
  const { t } = useI18n();
  const [scene, setScene] = useState<MainScene>("first-run-prompt");
  const [result, setResult] = useState("");
  const [errorDismissed, setErrorDismissed] = useState(false);
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  const exitedItems = useMemo(() => galleryItems("offline", false), []);
  const offer = FIRST_RUN_OFFERS[scene];
  const changeScene = (next: MainScene) => { setScene(next); setResult(""); setErrorDismissed(false); setNoticeDismissed(false); };
  const content = offer ? <FirstRun key={scene} offer={offer} onResult={setResult} />
    : scene === "new-session" ? <GalleryNewSession onResult={setResult} />
      : scene === "relay-reconnecting" ? <ConnectionIssueWorkspace kind="relay" stage="reconnecting" busy onRetry={() => {}} retryDisabled />
        : scene === "relay-retry" ? <ConnectionIssueWorkspace kind="relay" stage="retry" busy={false} onRetry={() => setResult("已演示立即重试；不连接远程服务。")} retryDisabled={false} />
          : scene === "network" ? <ConnectionIssueWorkspace kind="network" stage="reconnecting" busy onRetry={() => {}} retryDisabled />
            : scene === "startup-loading" ? <StartupLoading />
              : scene === "startup-error" ? <StartupErrorView error={describeStartupFailure(new Error("startup_timeout"))} onRetry={() => setResult("已演示重新载入；页面保持原样。")} />
                : scene === "browser-notice" ? noticeDismissed ? null : <ServiceWorkerNotice onDismiss={() => setNoticeDismissed(true)} />
                  : <TimelineWorkspace
                    timeline={<MessageList items={exitedItems} hasEarlier={false} isLive={false} listRef={createRef()} bottomSentinelRef={createRef()} onScroll={() => {}} />}
                    footer={scene === "exited" ? <ReadOnlyComposer notice={t.workspace.exitedNote} modelName="model-standard" thinking="medium" /> : null} />;
  return <>
    <div className="pwa-ui-states-actions">
      <NativeSelect label="主区状态" value={scene} onChange={event => changeScene(event.currentTarget.value as MainScene)} data={SCENES} />
      {result ? <span role="status">{result}</span> : null}
    </div>
    {scene === "status-error" ? <div className="pwa-main-notices"><PwaStatusError message={errorDismissed ? null : "Could not update the conversation. Reconnect and try again."} onDismiss={() => setErrorDismissed(true)} /></div> : null}
    {content}
  </>;
}
