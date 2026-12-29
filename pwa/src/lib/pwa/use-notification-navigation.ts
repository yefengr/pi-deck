import { useLayoutEffect, useRef, useState } from "react";
import type { ControlClient } from "../control/control-client";
import { workspaceSessionKey } from "./active-selection-keys";
import type { PwaDeviceRecord, PwaSlotRecord } from "./db";
import { listenPushClicks, type PushClick } from "./push-click";
import { CLICK_TTL_MS } from "./push-message";
import type { UnifiedSession } from "./unified-sessions";
import type { UnifiedSessions } from "./use-unified-sessions";

export type NotificationStartup = { startupClick?: PushClick | null; invalidClick?: boolean };
export function clickKey(click?: PushClick | null) {
  const p = click?.payload;
  return p ? workspaceSessionKey(p.device_id, p.slot_id, p.session_id) : undefined;
}

type Input = {
  pending: PushClick | null;
  setPending: (click: PushClick | null) => void;
  startupSelectionPending: { current: boolean };
  invalidClick?: boolean;
  ready: boolean;
  ownerId: string | null;
  devices: readonly PwaDeviceRecord[];
  unified: UnifiedSessions;
  offline: boolean;
  discovered: readonly string[];
  incompatible: ReadonlyMap<string, unknown>;
  cache: { ready: boolean; failed: boolean; slots: readonly PwaSlotRecord[] };
  navigation: string;
  noteClick: (at: number) => void;
  open: (row: UnifiedSession) => boolean;
  unavailable: () => void;
};

/** 选中键会复用清单的精确补查。独立核验授权和代次，不让旧清单或本地历史单独决定在线目标。 */
export function useNotificationNavigation(input: Input) {
  const { pending, setPending, startupSelectionPending: startupRef, noteClick } = input;
  const latest = useRef(input);
  const previous = useRef<PushClick | null>(null);
  const [proof, setProof] = useState<{ click: PushClick; client: ControlClient; runtime?: string }>();
  const verifying = useRef<{ click: PushClick; client: ControlClient } | null>(null);
  const invalid = useRef(input.invalidClick);
  const navigation = useRef(input.navigation);
  useLayoutEffect(() => { latest.current = input; });
  useLayoutEffect(() => listenPushClicks(click => {
    startupRef.current = false;
    setPending(click);
  }), [setPending, startupRef]);

  useLayoutEffect(() => {
    if (!pending) return;
    const cancel = () => { startupRef.current = false; verifying.current = null; setPending(null); };
    const expire = window.setTimeout(() => {
      verifying.current = null; setPending(null); latest.current.unavailable();
    }, Math.max(0, pending.clickedAt + CLICK_TTL_MS - Date.now()));
    // 用户已经在当前页开始操作，不再让迟到的回包把页面切走。
    window.addEventListener("pointerdown", cancel, true);
    window.addEventListener("keydown", cancel, true);
    return () => {
      verifying.current = null;
      window.clearTimeout(expire);
      window.removeEventListener("pointerdown", cancel, true);
      window.removeEventListener("keydown", cancel, true);
    };
  }, [pending, setPending, startupRef]);

  useLayoutEffect(() => {
    if (invalid.current && input.ready) { invalid.current = false; input.unavailable(); }
    if (!pending) return;
    if (previous.current !== pending) {
      previous.current = pending;
      navigation.current = input.navigation;
      noteClick(pending.clickedAt);
    }
    const fail = () => { setPending(null); input.unavailable(); };
    if (navigation.current !== input.navigation) { startupRef.current = false; setPending(null); return; }
    if (!input.ready) return;
    const { device_id: id, session_id, slot_id, project_id, pairing_id, binding_id } = pending.payload;
    if (pending.ownerId !== input.ownerId || !input.devices.some(d => d.deviceId === id && d.pairedAt === pending.pairedAt)
      || input.incompatible.has(id) || Date.now() >= pending.clickedAt + CLICK_TTL_MS) return fail();
    const { sessions, deviceReads, getControlClient } = input.unified;
    const read = deviceReads.get(id);
    if (read?.slotError === "unauthorized" || read?.projectError === "unauthorized") return fail();
    const row = sessions.find(r => r.key === clickKey(pending));
    const client = getControlClient(id);
    if (client) {
      if (proof?.click !== pending || proof.client !== client) {
        if (verifying.current?.click === pending && verifying.current.client === client) return;
        const request = verifying.current = { click: pending, client };
        const valid = () => verifying.current === request && latest.current.pending === pending && getControlClient(id) === client;
        void Promise.all([client.listSlotsById([slot_id]), client.notificationBinding({kind:"get"})]).then(([page, binding]) => {
          if (!valid()) return;
          const slot = page.items.find(s => s.slot_id === slot_id && s.session_id === session_id && s.project_id === project_id);
          if (!slot || binding.pairing_id !== pairing_id || binding.binding_id !== binding_id) return fail();
          setProof({ ...request, runtime: slot.runtime_instance_id });
        }).catch(() => { if (valid()) fail(); });
        return;
      }
      if (!row?.slot || read?.slotsLoading) return;
      if (row.projectId !== project_id || row.slot.runtime_instance_id !== proof.runtime ||
        (row.endpoint && (!row.liveReady || row.endpoint.runtime_instance_id !== proof.runtime))) return fail();
    } else {
      if (read || (!input.offline && !input.discovered.includes(id))) return;
      if (!input.cache.ready && !input.cache.failed) return;
      if (!row?.history || row.endpoint || !input.cache.slots.some(s => s.deviceId === id && s.slot_id === slot_id
        && s.session_id === session_id && s.project_id === project_id)) return fail();
    }
    setPending(null);
    // 已有确认框、草稿交接等操作时，普通启动选择同样不能抢走当前工作区。
    startupRef.current = false;
    if (!input.open(row)) input.unavailable();
  });
}
