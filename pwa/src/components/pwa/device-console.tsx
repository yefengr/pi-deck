import type { ProjectSummary, SlotState, SlotSummary } from "@pi-deck/protocol/control";
import { Button } from "@mantine/core";
import { LoaderCircle, LogIn, Play, RefreshCw, RotateCcw, Square } from "lucide-react";
import type { DeviceConsoleErrorCode } from "@/lib/pwa/use-device-console";
import { useI18n } from "@/lib/i18n";
import "./device-console.css";

export type DeviceConsolePendingOperation = {
  requestId: string;
  operation: "start_slot" | "resume_slot";
  projectId?: string;
  slotId?: string;
};

export type DeviceConsoleProps = {
  deviceName: string;
  online: boolean;
  projects: readonly ProjectSummary[];
  slots: readonly SlotSummary[];
  onlineSlotIds: ReadonlySet<string>;
  loading: boolean;
  error: DeviceConsoleErrorCode | null;
  projectCursor?: string;
  slotCursor?: string;
  pending: readonly DeviceConsolePendingOperation[];
  onRefresh: () => void;
  onMoreProjects: () => void;
  onMoreSlots: () => void;
  onStart: (projectId: string) => void;
  onResume: (slot: SlotSummary) => void;
  onStop: (slot: SlotSummary) => void;
  onEnter: (slotId: string) => void;
  onQuery: (requestId: string) => void;
};

/** 运行中的槽位分组；状态未知单独成组，不能被当作在线或可恢复。 */
const RUNNING_SLOT_STATES: ReadonlySet<SlotState> = new Set(["starting", "ready", "running", "stopping"]);
/** 只有这些终态可以恢复；unknown 必须禁用并说明原因。 */
const RESUMABLE_SLOT_STATES: ReadonlySet<SlotState> = new Set(["stopped", "failed", "crashed"]);

function shortId(value: string): string {
  return value.slice(0, 8);
}

function canEnter(slot: SlotSummary, onlineSlotIds: ReadonlySet<string>): boolean {
  return (slot.state === "ready" || slot.state === "running") && onlineSlotIds.has(slot.slot_id);
}

function canStop(slot: SlotSummary): boolean {
  return slot.runtime_instance_id !== undefined && (slot.state === "ready" || slot.state === "running");
}

function canResume(slot: SlotSummary): boolean {
  return RESUMABLE_SLOT_STATES.has(slot.state) && slot.session_id.length > 0;
}

function ProjectRow({ project, startDisabled, pending, onStart, onQuery }: {
  project: ProjectSummary;
  startDisabled: boolean;
  pending?: DeviceConsolePendingOperation;
  onStart: (projectId: string) => void;
  onQuery: (requestId: string) => void;
}) {
  const { t } = useI18n();
  const copy = t.console;
  return <li className="pwa-console-row">
    <span className="pwa-console-row-name">{project.name}</span>
    <div className="pwa-console-actions">
      {pending
        ? <Button variant="default" size="compact-sm" type="button" aria-label={copy.checkResultLabel(project.name)} disabled={startDisabled} onClick={() => onQuery(pending.requestId)}>{copy.checkResult}</Button>
        : <Button variant="default" size="compact-sm" type="button" leftSection={<Play size={16} />} aria-label={copy.startLabel(project.name)} disabled={startDisabled} onClick={() => onStart(project.project_id)}>{copy.start}</Button>}
    </div>
  </li>;
}

