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
