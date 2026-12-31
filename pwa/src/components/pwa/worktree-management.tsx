import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ActionIcon, Button, Checkbox, NativeSelect, UnstyledButton } from "@mantine/core";
import { ChevronDown, ChevronLeft, Computer, GitBranch, MessagesSquare, RefreshCw, Trash2 } from "lucide-react";
import type { ProjectSummary, SlotSummary, WorktreeRemoval, WorktreeSummary } from "@pi-air/protocol/control";
import type { ControlClient } from "@/lib/control/control-client";
import { useI18n } from "@/lib/i18n";
import { readWorktreeCatalog, useWorktreeScope, type WorktreeCatalog } from "@/lib/pwa/worktree-catalog";
import { WorktreeDialog } from "./worktree-dialog";
import { refLabel, removalBlock, statusLabel, worktreeError } from "./worktree-labels";
import "./worktree-ui.css";

type ManagementProps = {
  devices: readonly { id: string; name: string }[];
  deviceId: string;
  onDeviceChange: (id: string) => void;
  client: ControlClient | null;
  onBack: () => void;
  onRemoved: () => void;
};

type Target = { project: ProjectSummary; tree: WorktreeSummary };
type Notice = { text: string; error: boolean };

export function WorktreeManagement(props: ManagementProps) {
  const { t, locale } = useI18n();
  const en = locale === "en";
  const { deviceId, devices, client, onBack } = props;
  const active = devices.find((device) => device.id === deviceId);
  const scope = useWorktreeScope(active ? client : null);
  const back = en ? "Back to settings" : "返回设置";
  return <div className="pwa-settings-page">
    <div className="pwa-status-bar-shield" aria-hidden="true" />
    <div className="pwa-settings-inner pwa-worktree-settings">
      <header className="pwa-settings-header">
        <Button className="pwa-settings-back" variant="transparent" type="button" onClick={onBack} aria-label={back} title={back} leftSection={<ChevronLeft size={16} aria-hidden="true" />}>
          <span className="pwa-settings-back-label">{back}</span>
        </Button>
        <h1 id="pwa-settings-title" className="pwa-settings-title" tabIndex={-1}>{en ? "Worktree management" : "工作树管理"}</h1>
      </header>
      {devices.length ? <DeviceCatalog key={`${deviceId}:${scope}`} {...props} client={active ? client : null} />
        : <p className="pwa-settings-section-description" role="status">{t.chat.noOnlineComputers}</p>}
    </div>
  </div>;
}

