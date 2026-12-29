import { Button, Menu, UnstyledButton } from "@mantine/core";
import { Check, ChevronDown, Computer, Folder, MonitorOff } from "lucide-react";
import type { KeyboardEvent, Ref } from "react";
import type { ProjectSummary, WorktreeSummary } from "@pi-air/protocol/control";
import type { ControlClient } from "@/lib/control/control-client";
import { WorktreePicker } from "./worktree-picker";
import { BrandMark } from "@/components/pwa/brand-mark";
import { useComposerOverlay } from "@/components/pwa/composer-overlay";
import { usePwaMenuTransition } from "@/components/pwa/use-pwa-motion";
import { useI18n } from "@/lib/i18n";
import type { PwaDeviceRecord } from "@/lib/pwa/db";
import { useFloatingSafeMiddlewares } from "@/lib/ui/safe-area";
import { displayDevice } from "./workspace-device-control";
import "./chat-workspace.css";

export type NewSessionTarget = { deviceId: string; projectId: string | null };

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
  contentRef?: Ref<HTMLDivElement>;
};

export function resolveNewSessionTarget(preference: NewSessionTarget | null, devices: readonly NewSessionDevice[]): NewSessionTarget | null {
  const online = devices.filter((entry) => entry.online);
  const selected = preference
    ? devices.find(({ device }) => device.deviceId === preference.deviceId)
    : online.find((entry) => entry.projects.length > 0) ?? online[0];
  if (!selected) return null;
  const project = selected.projects.find((entry) => entry.project_id === preference?.projectId) ?? selected.projects[0];
  return { deviceId: selected.device.deviceId, projectId: project?.project_id ?? null };
}

type TargetSelectionTrayProps = Omit<NewSessionWorkspaceProps, "onManage" | "contentRef"> & {
  disabled?: boolean;
  client?: ControlClient | null;
  worktree?: WorktreeSummary;
  onWorktreeChange?: (next: WorktreeSummary | undefined) => void;
};