function SlotRow({ slot, projectName, onlineSlotIds, controlDisabled, pending, onResume, onStop, onEnter, onQuery }: {
  slot: SlotSummary;
  projectName: string | null;
  onlineSlotIds: ReadonlySet<string>;
  controlDisabled: boolean;
  pending?: DeviceConsolePendingOperation;
  onResume: (slot: SlotSummary) => void;
  onStop: (slot: SlotSummary) => void;
  onEnter: (slotId: string) => void;
  onQuery: (requestId: string) => void;
}) {
  const { t } = useI18n();
  const copy = t.console;
  const name = projectName ? `${projectName} ${shortId(slot.slot_id)}` : shortId(slot.slot_id);
  const enterable = slot.state === "ready" || slot.state === "running";
  const enterReady = canEnter(slot, onlineSlotIds);
  let actions;
  if (slot.state === "unknown") {
    actions = <>
      <span className="pwa-console-reason" role="note">{copy.unknownReason}</span>
      <Button variant="default" size="compact-sm" type="button" aria-label={copy.unknownLabel(name)} disabled>{copy.groupUnknown}</Button>
    </>;
  } else {
    actions = <>
      {enterable ? <Button variant="default" size="compact-sm" type="button" leftSection={<LogIn size={16} />} aria-label={copy.enterLabel(name)} disabled={controlDisabled || !enterReady} title={enterReady ? undefined : copy.enterUnavailable} onClick={() => onEnter(slot.slot_id)}>{copy.enter}</Button> : null}
      {canStop(slot) ? <Button variant="default" size="compact-sm" type="button" leftSection={<Square size={16} />} aria-label={copy.stopLabel(name)} disabled={controlDisabled} title={controlDisabled ? copy.offlineNotice : undefined} onClick={() => onStop(slot)}>{copy.stop}</Button> : null}
      {pending ? <Button variant="default" size="compact-sm" type="button" disabled={controlDisabled} aria-label={copy.checkResultLabel(name)} onClick={() => onQuery(pending.requestId)}>{copy.checkResult}</Button> : RESUMABLE_SLOT_STATES.has(slot.state) ? <Button variant="default" size="compact-sm" type="button" leftSection={<RotateCcw size={16} />} aria-label={copy.resumeLabel(name)} disabled={controlDisabled || !canResume(slot)} title={canResume(slot) ? undefined : copy.resumeUnavailable} onClick={() => onResume(slot)}>{copy.resume}</Button> : null}
      {!enterable && !canStop(slot) && !RESUMABLE_SLOT_STATES.has(slot.state) ? <span className="pwa-console-reason" role="note">{copy.waitForState}</span> : null}
    </>;
  }
  return <li className="pwa-console-row" data-state={slot.state}>
    <div className="pwa-console-row-copy">
      <span className="pwa-console-row-name">{name}</span>
      <span className="pwa-console-row-meta">
        <span className="pwa-console-state" data-state={slot.state}>{copy.states[slot.state]}</span>
        {projectName ? null : <span>{shortId(slot.project_id)}</span>}
      </span>
    </div>
    <div className="pwa-console-actions">{actions}</div>
  </li>;
}

