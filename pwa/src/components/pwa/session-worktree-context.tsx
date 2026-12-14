import { createContext, useContext, type ReactNode } from "react";
import { ChevronRight, MessagesSquare } from "lucide-react";
import { UnstyledButton } from "@mantine/core";
import { useI18n } from "@/lib/i18n";
import type { TimelineViewItem } from "@/lib/pwa/timeline-runtime";
import type { UnifiedSession } from "@/lib/pwa/unified-sessions";

export const WorktreeTurnLinks = createContext<ReadonlyMap<string, readonly ReactNode[]>>(new Map());

const WorktreeSource = createContext<ReactNode>(null);

export function WorktreeSourceLink() {
  const source = useContext(WorktreeSource);
  return source ? <div className="pwa-session-worktree-context pwa-worktree-source">{source}</div> : null;
}

function SessionLink({ row, label, onSelect }: {
  row: UnifiedSession;
  label: string;
  onSelect: (target: UnifiedSession) => void;
}) {
  const { t } = useI18n();
  const workspace = row.slot?.workspace;
  const name = row.sessionName || (workspace?.kind === "worktree" ? workspace.name : t.workspace.mainSession);
  return <UnstyledButton type="button" aria-label={`${label} · ${name}`} onClick={() => onSelect(row)}>
    <MessagesSquare size={16} aria-hidden="true" /><span>{name}</span><ChevronRight size={16} aria-hidden="true" />
  </UnstyledButton>;
}

/** 只展示当前授权列表中同电脑、同项目的真实关联。链接沿用侧栏选择流程。 */
export function SessionWorktreeContext({ current, sessions, items, onSelect, children }: {
  current?: UnifiedSession | null;
  sessions: readonly UnifiedSession[];
  items: readonly TimelineViewItem[];
  onSelect: (target: UnifiedSession) => void;
  children: ReactNode;
}) {
  const { t: { workspace: labels } } = useI18n();
  const slot = current?.slot;
  let source: ReactNode = null;
  const targets = new Map<string, ReactNode>();
  const turns = new Map<string, ReactNode[]>();
  if (slot) for (const row of sessions) {
    if (!row.slot || row.deviceId !== current.deviceId || row.slot.project_id !== slot.project_id || row.slot.session_id === slot.session_id) continue;
    if (row.slot.session_id === slot.source_session_id) {
      source = <SessionLink row={row} label={labels.sourceSession} onSelect={onSelect} />;
    } else if (row.slot.source_session_id === slot.session_id) {
      targets.set(row.slot.session_id, <SessionLink key={row.key} row={row} label={labels.viewSession} onSelect={onSelect} />);
    }
  }
  // 工具结果只决定链接位置。未载入对应原件时仍可通过槽位关联导航，补页后原位移入对应轮次。
  for (const item of items) {
    if (!targets.size) break;
    if (item.kind !== "event") continue;
    const event = item.event;
    if (event.session_id !== slot?.session_id || event.kind !== "tool" || !("representation" in event) || event.representation !== "summary"
      || event.tool !== "worktree_create" || event.status !== "complete" || !event.worktree_session_id) continue;
    const link = targets.get(event.worktree_session_id);
    if (!link) continue;
    const links = turns.get(event.group_id) ?? [];
    links.push(link);
    turns.set(event.group_id, links);
    targets.delete(event.worktree_session_id);
  }
  const workspace = slot?.workspace;
  const result = workspace?.removed && workspace.branch_status ? {
    preserved: labels.branchPreserved, deleted: labels.branchDeleted,
    failed: labels.branchFailed, "not-applicable": labels.branchDetached,
  }[workspace.branch_status] : workspace?.cleanup_error ? labels.cleanupError : null;
  return <WorktreeTurnLinks.Provider value={turns}>
    {targets.size || result ? <div className="pwa-session-worktree-context">
      {result ? <span role="status">{result}</span> : null}
      {[...targets.values()]}
    </div> : null}
    <WorktreeSource.Provider value={source}>{children}</WorktreeSource.Provider>
  </WorktreeTurnLinks.Provider>;
}
