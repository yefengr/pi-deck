import { ActionIcon, Button, Menu, Textarea, UnstyledButton } from "@mantine/core";
import { ArrowUp, Check, ChevronDown, Computer, LoaderCircle } from "lucide-react";
import { useRef, type KeyboardEvent, type ReactNode } from "react";
import type { ProjectSummary } from "@pi-deck/protocol/control";
import { BrandMark } from "@/components/pwa/brand-mark";
import { usePwaMenuTransition } from "@/components/pwa/use-pwa-motion";
import { useI18n } from "@/lib/i18n";
import type { PwaDeviceRecord } from "@/lib/pwa/db";
import { hasKeyboardOverlay, ignoreShortcutEvent, isPrimaryModifier, useEnterSends } from "@/lib/pwa/keyboard-shortcuts";
import { useFloatingSafeMiddlewares } from "@/lib/ui/safe-area";
import { DESKTOP_LAYOUT_QUERY } from "@/lib/ui/viewport-queries";
import { displayDevice } from "./workspace-device-control";
import "./chat-workspace.css";

export type NewSessionTarget = { deviceId: string; projectId: string };

export type NewSessionDevice = {
  device: PwaDeviceRecord;
  online: boolean;
  projects: readonly ProjectSummary[];
  loading: boolean;
  error?: string;
  more: boolean;
};

type NewSessionWorkspaceProps = {
  target: NewSessionTarget | null;
  devices: readonly NewSessionDevice[];
  onSelect: (target: NewSessionTarget) => void;
  onMore: (deviceId: string) => void;
  onManage?: () => void;
};

function ProjectTargetMenu({ target, devices, onSelect, onMore }: Omit<NewSessionWorkspaceProps, "onManage">) {
  const { t } = useI18n();
  const floatingMiddlewares = useFloatingSafeMiddlewares();
  const transitionProps = usePwaMenuTransition();
  const selected = devices.find(({ device }) => device.deviceId === target?.deviceId);
  const project = selected?.projects.find(({ project_id }) => project_id === target?.projectId);
  const label = selected && project ? `${displayDevice(selected.device)} · ${project.name}` : t.chat.chooseTarget;

  return <Menu position="bottom" middlewares={{ ...floatingMiddlewares, size: {
    padding: floatingMiddlewares.shift.padding,
    apply: ({ availableHeight, elements }) => elements.floating.style.setProperty("--pwa-chat-project-available-height", `${Math.max(0, availableHeight)}px`),
  } }} preventPositionChangeWhenVisible={false} withinPortal portalProps={{ target: ".pwa-root" }} zIndex="var(--pwa-z-device-panel)" transitionProps={transitionProps} returnFocus>
    <Menu.Target>
      <UnstyledButton type="button" className="pwa-chat-target" title={label} data-testid="chat-target">
        <Computer size={16} aria-hidden="true" /><span>{label}</span><ChevronDown className="pwa-chat-target-arrow" size={16} aria-hidden="true" />
      </UnstyledButton>
    </Menu.Target>
    <Menu.Dropdown className="pwa-peer-menu-panel pwa-menu-motion pwa-chat-target-panel" data-mantine-stop-propagation="true" onKeyDown={(event) => {
      if (event.key === "Escape") event.stopPropagation();
    }}>
      {devices.map(({ device, online, projects, loading, error, more }) => {
        const name = displayDevice(device);
        return <div key={device.deviceId} className="pwa-chat-projects" role="group" aria-label={name}>
          <Menu.Label className="pwa-chat-project-group"><Computer size={16} aria-hidden="true" /><span>{name}</span>{!online ? <span>{t.devices.status.offline}</span> : null}</Menu.Label>
          {projects.map((entry) => {
            const current = device.deviceId === target?.deviceId && entry.project_id === target.projectId;
            return <Menu.Item key={entry.project_id} data-testid="chat-project" aria-label={`${name} · ${entry.name}`} disabled={!online || Boolean(error)} rightSection={current ? <Check className="pwa-chat-project-check" size={16} aria-hidden="true" /> : undefined} onClick={() => onSelect({ deviceId: device.deviceId, projectId: entry.project_id })}>{entry.name}</Menu.Item>;
          })}
          {online && loading ? <Menu.Label role="status">{t.chat.projectsLoading}</Menu.Label> : null}
          {online && error ? <Menu.Label role="status">{error}</Menu.Label> : null}
          {online && !loading && !error && !more && projects.length === 0 ? <Menu.Label>{t.chat.noProjects}</Menu.Label> : null}
          {online && more ? <Menu.Item data-testid="chat-more-projects" closeMenuOnClick={false} disabled={loading} onClick={() => onMore(device.deviceId)}>{t.chat.moreProjects}</Menu.Item> : null}
        </div>;
      })}
    </Menu.Dropdown>
  </Menu>;
}