export function DeviceConsole({ deviceName, online, projects, slots, onlineSlotIds, loading, error, projectCursor, slotCursor, pending, onRefresh, onMoreProjects, onMoreSlots, onStart, onResume, onStop, onEnter, onQuery }: DeviceConsoleProps) {
  const { t } = useI18n();
  const copy = t.console;
  const controlDisabled = !online || loading;
  const projectsById = new Map(projects.map((project) => [project.project_id, project]));
  const pendingStartByProject = new Map<string, DeviceConsolePendingOperation>();
  const pendingResumeBySlot = new Map<string, DeviceConsolePendingOperation>();
  for (const entry of pending) {
    if (entry.operation === "start_slot" && entry.projectId !== undefined) pendingStartByProject.set(entry.projectId, entry);
    if (entry.operation === "resume_slot" && entry.slotId !== undefined) pendingResumeBySlot.set(entry.slotId, entry);
  }
  const groups = [
    { key: "running", heading: copy.groupRunning, empty: copy.emptyRunning, slots: slots.filter((slot) => RUNNING_SLOT_STATES.has(slot.state)) },
    { key: "stopped", heading: copy.groupStopped, empty: copy.emptyStopped, slots: slots.filter((slot) => RESUMABLE_SLOT_STATES.has(slot.state)) },
    { key: "unknown", heading: copy.groupUnknown, empty: copy.emptyUnknown, slots: slots.filter((slot) => slot.state === "unknown") },
  ];
  return <section className="pwa-console" aria-labelledby="pwa-console-title" aria-busy={loading || undefined}>
    <header className="pwa-console-head">
      <div className="pwa-console-head-copy">
        <p className="pwa-console-eyebrow">{copy.device}</p>
        <h1 className="pwa-console-title" id="pwa-console-title">{deviceName}</h1>
        <p className="pwa-console-status" data-online={online ? "true" : "false"}>{online ? copy.controlOnline : copy.controlOffline}</p>
      </div>
      <Button variant="default" size="compact-sm" type="button" leftSection={<RefreshCw size={16} />} disabled={!online || loading} onClick={onRefresh}>{copy.refresh}</Button>
    </header>
    {online ? null : <p className="pwa-console-notice" role="status">{copy.offlineNotice}</p>}
    <p className="pwa-console-notice">{copy.consoleNotice}</p>
    {error ? <div className="pwa-console-error" role="alert"><strong>{copy.errorTitle}</strong><span>{copy.errors[error]}</span><Button variant="transparent" size="compact-sm" type="button" disabled={!online || loading} onClick={onRefresh}>{t.common.retry}</Button></div> : null}
    {loading && projects.length === 0 && slots.length === 0 ? <p className="pwa-console-loading" role="status"><LoaderCircle className="pwa-spin" size={16} aria-hidden="true" />{copy.loading}</p> : null}
    <section className="pwa-card pwa-console-section" aria-labelledby="pwa-console-projects-heading">
      <div className="pwa-console-section-head" id="pwa-console-projects-heading"><h2>{copy.projects}</h2><small className="pwa-tabular">{projects.length}</small></div>
      {projects.length === 0
        ? <p className="pwa-console-empty">{copy.projectsEmpty}</p>
        : <ul className="pwa-console-list">{projects.map((project) => <ProjectRow key={project.project_id} project={project} startDisabled={controlDisabled} pending={pendingStartByProject.get(project.project_id)} onStart={onStart} onQuery={onQuery} />)}</ul>}
      {projectCursor ? <div className="pwa-console-more"><Button variant="transparent" size="compact-sm" type="button" disabled={!online || loading} onClick={onMoreProjects}>{copy.moreProjects}</Button></div> : null}
    </section>
    {groups.map((group) => <section key={group.key} className="pwa-card pwa-console-section" aria-labelledby={`pwa-console-${group.key}-heading`}>
      <div className="pwa-console-section-head" id={`pwa-console-${group.key}-heading`}><h2>{group.heading}</h2><small className="pwa-tabular">{group.slots.length}</small></div>
      {group.slots.length === 0
        ? <p className="pwa-console-empty">{group.empty}</p>
        : <ul className="pwa-console-list">{group.slots.map((slot) => <SlotRow key={slot.slot_id} slot={slot} projectName={projectsById.get(slot.project_id)?.name ?? null} onlineSlotIds={onlineSlotIds} controlDisabled={controlDisabled} pending={pendingResumeBySlot.get(slot.slot_id)} onResume={onResume} onStop={onStop} onEnter={onEnter} onQuery={onQuery} />)}</ul>}
    </section>)}
    {pending.length > 0 ? <section className="pwa-card pwa-console-section" aria-labelledby="pwa-console-pending-heading">
      <div className="pwa-console-section-head" id="pwa-console-pending-heading"><h2>{copy.pending}</h2><small className="pwa-tabular">{pending.length}</small></div>
      <ul className="pwa-console-list">{pending.map((entry) => <li className="pwa-console-row" key={entry.requestId}>
        <div className="pwa-console-row-copy">
          <span className="pwa-console-row-name">{entry.operation === "start_slot" ? copy.pendingStart : copy.pendingResume}</span>
          <span className="pwa-console-row-meta">{copy.pendingNote}</span>
        </div>
        <div className="pwa-console-actions"><Button variant="default" size="compact-sm" type="button" disabled={!online || loading} onClick={() => onQuery(entry.requestId)}>{copy.checkPendingResult}</Button></div>
      </li>)}</ul>
    </section> : null}
    {slotCursor ? <div className="pwa-console-more"><Button variant="transparent" size="compact-sm" type="button" disabled={!online || loading} onClick={onMoreSlots}>{copy.moreSlots}</Button></div> : null}
  </section>;
}
