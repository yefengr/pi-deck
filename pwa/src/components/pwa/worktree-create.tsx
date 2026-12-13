import { Checkbox, NativeSelect, TextInput } from "@mantine/core";
import { ChevronRight } from "lucide-react";
import { useRef, useState } from "react";
import { gitBranchSchema, worktreeCreateSchema, worktreeSummarySchema, type WorktreeCreate, type WorktreePage, type WorktreeSummary } from "@pi-deck/protocol/control";
import type { ControlClient } from "@/lib/control/control-client";
import { useI18n } from "@/lib/i18n";
import { useComposerActionGuard } from "./composer-overlay";
import { WorktreeDialog } from "./worktree-dialog";
import { worktreeError } from "./worktree-labels";

type CreateProps = {
  opened: boolean;
  client: ControlClient;
  projectId: string;
  page: WorktreePage;
  onClose: () => void;
  onExited: () => void;
  onComplete: (tree?: WorktreeSummary) => void;
};

const inputProps = { className: "pwa-input pwa-field", autoComplete: "off", autoCapitalize: "none", autoCorrect: "off", spellCheck: false };
const MAX_BRANCH_LENGTH = 240;

export function WorktreeCreateDialog({ opened, client, projectId, page, onClose, onExited, onComplete }: CreateProps) {
  const en = useI18n().locale === "en";
  const [name, setName] = useState("");
  const [base, setBase] = useState("main");
  const [mode, setMode] = useState<WorktreeCreate["mode"]>("new-branch");
  const [branch, setBranch] = useState("");
  const [existing, setExisting] = useState("");
  const [commit, setCommit] = useState("");
  const [approved, setApproved] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const submitted = useRef(false);
  const guard = useComposerActionGuard();
  const hook = page.setup_hook_blob_id;
  const frozen = pending || !!error;
  const newBranch = branch.trim() || name;
  const nameProblem = !name ? undefined : !worktreeSummarySchema.shape.name.safeParse(name).success
    ? (en ? "Use lowercase letters, digits and single hyphens." : "请使用小写英文、数字和单连字符。")
    : page.items.some((tree) => tree.name === name) ? (en ? "This name is taken." : "该名称已被使用。") : undefined;
  const common = { name, ...(hook && approved ? { setup_hook_blob_id: hook } : {}) };
  const worktree: WorktreeCreate = mode === "new-branch" ? { ...common, mode, branch: newBranch, base_ref: base.trim() }
    : mode === "existing-branch" ? { ...common, mode, branch: existing.trim() }
      : { ...common, mode, base_ref: commit.trim().toLowerCase() };
  const validTarget = worktreeCreateSchema.safeParse(worktree).success;
  const branchError = (input: string) => input && !gitBranchSchema.safeParse(input.trim()).success ? (en ? "Enter a valid branch name." : "请填写有效的分支名。") : undefined;
  const disabled = frozen || !!nameProblem || !validTarget || (!!hook && !approved);
  const submit = async () => {
    if (submitted.current || disabled) return;
    submitted.current = true;
    setPending(true);
    let result: WorktreeSummary | string;
    const finish = guard(() => {
      setPending(false);
      if (typeof result === "string") {
        setApproved(false);
        setError(result);
        onComplete();
        return;
      }
      if (result.status === "busy" || result.status === "unavailable") {
        setApproved(false);
        setError(en ? "Worktree created but no longer available for selection. Check the list." : "工作树已创建，但当前无法选中，请重新核对列表。");
        onComplete();
        return;
      }
      onComplete(result);
    });
    try {
      result = await client.createWorktree(projectId, worktree);
    } catch (cause) {
      result = worktreeError(cause, en);
    }
    finish();
  };
  const preview = mode === "new-branch" ? (en ? `Create branch ${newBranch || "with the same name"} from ${base}.` : newBranch ? `从 ${base} 新建分支 ${newBranch}。` : "默认新建同名分支。")
    : mode === "existing-branch" ? (en ? "Use a local branch without creating a new one." : "使用已有本地分支，不创建新分支。")
      : (en ? "Check out the commit without creating a branch." : "检出指定提交，不创建新分支。");
  return <WorktreeDialog opened={opened} title={en ? "New worktree" : "新建工作树"} confirm={en ? "Create and select" : "创建并选中"}
    pending={pending} disabled={disabled} onClose={onClose} onExited={onExited} onSubmit={() => void submit()}>
    <TextInput {...inputProps} data-autofocus label={en ? "Worktree name" : "工作树名称"} placeholder={en ? "e.g. pwa-search" : "例如 pwa-search"}
      maxLength={40} value={name} onChange={(event) => setName(event.currentTarget.value)} error={nameProblem} disabled={frozen} />
    {mode === "new-branch" ? <TextInput {...inputProps} label={en ? "Starting branch" : "起始分支"} maxLength={MAX_BRANCH_LENGTH}
      value={base} error={base.trim() === "HEAD" ? undefined : branchError(base)} onChange={(event) => setBase(event.currentTarget.value)} disabled={frozen} /> : null}
    <details className="pwa-worktree-advanced">
      <summary><ChevronRight size={16} aria-hidden="true" />{en ? "Advanced options" : "高级选项"}</summary>
      <NativeSelect className="pwa-worktree-select" label={en ? "Creation mode" : "创建方式"} value={mode} disabled={frozen}
        onChange={(event) => setMode(event.currentTarget.value as WorktreeCreate["mode"])} data={[
          { value: "new-branch", label: en ? "New branch" : "新建分支" },
          { value: "existing-branch", label: en ? "Use existing local branch" : "使用已有本地分支" },
          { value: "detached", label: en ? "Detached HEAD" : "分离 HEAD" },
        ]} />
      {mode === "new-branch" ? <TextInput {...inputProps} label={en ? "New branch name" : "新分支名称"} placeholder={en ? "Defaults to the worktree name" : "默认与工作树同名"}
        maxLength={MAX_BRANCH_LENGTH} value={branch} error={branchError(branch)} onChange={(event) => setBranch(event.currentTarget.value)} disabled={frozen} />
        : mode === "existing-branch" ? <TextInput {...inputProps} label={en ? "Local branch" : "已有本地分支"} maxLength={MAX_BRANCH_LENGTH} value={existing} error={branchError(existing)} onChange={(event) => setExisting(event.currentTarget.value)} disabled={frozen} />
          : <TextInput {...inputProps} label={en ? "Starting commit" : "起始提交"} placeholder="2eb1ffc" maxLength={64} value={commit} onChange={(event) => setCommit(event.currentTarget.value)} disabled={frozen}
            error={commit && name && !nameProblem && !validTarget ? (en ? "Enter a 7–64 digit hexadecimal commit hash." : "请填写 7 至 64 位十六进制提交哈希。") : undefined} />}
    </details>
    <p className="pwa-settings-section-description">{preview}</p>
    {hook ? <div className="pwa-worktree-review">
      <p>{en ? "Review .pi/worktree/setup.sh on the target computer and verify the Git blob ID before approving:" : "请在目标电脑上审查 .pi/worktree/setup.sh，确认脚本内容与以下 Git blob 标识一致后再批准："}</p>
      <code>{hook}</code>
      <Checkbox className="pwa-worktree-check" checked={approved} disabled={frozen} onChange={(event) => setApproved(event.currentTarget.checked)} label={en ? "I reviewed this version and approve running it once" : "我已审查此版本，仅批准本次运行"} />
    </div> : null}
    {error ? <p className="pwa-error" role="alert">{error}</p> : null}
  </WorktreeDialog>;
}
