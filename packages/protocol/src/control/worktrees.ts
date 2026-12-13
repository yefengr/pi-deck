import { z } from "zod";
import { safeIntegerSchema } from "../outer/fields.js";

const MAX_WORKTREE_NAME_CHARS = 40;
const MAX_BRANCH_CHARS = 240;
const worktreeNameSchema = z.string().max(MAX_WORKTREE_NAME_CHARS).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const worktreeIdSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const gitObjectIdSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i);

// 只传相对分支名，不接受路径、命令行选项或 Git 修订表达式。引用是否存在由 Host 核实。
export const gitBranchSchema = z.string().min(1).refine((value) => {
  // 长度按 UTF-16 码元计算；孤立代理项转成 Git 参数时会丢失原始身份。
  if (value.length > MAX_BRANCH_CHARS || /[\ud800-\udfff]/u.test(value)) return false;
  if (value === "HEAD" || value === "@" || value.startsWith("-") || value.endsWith(".")) return false;
  if (/[\s\x00-\x1f\x7f-\x9f~^:?*\[\\]/.test(value) || value.includes("..") || value.includes("@{")) return false;
  if (/["'=({]\//.test(value)) return false;
  return value.split("/").every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"));
}, "expected a safe relative Git branch name");

export const worktreeSummarySchema = z.strictObject({
  worktree_id: worktreeIdSchema,
  name: worktreeNameSchema,
  branch: gitBranchSchema.optional(),
  head: gitObjectIdSchema,
  status: z.enum(["busy", "dirty", "idle", "unavailable"]),
  session_count: safeIntegerSchema,
  locked: z.boolean(),
});
export type WorktreeSummary = z.infer<typeof worktreeSummarySchema>;

const createFields = {
  name: worktreeNameSchema,
  setup_hook_blob_id: gitObjectIdSchema.optional(),
};
export const worktreeCreateSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    ...createFields,
    mode: z.literal("new-branch"),
    branch: gitBranchSchema,
    base_ref: z.union([z.literal("HEAD"), gitBranchSchema]),
  }),
  z.strictObject({ ...createFields, mode: z.literal("existing-branch"), branch: gitBranchSchema }),
  z.strictObject({ ...createFields, mode: z.literal("detached"), base_ref: z.string().regex(/^[a-f0-9]{7,64}$/i) }),
]);
export type WorktreeCreate = z.infer<typeof worktreeCreateSchema>;

export const worktreeRemovalSchema = z.strictObject({
  worktree_id: worktreeIdSchema,
  branch_status: z.enum(["preserved", "deleted", "not-applicable", "failed"]),
});
export type WorktreeRemoval = z.infer<typeof worktreeRemovalSchema>;
