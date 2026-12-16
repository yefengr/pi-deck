import { useLayoutEffect, useRef, useState } from "react";
import type { ControlClient } from "../control/control-client";
import { HistoryBudgetExceeded, type HistoryReadBudget } from "./history-read-budget";
import { ManagedHistorySource, readableSlot, type ManagedHistoryView } from "./read-worktree-history";
import { positionKey, type SessionPositionStore } from "./session-position-store";
import type { UnifiedSession } from "./unified-sessions";
import type { TimelinePreviewTarget } from "./timeline-runtime";

type ReadState = { loading: boolean; retry?: () => void };
const idle: ReadState = { loading: false };

/** 列表刷新、切换目标、重连和恢复运行都使旧读取失效。主动续片则继续用原读取器。 */
export function useManagedHistory(
  row: UnifiedSession | null | undefined,
  getClient: (deviceId: string) => ControlClient | null,
  positions: SessionPositionStore,
  open: (view: ManagedHistoryView) => void,
  reportError: (failed: boolean) => void,
  claimEntryBudget: (target: TimelinePreviewTarget, renew?: boolean) => HistoryReadBudget,
): ReadState {
  const slot = readableSlot(row);
  const deviceId = slot && row?.deviceId;
  const client = deviceId ? getClient(deviceId) : null;
  const [state, setState] = useState<ReadState>(idle);
  const selectionKey = row?.key;
  const lastBinding = useRef<{ key?: string; client: ControlClient | null } | null>(null);
  const latest = useRef({ row, open, reportError, claimEntryBudget });
  useLayoutEffect(() => { latest.current = { row, open, reportError, claimEntryBudget }; });
  useLayoutEffect(() => {
    const prior = lastBinding.current;
    lastBinding.current = { key: selectionKey, client };
    const target = latest.current.row;
    if (!slot || !target || !client || !deviceId) { setState(idle); return; }
    const reconnecting = Boolean(prior && prior.key === selectionKey && prior.client !== client);
    let active = true;
    let pending = false;
    const current = () => active && getClient(deviceId) === client && readableSlot(latest.current.row) === slot;
    const source = new ManagedHistorySource(client, target, current);
    const scope = { deviceId, endpointId: slot.slot_id, sessionId: slot.session_id };
    const key = positionKey(scope);
    let first = true;
    const read = () => {
      if (!current() || pending) return;
      pending = true;
      setState({ loading: true });
      latest.current.reportError(false);
      const budget = latest.current.claimEntryBudget(scope, first && reconnecting);
      first = false;
      void source.open(positions.get(key), budget).then(view => {
        if (!current()) return;
        setState(idle);
        latest.current.open(view);
      }, error => {
        if (!current()) return;
        pending = false;
        setState({ loading: false, retry: read });
        if (!(error instanceof HistoryBudgetExceeded)) latest.current.reportError(true);
      });
    };
    read();
    return () => { active = false; source.dispose(); };
  }, [client, deviceId, getClient, positions, selectionKey, slot]);
  return state;
}
