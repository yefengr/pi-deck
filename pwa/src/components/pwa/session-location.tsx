import type { ReactNode } from "react";
import { FolderGit2, FolderX } from "lucide-react";

type WorkspaceLabel = { kind?: "main" | "worktree"; name: string; removed?: boolean };

export type SessionLocation = { description: string; content: ReactNode };

const TAIL_LENGTH = 3;
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

function WorktreeName({ name, removed }: { name: string; removed?: boolean }) {
  const Icon = removed ? FolderX : FolderGit2;
  // 保留末尾用于区分同前缀工作树，实际截断交给 CSS，拖动侧栏时无需反复测量。
  const parts = segmenter ? Array.from(segmenter.segment(name), part => part.segment) : Array.from(name);
  const tail = parts.splice(Math.max(0, parts.length - TAIL_LENGTH)).join("");
  return <span className="pwa-worktree-name">
    <Icon aria-hidden="true" />
    <span className="pwa-worktree-cut">{parts.join("")}</span><span className="pwa-worktree-tail">{tail}</span>
  </span>;
}

export function sessionLocation(device: string, project: string | null | undefined, workspace: WorkspaceLabel | undefined, label: string, launchWorktreeName?: string): SessionLocation {
  const base = [device, project].filter(Boolean).join(" · ");
  const name = workspace && workspace.kind !== "main" ? workspace.name : launchWorktreeName;
  if (!name) return { description: base, content: base };
  const description = [base, `${label} ${name}`].filter(Boolean).join(" · ");
  const separator = <span className="pwa-worktree-separator">·</span>;
  return { description, content: <>
    <span className="pwa-sr-only">{description}</span>
    <span className="pwa-worktree-location" aria-hidden="true">
      {device && <span className="pwa-worktree-device"><span className="pwa-worktree-cut">{device}</span>{separator}</span>}
      <span className="pwa-worktree-pair">
        {project && <span className="pwa-worktree-project"><span className="pwa-worktree-cut">{project}</span>{separator}</span>}
        <WorktreeName name={name} removed={workspace?.removed} />
      </span>
    </span>
  </> };
}
