import type { ProjectSummary, SlotSummary, WorktreePage, WorktreeSummary } from "@pi-air/protocol/control";
import { useState } from "react";
import { ControlResponseError, type ControlClient } from "@/lib/control/control-client";

/** 同一标签可能复用 channelId，读结果、弹窗授权和写回执仍须绑定实际控制客户端。 */
export function useWorktreeScope(client: ControlClient | null) {
  const [scope, setScope] = useState({ client, generation: 0 });
  if (scope.client !== client) setScope({ client, generation: scope.generation + 1 });
  return scope.generation;
}

type CatalogClient = Pick<ControlClient, "listProjects" | "listWorktrees" | "listSlots">;
type Page<T> = { items: T[]; next_cursor?: string };

async function collect<T>(read: (cursor?: string) => Promise<Page<T>>, signal: AbortSignal): Promise<T[]> {
  const items: T[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    signal.throwIfAborted();
    const page = await read(cursor);
    signal.throwIfAborted();
    items.push(...page.items);
    cursor = page.next_cursor;
    if (cursor !== undefined) {
      if (cursors.has(cursor)) throw new Error("Repeated catalog cursor");
      cursors.add(cursor);
    }
  } while (cursor !== undefined);
  return items;
}

export async function readWorktrees(client: Pick<CatalogClient, "listWorktrees">, projectId: string, signal: AbortSignal): Promise<WorktreePage> {
  let hook: string | undefined;
  const items = await collect<WorktreeSummary>(async (cursor) => {
    const page = await client.listWorktrees(projectId, cursor);
    // 不能把不同版本的初始化脚本合并成一次审核。
    if (cursor !== undefined && page.setup_hook_blob_id !== hook) throw new Error("Setup hook changed");
    hook = page.setup_hook_blob_id;
    return page;
  }, signal);
  return { items, ...(hook ? { setup_hook_blob_id: hook } : {}) };
}

export function isWorktreeUnavailable(error: unknown) {
  return error instanceof ControlResponseError && error.code === "worktree_unavailable";
}

export type WorktreeCatalog = {
  groups: ({ project: ProjectSummary } & (
    { trees: WorktreeSummary[] } | { trees: null; unavailable?: true }
  ))[];
  slots: SlotSummary[] | null;
};

export async function readWorktreeCatalog(client: CatalogClient, signal: AbortSignal): Promise<WorktreeCatalog> {
  const [projects, slots] = await Promise.all([
    collect<ProjectSummary>((cursor) => client.listProjects(cursor), signal),
    collect<SlotSummary>((cursor) => client.listSlots(cursor), signal).catch(() => null),
  ]);
  const groups: WorktreeCatalog["groups"] = [];
  // 授权项目可能不是 Git 仓库。逐个读取，避免耗尽控制通道并发预算。
  for (const project of projects) {
    try {
      const page = await readWorktrees(client, project.project_id, signal);
      signal.throwIfAborted();
      if (page.items.length) groups.push({ project, trees: page.items });
    } catch (error) {
      signal.throwIfAborted();
      groups.push({ project, trees: null, ...(isWorktreeUnavailable(error) ? { unavailable: true } : {}) });
    }
  }
  return { groups, slots };
}
