import type { WorktreeSummary } from "@pi-air/protocol/control";
import { ControlClientError, ControlResponseError } from "@/lib/control/control-client";
import { messagesFor, type Locale } from "@/lib/i18n";

export function refLabel(tree: WorktreeSummary, en: boolean) {
  return tree.branch ?? `${en ? "Detached HEAD" : "分离 HEAD"} · ${tree.head.slice(0, 12)}`;
}

export function statusLabel(tree: WorktreeSummary, en: boolean) {
  const labels = en ? { busy: "In use", dirty: "Changes", idle: "Idle", unavailable: "Unavailable" }
    : { busy: "使用中", dirty: "有改动", idle: "空闲", unavailable: "不可用" };
  return labels[tree.status];
}

export function removalBlock(tree: WorktreeSummary, en: boolean) {
  switch (tree.status) {
    case "dirty": return en ? "Save or commit your changes first, including untracked files." : "有未提交的改动，请先提交或妥善保存，包括未跟踪文件。";
    case "unavailable": return en ? "This worktree could not be verified." : "暂时无法核验工作树，不能删除。";
    case "busy": case "idle": return tree.locked ? (en ? "Git has locked this worktree." : "工作树已被 Git 锁定，不能删除。") : null;
  }
}

// 只翻译已知错误码。传输中断不能解释为资源未创建或未删除。
export function worktreeError(error: unknown, locale: Locale) {
  const en = locale === "en";
  const checkStatus = en ? "Could not verify the operation. Check the current worktree status." : "无法确认操作完成，请核对工作树状态。";
  if (error instanceof ControlClientError && error.code === "invalid") return en ? "Check the worktree name, branch or commit." : "请检查工作树名称、分支名或提交哈希。";
  if (!(error instanceof ControlResponseError)) return en ? "Result unknown. Check the worktree list and the computer before taking further action." : "操作结果待确认，请先核对工作树列表和电脑上的实际状态，避免重复操作。";
  switch (error.code) {
    case "worktree_setup_required": return en ? "Review the current setup script and approve it again." : "请重新打开新建表单，审核并批准当前初始化脚本。";
    case "worktree_setup_failed": return en ? "Setup failed. Check the worktree before continuing." : "工作树初始化失败，请先核对已创建的工作树。";
    case "worktree_conflict": return en ? "Worktree or branch conflict. Check the current names and references." : "工作树或分支冲突，请核对名称和当前引用。";
    case "worktree_dirty": return en ? "The worktree has uncommitted changes." : "工作树有未提交的改动，不能删除。";
    case "worktree_locked": return en ? "Git has locked the worktree." : "工作树已被 Git 锁定。";
    case "worktree_unsafe": return en ? "Safety checks failed. Verify the branch and commit references." : "未通过安全检查，请核对分支和提交的引用情况。";
    case "slot_active": return en ? "The worktree is in use." : "工作树正在使用中。";
    case "slot_unknown": return en ? "Instance status is unknown." : "无法确认实例占用情况。";
    case "unauthorized": return en ? "You don’t have access to this project." : "没有该项目的操作权限。";
    case "worktree_unavailable": return `${checkStatus}${en ? " " : ""}${messagesFor(locale).workspace.worktreeGitHelp}`;
    default: return checkStatus;
  }
}
