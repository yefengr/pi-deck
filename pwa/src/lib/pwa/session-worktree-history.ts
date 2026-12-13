import { useLayoutEffect, useRef, useState } from "react";
import type { ControlClient } from "../control/control-client";
import { readWorktreeHistory } from "./read-worktree-history";
import type { TimelineSessionSummary } from "./timeline-store";
import type { UnifiedSession } from "./unified-sessions";

/** 只跟踪当前选中的已停止槽位；翻页、重连、重选和主动刷新都会隔离上一轮读取。 */
export function useSessionWorktreeHistory(
  row: UnifiedSession | null | undefined,
  getClient: (deviceId: string) => ControlClient | null,
  open: (history: TimelineSessionSummary) => void,
  reportError: () => void,
) {
  const eligible = row?.liveness === "stopped" && !row.stopPending && !row.slot?.runtime_instance_id && row.slot?.workspace?.kind === "worktree";
  const slot = eligible ? row.slot : undefined;
  const deviceId = eligible ? row.deviceId : undefined;
  const client = deviceId ? getClient(deviceId) : null;
  const [loaded, setLoaded] = useState<typeof slot>();
  const latest = useRef({ row, open, reportError });
  useLayoutEffect(() => { latest.current = { row, open, reportError }; });
  useLayoutEffect(() => {
    const target = latest.current.row;
    if (!slot || !target || !client || !deviceId || loaded === slot) return;
    let active = true;
    const stillCurrent = () => active && getClient(deviceId) === client && latest.current.row?.slot === slot;
    // 列表刷新会给出新槽位快照；本地缓存可能只有最后一段，不能用最后一条消息时间判断完整性。
    void readWorktreeHistory(client, target, stillCurrent).then((history) => {
      if (!stillCurrent()) return;
      setLoaded(slot);
      latest.current.open(history);
    }, () => {
      if (!stillCurrent()) return;
      setLoaded(slot);
      latest.current.reportError();
    });
    return () => { active = false; };
  }, [client, deviceId, getClient, loaded, slot]);
  return Boolean(slot && client && loaded !== slot);
}