export function TargetSelectionTray({ target, devices, onSelect, onMore, disabled = false, client, worktree, onWorktreeChange }: TargetSelectionTrayProps) {
  const { t } = useI18n();
  const { opened, providerId, setOpened, closeIfCurrent } = useComposerOverlay();
  const floatingMiddlewares = useFloatingSafeMiddlewares();
  const transitionProps = usePwaMenuTransition();
  const selected = devices.find(({ device }) => device.deviceId === target?.deviceId);
  const project = selected?.projects.find(({ project_id }) => project_id === target?.projectId);
  const computerLabel = selected ? displayDevice(selected.device) : t.chat.chooseComputer;
  const projectLabel = project?.name ?? (selected?.loading ? t.chat.projectsLoading : selected?.error ? t.chat.projectsError : selected ? t.chat.noProjects : t.chat.chooseProject);
  const menuProps = {
    position: "top-start" as const,
    middlewares: { ...floatingMiddlewares, flip: false, size: {
      padding: floatingMiddlewares.shift.padding,
      apply: ({ availableHeight, elements }: { availableHeight: number; elements: { floating: HTMLElement } }) => elements.floating.style.setProperty("--pwa-chat-target-available-height", `${Math.max(0, availableHeight)}px`),
    } },
    withinPortal: true,
    floatingStrategy: "fixed" as const,
    portalProps: { target: ".pwa-root" },
    transitionProps,
    returnFocus: true,
  };
  const close = (kind: "computer" | "project", next: boolean) => {
    if (next) setOpened(kind);
    else closeIfCurrent(kind);
  };
  const stopEscape = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") event.stopPropagation();
  };
  return <div className="pwa-composer-grow pwa-chat-target-tray-slot"><div className="pwa-chat-target-tray">
    <div className="pwa-chat-target-triggers">
      <Menu {...menuProps} zIndex="var(--pwa-z-device-panel)" opened={opened === "computer"} onChange={(next) => close("computer", next)}>
        <Menu.Target>
          <UnstyledButton type="button" className="pwa-chat-target-trigger pwa-chat-target-computer" title={computerLabel} data-composer-overlay-trigger={providerId} data-testid="chat-target-computer" disabled={disabled}>
            <Computer size={16} aria-hidden="true" /><span>{computerLabel}</span><ChevronDown className="pwa-chat-target-chevron" size={16} aria-hidden="true" />
          </UnstyledButton>
        </Menu.Target>
        <Menu.Dropdown inert={opened !== "computer"} aria-hidden={opened !== "computer"} data-composer-overlay-scope={providerId} className="pwa-peer-menu-panel pwa-menu-motion pwa-chat-target-menu pwa-chat-target-panel" data-mantine-stop-propagation="true" onKeyDown={stopEscape}>
          {devices.map(({ device, online, projects }) => <Menu.Item key={device.deviceId} data-testid="chat-computer" disabled={!online} aria-label={displayDevice(device)} rightSection={!online ? <span>{t.devices.status.offline}</span> : device.deviceId === target?.deviceId ? <Check className="pwa-chat-target-check" size={16} aria-hidden="true" /> : undefined} onClick={() => onSelect({ deviceId: device.deviceId, projectId: projects[0]?.project_id ?? null })}>{displayDevice(device)}</Menu.Item>)}
        </Menu.Dropdown>
      </Menu>
      <Menu {...menuProps} zIndex="var(--pwa-z-device-panel)" opened={opened === "project"} onChange={(next) => close("project", next)}>
        <Menu.Target>
          <UnstyledButton type="button" className="pwa-chat-target-trigger pwa-chat-target-project" title={projectLabel} data-composer-overlay-trigger={providerId} data-testid="chat-target-project" disabled={disabled || !selected}>
            <Folder size={16} aria-hidden="true" /><span>{projectLabel}</span><ChevronDown className="pwa-chat-target-chevron" size={16} aria-hidden="true" />
          </UnstyledButton>
        </Menu.Target>
        <Menu.Dropdown inert={opened !== "project"} aria-hidden={opened !== "project"} data-composer-overlay-scope={providerId} className="pwa-peer-menu-panel pwa-menu-motion pwa-chat-target-menu pwa-chat-target-panel" data-mantine-stop-propagation="true" onKeyDown={stopEscape}>
          {selected?.projects.map((entry) => <Menu.Item key={entry.project_id} data-testid="chat-project" disabled={!selected.online || Boolean(selected.error)} rightSection={entry.project_id === target?.projectId ? <Check className="pwa-chat-target-check" size={16} aria-hidden="true" /> : undefined} onClick={() => onSelect({ deviceId: selected.device.deviceId, projectId: entry.project_id })}>{entry.name}</Menu.Item>)}
          {selected?.loading ? <Menu.Label role="status">{t.chat.projectsLoading}</Menu.Label> : null}
          {selected?.error ? <Menu.Label role="status">{t.chat.projectsError}</Menu.Label> : null}
          {selected && !selected.loading && !selected.error && !selected.more && selected.projects.length === 0 ? <Menu.Label>{t.chat.noProjects}</Menu.Label> : null}
          {selected?.more ? <Menu.Item data-testid="chat-more-projects" closeMenuOnClick={false} disabled={selected.loading || !selected.online} onClick={() => onMore(selected.device.deviceId)}>{t.chat.moreProjects}</Menu.Item> : null}
        </Menu.Dropdown>
      </Menu>
      {onWorktreeChange ? <WorktreePicker client={client ?? null} projectId={project?.project_id ?? ""} value={worktree}
        onChange={onWorktreeChange} disabled={disabled} /> : null}
    </div>
  </div></div>;
}

export function SessionEmptyContent({ offline = false, onManage }: { offline?: boolean; onManage?: () => void }) {
  const { t } = useI18n();
  return <div className="pwa-chat-new-content" data-offline={offline || undefined}>
    {offline ? <>
      <MonitorOff size={36} aria-hidden="true" />
      <h1>{t.chat.noOnlineComputers}</h1>
      <p>{t.chat.noOnlineNote}</p>
      {onManage ? <Button variant="default" type="button" onClick={onManage}>{t.chat.manageComputers}</Button> : null}
    </> : <>
      <BrandMark size={72} className="pwa-chat-new-mark" />
      <h1 className="pwa-sr-only">{t.chat.startNew}</h1>
    </>}
  </div>;
}

export function NewSessionWorkspace({ devices, onManage, contentRef }: NewSessionWorkspaceProps) {
  return <div ref={contentRef} className="pwa-chat-new-workspace"><SessionEmptyContent offline={!devices.some((entry) => entry.online)} onManage={onManage} /></div>;
}
