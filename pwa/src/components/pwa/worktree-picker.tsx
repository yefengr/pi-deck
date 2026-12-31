import { Menu, UnstyledButton } from "@mantine/core";
import { Check, ChevronDown, FolderGit2, Plus } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { WorktreePage, WorktreeSummary } from "@pi-air/protocol/control";
import type { ControlClient } from "@/lib/control/control-client";
import { useI18n } from "@/lib/i18n";
import { isWorktreeUnavailable, readWorktrees, useWorktreeScope } from "@/lib/pwa/worktree-catalog";
import { useFloatingSafeMiddlewares } from "@/lib/ui/safe-area";
import { useComposerActionGuard, useComposerOverlay } from "./composer-overlay";
import { useMenuExitAction, usePwaMenuTransition } from "./use-pwa-motion";
import { WorktreeCreateDialog } from "./worktree-create";
import { refLabel, statusLabel } from "./worktree-labels";
import "./worktree-ui.css";

type PickerProps = {
  client: ControlClient | null;
  projectId: string;
  value?: WorktreeSummary;
  onChange: (next: WorktreeSummary | undefined) => void;
  disabled?: boolean;
};

export function WorktreePicker(props: PickerProps) {
  // 绑定控制代次和授权项目；即使 A → B → A，也不复用旧弹窗中对脚本的批准。
  const scope = useWorktreeScope(props.client);
  return <ScopedPicker key={`${scope}:${props.projectId}:${!!props.disabled}`} {...props} />;
}

function ScopedPicker({ client, projectId, value, onChange, disabled }: PickerProps) {
  const { t, locale } = useI18n();
  const en = locale === "en";
  const { providerId, opened: other, setOpened, commitPending } = useComposerOverlay();
  const guard = useComposerActionGuard();
  const exit = useMenuExitAction();
  const middlewares = useFloatingSafeMiddlewares();
  const transition = usePwaMenuTransition();
  const trigger = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);
  const needsRefresh = useRef(false);
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<WorktreePage | null>(null);
  const [failure, setFailure] = useState<"unavailable" | "other" | null>(null);
  const [creating, setCreating] = useState(false);
  const main = en ? "Main workspace" : "主工作区";
  const label = value?.name ?? main;
  if (other && open) setOpen(false);
  useLayoutEffect(() => () => request.current?.abort(), []);
  const load = () => {
    if (!client || !projectId || disabled) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setFailure(null);
    setPage(null);
    void readWorktrees(client, projectId, controller.signal).then(
      (result) => { if (!controller.signal.aborted) setPage(result); },
      (error) => { if (!controller.signal.aborted) setFailure(isWorktreeUnavailable(error) ? "unavailable" : "other"); },
    );
  };
  const change = (next: boolean) => {
    if (next) {
      if (commitPending.current || exit.hasPending() || creating) return;
      setOpened(null);
      load();
    }
    setOpen(next);
  };
  const readStatus = failure
    ? `${en ? "Couldn’t load worktrees. Reopen to refresh." : "工作树读取失败，请重新打开以刷新。"}${failure === "unavailable" ? `${en ? " " : ""}${t.workspace.worktreeGitHelp}` : ""}`
    : en ? "Loading worktrees…" : "正在读取工作树…";
  const check = <Check className="pwa-chat-target-check" size={16} aria-hidden="true" />;
  return <>
    <Menu opened={open} onChange={change} onExitTransitionEnd={exit.finish} position="top-end" withinPortal
      floatingStrategy="fixed" portalProps={{ target: ".pwa-root" }} zIndex="var(--pwa-z-device-panel)" transitionProps={transition} returnFocus
      middlewares={{ ...middlewares, flip: false, size: {
        padding: middlewares.shift.padding,
        apply: ({ availableHeight, availableWidth, elements }) => {
          elements.floating.style.setProperty("--pwa-chat-target-available-height", `${Math.max(0, availableHeight)}px`);
          elements.floating.style.setProperty("--pwa-chat-target-available-width", `${Math.max(0, availableWidth)}px`);
        },
      } }}>
      <Menu.Target>
        <UnstyledButton ref={trigger} type="button" className="pwa-chat-target-trigger pwa-chat-target-worktree" title={label}
          data-composer-overlay-trigger={providerId} data-testid="chat-target-worktree" disabled={disabled || !client || !projectId}>
          {value ? <FolderGit2 size={16} aria-hidden="true" /> : null}<span>{label}</span><ChevronDown className="pwa-chat-target-chevron" size={16} aria-hidden="true" />
        </UnstyledButton>
      </Menu.Target>
      <Menu.Dropdown inert={!open} aria-hidden={!open} data-composer-overlay-scope={providerId}
        className="pwa-peer-menu-panel pwa-menu-motion pwa-chat-target-menu pwa-chat-target-panel" data-mantine-stop-propagation="true"
        style={failure === "unavailable" ? { maxWidth: "var(--pwa-chat-target-available-width)" } : undefined}
        onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}>
        <Menu.Item rightSection={!value ? check : undefined} onClick={() => onChange(undefined)}>{main}</Menu.Item>
        {page?.items.map((tree) => <Menu.Item key={tree.worktree_id} disabled={tree.status === "unavailable"}
          onClick={() => onChange(tree)} rightSection={tree.worktree_id === value?.worktree_id ? check : undefined}>
          <span className="pwa-settings-choice-text"><strong>{tree.name}</strong><small>{tree.status !== "idle" ? `${statusLabel(tree, en)} · ` : ""}{refLabel(tree, en)}</small></span>
        </Menu.Item>)}
        {!page ? <Menu.Label role="status" style={failure === "unavailable" ? { whiteSpace: "normal", overflowWrap: "anywhere" } : undefined}>{readStatus}</Menu.Label> : null}
        <Menu.Divider />
        <Menu.Item leftSection={<Plus size={16} aria-hidden="true" />} disabled={!page} onClick={() => {
          exit.queue(guard(() => { trigger.current?.focus({ preventScroll: true }); setCreating(true); }));
          setOpen(false);
        }}>{en ? "New worktree" : "新建工作树"}</Menu.Item>
      </Menu.Dropdown>
    </Menu>
    {client && page ? <WorktreeCreateDialog client={client} page={page} projectId={projectId} opened={creating}
      onClose={() => setCreating(false)} onExited={() => {
        setPage(null);
        if (needsRefresh.current) load();
        needsRefresh.current = false;
        trigger.current?.focus({ preventScroll: true });
      }}
      onComplete={(tree) => {
        needsRefresh.current = true;
        if (!tree) return;
        setCreating(false);
        onChange(tree);
      }} /> : null}
  </>;
}
