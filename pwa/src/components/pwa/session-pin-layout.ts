import { compareSessionCreation, compareSessions, type UnifiedSession } from "@/lib/pwa/unified-sessions";

export type SessionPinIntent = { desired: boolean; order: number };
export type SessionPinEntry = { row: UnifiedSession; pinned: boolean; localOrder?: number };
export type SessionPinLayout = { pinned: SessionPinEntry[]; regular: SessionPinEntry[] };

export function sessionPinLayout(rows: readonly UnifiedSession[], intents: ReadonlyMap<string, SessionPinIntent>, pending: ReadonlySet<string> | undefined): SessionPinLayout {
  const pinned: SessionPinEntry[] = [];
  const regular: SessionPinEntry[] = [];
  const unpinning: SessionPinEntry[] = [];
  for (const row of rows) {
    const intent = pending?.has(row.key) ? intents.get(row.key) : undefined;
    const confirmed = row.pinnedAt !== undefined;
    const entry = { row, pinned: intent?.desired ?? confirmed, localOrder: intent?.desired && !confirmed ? intent.order : undefined };
    (entry.pinned ? pinned : confirmed ? unpinning : regular).push(entry);
  }
  pinned.sort((a, b) => (b.localOrder ?? 0) - (a.localOrder ?? 0) || compareSessions(a.row, b.row));
  // 普通行已按创建时间排序；临时启动行仍留在列表原位，只插入正在取消置顶的行。
  for (const entry of unpinning) {
    const index = regular.findIndex(({ row }) => !(row.working && !row.endpointId) && compareSessionCreation(entry.row, row) < 0);
    regular.splice(index === -1 ? regular.length : index, 0, entry);
  }
  return { pinned, regular };
}

export const pinEntries = (layout: SessionPinLayout) => [...layout.pinned, ...layout.regular];

/** 暂缓换位只保留外观。暂时离开窗口的菜单锚点不能继续使用原权限、端点或运行状态。 */
export function pinAppearance(layout: SessionPinLayout): SessionPinLayout {
  const entry = ({ row, pinned, localOrder }: SessionPinEntry): SessionPinEntry => {
    const workspace = row.slot?.workspace;
    const { key, deviceId, title, projectName, launchWorktreeName, createdAt, pinnedAt } = row;
    return { pinned, localOrder, row: { key, deviceId, title, projectName, launchWorktreeName, createdAt, pinnedAt,
      navigationWorkspace: workspace?.kind === "worktree" ? { name: workspace.name, removed: !!workspace.removed } : row.navigationWorkspace,
      liveness: "unverified", canResume: false, liveReady: false, working: false, completedUnseen: false, hasLocalHistory: false } };
  };
  return { pinned: layout.pinned.map(entry), regular: layout.regular.map(entry) };
}

export function hydratePinLayout(layout: SessionPinLayout, rows: ReadonlyMap<string, UnifiedSession>): SessionPinLayout {
  const hydrate = (entry: SessionPinEntry) => ({ ...entry, row: rows.get(entry.row.key) ?? entry.row });
  return { pinned: layout.pinned.map(hydrate), regular: layout.regular.map(hydrate) };
}

/** -1 表示旧前缀不动（含纯尾插）。 */
export function firstMovedRow(before: SessionPinLayout, next: SessionPinLayout) {
  const after = pinEntries(next);
  return pinEntries(before).findIndex(({ row, pinned }, index) => row.key !== after[index]?.row.key || pinned !== after[index].pinned);
}

export function samePinOrder(before: SessionPinLayout, next: SessionPinLayout) {
  return before.pinned.length === next.pinned.length && before.regular.length === next.regular.length && firstMovedRow(before, next) < 0;
}

/** 静默变更与主动动作同批：在新结构中只把主动键放回旧分组和旧相邻行，作为 FLIP 的测量起点。 */
export function beforePinMotion(before: SessionPinLayout, next: SessionPinLayout, keys: ReadonlySet<string>): SessionPinLayout {
  const group = (old: SessionPinEntry[], current: SessionPinEntry[]) => {
    const result = current.filter(({ row }) => !keys.has(row.key));
    const retained = new Set(result.map(({ row }) => row.key));
    let following: string | undefined;
    for (let index = old.length - 1; index >= 0; index--) {
      const entry = old[index];
      if (keys.has(entry.row.key)) {
        const at = following === undefined ? Math.min(index, result.length) : result.findIndex(({ row }) => row.key === following);
        result.splice(at, 0, entry);
        following = entry.row.key;
      } else if (retained.has(entry.row.key)) following = entry.row.key;
    }
    return result;
  };
  return { pinned: group(before.pinned, next.pinned), regular: group(before.regular, next.regular) };
}

export function sessionPinReordered(before: SessionPinLayout, next: SessionPinLayout): boolean {
  const oldPinned = new Map(before.pinned.map(entry => [entry.row.key, entry]));
  const nextPinned = new Map(next.pinned.map(entry => [entry.row.key, entry]));
  // 只看本次仍在两张清单中的行，翻页追加或普通行消失本身不是置顶换位。
  if (next.regular.some(({ row }) => oldPinned.has(row.key)) || before.regular.some(({ row }) => nextPinned.has(row.key))) return true;
  const retained = next.pinned.filter(({ row }) => oldPinned.has(row.key));
  const previousRetained = before.pinned.filter(entry => nextPinned.has(entry.row.key));
  return retained.some(({ row }, i) => row.key !== previousRetained[i].row.key)
    && retained.some(({ row, localOrder }) => {
      const previous = oldPinned.get(row.key);
      return previous?.row.pinnedAt !== row.pinnedAt || previous?.localOrder !== localOrder;
    });
}