export function NewSessionWorkspace({ target, devices, onSelect, onMore, onManage }: NewSessionWorkspaceProps) {
  const { t } = useI18n();
  const online = devices.filter((entry) => entry.online);
  const hasProjects = online.some((entry) => entry.projects.length > 0);
  const loading = online.some((entry) => entry.loading);
  const error = online.find((entry) => entry.error)?.error;
  return <div className="pwa-chat-new-workspace">
    <div className="pwa-chat-new-content">
      <BrandMark size={36} className="pwa-brand-mark pwa-chat-new-mark" />
      <h1>{online.length ? t.chat.startNew : t.chat.noOnlineComputers}</h1>
      {online.length ? <>
        <ProjectTargetMenu target={target} devices={devices} onSelect={onSelect} onMore={onMore} />
        {!hasProjects ? <p role="status">{loading ? t.chat.projectsLoading : error ?? t.chat.noProjects}</p> : null}
      </> : <>
        <p>{t.chat.noOnlineNote}</p>
        {onManage ? <Button variant="default" type="button" onClick={onManage}>{t.chat.manageComputers}</Button> : null}
      </>}
    </div>
  </div>;
}

type LaunchComposerProps = {
  draft: string;
  onDraftChange: (draft: string) => void;
  onSend: () => void;
  disabled: boolean;
  busy: boolean;
  notice?: ReactNode;
  onResume?: () => void;
  newSession?: boolean;
};

export function LaunchComposer({ draft, onDraftChange, onSend, disabled, busy, notice, onResume, newSession = false }: LaunchComposerProps) {
  const { t } = useI18n();
  const [enterSends] = useEnterSends();
  const composing = useRef(false);
  const canSend = !disabled && !busy && draft.trim().length > 0;
  const placeholder = newSession ? t.chat.firstMessage : disabled ? t.composer.readOnlyPlaceholder : t.composer.placeholder;
  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const nativeEvent = event.nativeEvent;
    if (event.key !== "Enter" || !window.matchMedia(DESKTOP_LAYOUT_QUERY).matches || !canSend || composing.current
      || event.shiftKey || event.altKey || ignoreShortcutEvent(nativeEvent) || hasKeyboardOverlay()) return;
    if (event.metaKey || event.ctrlKey ? !isPrimaryModifier(nativeEvent) : !enterSends) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  };
  return <form className="pwa-composer pwa-chat-launch-composer" aria-busy={busy || undefined} onSubmit={(event) => {
    event.preventDefault();
    if (canSend && !composing.current) onSend();
  }}>
    <div className="pwa-composer-card">
      {notice || onResume || busy ? <div className="pwa-chat-launch-notice">
        {busy ? <LoaderCircle size={16} className="pwa-spin" aria-hidden="true" /> : null}
        <span role="status">{notice ?? (onResume ? t.chat.resumeNotice : null)}</span>
        {onResume ? <Button className="pwa-chat-resume" data-testid="chat-resume" variant="transparent" type="button" onClick={onResume} disabled={disabled || busy}>{t.chat.resume}</Button> : null}
      </div> : null}
      <div className="pwa-chat-launch-main">
        <Textarea data-testid="chat-first-input" className="pwa-textarea" classNames={{ root: "pwa-composer-textarea", input: "pwa-composer-input" }} value={draft} placeholder={placeholder} aria-label={placeholder} readOnly={disabled || busy} onChange={(event) => onDraftChange(event.currentTarget.value)} onKeyDown={handleKeyDown} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} autosize minRows={1} maxRows={6} />
        <ActionIcon className="pwa-composer-send" data-testid="chat-first-send" variant="filled" type="submit" disabled={!canSend} aria-label={t.composer.send} title={t.composer.send}><ArrowUp size={20} /></ActionIcon>
      </div>
    </div>
  </form>;
}