function DeviceCatalog({ devices, deviceId, onDeviceChange, client, onRemoved }: ManagementProps) {
  const { t, locale } = useI18n();
  const en = locale === "en";
  const device = devices.find((item) => item.id === deviceId);
  const [revision, refresh] = useState(0);
  const [snapshot, setSnapshot] = useState<{ revision: number; catalog: WorktreeCatalog | null }>();
  const [expanded, setExpanded] = useState<string>();
  const [notice, setNotice] = useState<Notice>();
  const [target, setTarget] = useState<Target>();
  const [opened, setOpened] = useState(false);
  const [pending, setPending] = useState(false);
  const [drop, setDrop] = useState(false);
  const writing = useRef(false);
  const active = useRef(true);
  const toolbar = useRef<HTMLButtonElement>(null);
  const loading = !!client && snapshot?.revision !== revision;
  const catalog = snapshot?.catalog;
  const current = catalog?.groups.find(({ project }) => project.project_id === target?.project.project_id)?.trees?.find((tree) => tree.worktree_id === target?.tree.worktree_id);
  const verified = !!current && current.head === target?.tree.head && current.branch === target.tree.branch
    && current.session_count === target.tree.session_count && !removalBlock(current, en);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  useEffect(() => {
    if (!client) return;
    const request = new AbortController();
    const finish = (catalog: WorktreeCatalog | null) => {
      if (!request.signal.aborted) setSnapshot({ revision, catalog });
    };
    void readWorktreeCatalog(client, request.signal).then(finish, () => finish(null));
    return () => request.abort();
  }, [client, revision]);
  useEffect(() => {
    const foreground = () => {
      if (!document.hidden && !writing.current) refresh((n) => n + 1);
    };
    document.addEventListener("visibilitychange", foreground);
    return () => document.removeEventListener("visibilitychange", foreground);
  }, []);
  const remove = async () => {
    if (!opened || !client || !target || !verified || loading || writing.current) return;
    writing.current = true;
    setPending(true);
    let result: WorktreeRemoval | undefined;
    try {
      result = await client.removeWorktree(target.project.project_id, target.tree, !!target.tree.branch && drop);
    } catch (error) {
      if (active.current) setNotice({ text: worktreeError(error, locale), error: true });
    }
    if (!active.current) return;
    writing.current = false;
    setPending(false);
    setOpened(false);
    refresh((n) => n + 1);
    if (!result) return;
    if (result.worktree_id !== target.tree.worktree_id) {
      setNotice({ text: worktreeError(null, locale), error: true });
      return;
    }
    setSnapshot(undefined);
    setExpanded(undefined);
    setNotice(removalResult(result, en));
    onRemoved();
  };
  const refreshLabel = en ? "Refresh worktrees" : "刷新工作树";
  return <>
    <section className="pwa-settings-section">
      <div className="pwa-worktree-toolbar">
        {devices.length > 1 || !device ? <NativeSelect className="pwa-worktree-select" aria-label={t.chat.filterComputers} leftSection={<Computer size={16} aria-hidden="true" />}
          data={[...(!device ? [{ value: "", label: t.chat.chooseComputer, disabled: true }] : []), ...devices.map(({ id, name }) => ({ value: id, label: name }))]}
          value={device?.id ?? ""} onChange={(event) => onDeviceChange(event.currentTarget.value)} disabled={pending} />
          : <span className="pwa-worktree-device-name"><Computer size={16} aria-hidden="true" />{device.name}</span>}
        <ActionIcon ref={toolbar} type="button" aria-label={refreshLabel} title={refreshLabel} disabled={!client || pending} aria-disabled={loading}
          onClick={() => { if (!loading) refresh((n) => n + 1); }}><RefreshCw className={loading ? "pwa-spin" : undefined} size={20} aria-hidden="true" /></ActionIcon>
      </div>
      {notice ? <p role={notice.error ? "alert" : "status"} className={notice.error ? "pwa-error" : "pwa-settings-section-description"}>{notice.text}</p> : null}
      {!client ? <p role="status">{device ? t.chat.offline : t.chat.chooseComputer}</p>
        : loading ? <p className="pwa-settings-section-description" role="status">{en ? "Loading worktrees…" : "正在读取工作树…"}</p>
          : !catalog ? <p className="pwa-error" role="alert">{t.chat.projectsError}</p>
            : !catalog.groups.length ? <p role="status" className="pwa-settings-section-description">{en ? "No worktrees on this computer." : "这台电脑上没有工作树。"}</p> : null}
    </section>
    {catalog?.groups.map((group) => <section key={group.project.project_id} className="pwa-settings-section">
      <h2 className="pwa-settings-section-title">{group.project.name}</h2>
      {group.trees ? <div className="pwa-card pwa-settings-group">{group.trees.map((tree) => <WorktreeRow key={tree.worktree_id} project={group.project} tree={tree} slots={catalog.slots}
        expanded={expanded === tree.worktree_id} toggle={() => setExpanded(expanded === tree.worktree_id ? undefined : tree.worktree_id)}
        disabled={loading || pending} onRemove={() => { setTarget({ project: group.project, tree }); setDrop(false); setOpened(true); }} />)}</div>
        : <p className="pwa-settings-section-description pwa-settings-footnote" role="status">
          {en ? "Worktrees unavailable. Refresh to check again." : "无法核验该项目的工作树，请刷新后查看。"}
          {group.unavailable ? `${en ? " " : ""}${t.workspace.worktreeGitHelp}` : null}
        </p>}
    </section>)}
    {catalog?.groups.some((group) => group.trees?.length) ? <p className="pwa-settings-section-description pwa-settings-footnote">{en ? "Expand a worktree to see linked sessions. History remains available in the session list after removal." : "展开工作树可查看关联会话。删除工作树后，仍可在会话列表查看历史。"}</p> : null}
    <WorktreeDialog opened={opened} title={en ? "Remove worktree?" : "删除工作树？"} confirm={en ? "Remove worktree" : "删除工作树"} destructive
      pending={pending} disabled={!verified || loading} onClose={() => setOpened(false)} onSubmit={() => void remove()}
      onExited={() => { setTarget(undefined); if (document.activeElement === document.body) toolbar.current?.focus({ preventScroll: true }); }}>
      {target && device ? <>
        <div className="pwa-settings-choice-text"><strong>{target.tree.name}</strong><small>{device.name} · {target.project.name} · {refLabel(target.tree, en)}</small></div>
        <p>{en ? "This will remove the working directory." : "将移除这个工作目录。"}{target.tree.session_count > 0
          ? (en ? ` Linked sessions (${target.tree.session_count}) will become read-only.` : `${target.tree.session_count} 个关联会话的历史将保留，之后仅可查看。`) : null}</p>
        {target.tree.branch ? <Checkbox className="pwa-worktree-check" checked={drop} disabled={pending} onChange={(event) => setDrop(event.currentTarget.checked)}
          label={en ? "Also delete the local branch" : "同时删除本地分支"} description={en ? "Kept by default. Deletion requires a safety check." : "默认保留本地分支。只有通过安全检查才会删除。"} />
          : <p className="pwa-settings-section-description">{en ? "Detached HEAD has no associated branch. Git references will be checked first." : "分离 HEAD 没有关联分支，删除前将核验提交仍有可靠引用。"}</p>}
        {!verified && !loading && opened ? <p role="alert" className="pwa-error">{en ? "Worktree changed. Check the list again." : "工作树状态已变化，请重新核对列表。"}</p> : null}
      </> : null}
    </WorktreeDialog>
  </>;
}

function removalResult(result: WorktreeRemoval, en: boolean): Notice {
  const text = {
    preserved: en ? "Worktree removed. Local branch kept." : "工作树已删除，本地分支已保留。",
    deleted: en ? "Worktree and local branch deleted." : "已删除工作树和本地分支。",
    failed: en ? "Worktree removed, but local branch deletion failed." : "工作树已删除，但本地分支删除失败。",
    "not-applicable": en ? "Worktree removed." : "工作树已删除。",
  }[result.branch_status];
  return { text, error: result.branch_status === "failed" };
}

function WorktreeRow({ project, tree, slots, expanded, toggle, disabled, onRemove }: Target & {
  slots: SlotSummary[] | null; expanded: boolean; toggle: () => void; disabled: boolean; onRemove: () => void;
}) {
  const { t, locale } = useI18n();
  const en = locale === "en";
  const id = useId();
  const reason = removalBlock(tree, en);
  const linked = expanded ? slots?.filter((slot) => slot.project_id === project.project_id && slot.workspace?.worktree_id === tree.worktree_id) : undefined;
  return <article className="pwa-worktree-row">
    <UnstyledButton className="pwa-settings-row pwa-settings-row-button" type="button" aria-expanded={expanded} aria-controls={id} onClick={toggle}>
      <span className="pwa-settings-choice-text"><strong>{tree.name}</strong><small className="pwa-worktree-ref"><GitBranch size={16} aria-hidden="true" />{refLabel(tree, en)}</small></span>
      <span className="pwa-worktree-status">{statusLabel(tree, en)}{tree.locked ? (en ? " · Locked" : " · 已锁定") : null}</span>
      <ChevronDown className="pwa-settings-row-chevron" size={16} aria-hidden="true" />
    </UnstyledButton>
    <div id={id} hidden={!expanded} className="pwa-worktree-details">
      <h3>{tree.session_count ? `${en ? "Linked sessions" : "关联会话"} · ${tree.session_count}` : (en ? "No linked sessions" : "暂无关联会话")}</h3>
      {linked?.map((slot) => <p key={slot.slot_id} className="pwa-worktree-session"><MessagesSquare size={16} aria-hidden="true" />
        <span>{slot.session_name || slot.session_id.slice(0, 8)}</span><small>{slotLabel(slot, en, t.devices.status.online, t.chat.stopped)}</small></p>)}
      {expanded && linked?.length !== tree.session_count ? <p className="pwa-settings-section-description">{en ? "Session details incomplete. Refresh to check again." : "关联会话明细不完整，请刷新后核对。"}</p> : null}
      {reason ? <p className="pwa-settings-section-description">{reason}</p> : null}
      <Button type="button" variant="outline" leftSection={<Trash2 size={16} aria-hidden="true" />} disabled={disabled || !!reason} onClick={onRemove}>{en ? "Remove worktree" : "删除工作树"}</Button>
    </div>
  </article>;
}

function slotLabel(slot: SlotSummary, en: boolean, online: string, stopped: string) {
  switch (slot.state) {
    case "unknown": return en ? "Unknown" : "状态未知";
    case "starting": return en ? "Starting" : "启动中";
    case "stopping": return en ? "Stopping" : "停止中";
    case "running": case "ready": return online;
    case "failed": case "crashed": return en ? "Failed" : "异常退出";
    case "stopped": return stopped;
  }
}
