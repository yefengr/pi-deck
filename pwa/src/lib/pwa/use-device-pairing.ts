import { useCallback, useEffect, useRef, useState } from "react";
import { decodePairReply, encodePairRequest } from "@pi-air/protocol/control";
import type { PairingTarget } from "@pi-air/protocol/outer";
import { RelayClient } from "@/lib/pi-air/relay-client";
import { createPairRequest, normalizePairCode } from "@/lib/pi-air/pairing";
import { matchesHostProtocol } from "@/lib/pi-air/protocol";
import { makePwaDeviceId, type PwaDeviceRecord } from "@/lib/pwa/db";

const PAIRING_REPLAY_MS = 5_000;
const PAIRING_TIMEOUT_MS = 15_000;
export type PairingErrorCode = "invalid_code" | "unknown_code" | "expired_code" | "consumed_code" | "stale_target" | "rate_limited" | "relay_unavailable" | "protocol_mismatch" | "notification_storage" | "timed_out" | "failed";
type DevicePairingState = "idle" | "scanning" | "pairing";
export type DevicePairingResult = { device: PwaDeviceRecord };
export type UseDevicePairingOptions = {
  getOwnerRelay: () => RelayClient | null;
  relayUrl: string;
  onPaired: (result: DevicePairingResult) => Promise<void>;
  onError?: (error: PairingErrorCode | null) => void;
};
export type DevicePairingController = {
  state: DevicePairingState;
  error: PairingErrorCode | null;
  open: () => void;
  close: () => void;
  clearError: () => void;
  pairFromCode: (raw: string) => Promise<void>;
};

/** 配对预约绑定同一 socket；只在原连接内重放相同请求，断线后必须生成新码。 */
export function pairDevice(relay: RelayClient, code: string, relayUrl: string, signal: AbortSignal): Promise<DevicePairingResult> {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    let target: Exclude<PairingTarget, { found: false }> | null = null;
    let settled = false;
    const removers: (() => void)[] = [];
    const timers: { replay?: ReturnType<typeof setInterval>; timeout?: ReturnType<typeof setTimeout> } = {};
    const finish = (error?: PairingErrorCode, device?: PwaDeviceRecord) => {
      if (settled) return;
      settled = true;
      clearInterval(timers.replay);
      clearTimeout(timers.timeout);
      removers.forEach((remove) => remove());
      signal.removeEventListener("abort", abort);
      if (device) resolve({ device });
      else reject(new Error(error ?? "failed"));
    };
    const abort = () => finish("failed");
    const send = () => {
      if (settled) return;
      if (relay.state !== "open") { finish("stale_target"); return; }
      const sent = target ? relay.sendRoute({
        type: "route", purpose: "pairing", device_id: target.device_id,
        target: { kind: "control", control_runtime_id: target.control_runtime_id },
        pair_attempt_id: target.pair_attempt_id, route_id: crypto.randomUUID(), traffic_class: "control",
        ct: encodePairRequest(createPairRequest(code, requestId)),
      }) : relay.sendControl({ type: "resolve_pairing_code", request_id: requestId, code });
      if (!sent) finish("stale_target");
    };
    removers.push(relay.on("state", (state) => { if (state !== "open") finish("stale_target"); }));
    removers.push(relay.on("control", (frame) => {
      if (settled || frame.type !== "pairing_target" || frame.in_reply_to !== requestId) return;
      if ("found" in frame) { finish("expired_code"); return; }
      // 重复 resolve 只能确认同一预约，不能替换已经使用的目的控制代次。
      if (target && (target.device_id !== frame.device_id || target.control_runtime_id !== frame.control_runtime_id || target.pair_attempt_id !== frame.pair_attempt_id)) return;
      if (!matchesHostProtocol(frame.control_version, frame.session_version)) { finish("protocol_mismatch"); return; }
      target = frame;
      send();
    }));
    removers.push(relay.on("route", (route) => {
      if (settled || !target || route.purpose !== "pairing" || route.target.kind !== "control"
        || route.device_id !== target.device_id || route.target.control_runtime_id !== target.control_runtime_id
        || route.pair_attempt_id !== target.pair_attempt_id || route.target_owner_id !== relay.ownerId) return;
      try {
        const reply = decodePairReply(route.ct);
        if (reply.in_reply_to !== requestId || reply.device_id !== target.device_id) return;
        if (reply.type === "pair_error") { finish(reply.code); return; }
        finish(undefined, {
          id: makePwaDeviceId(reply.device_id), deviceId: reply.device_id, relayUrl,
          pairedAt: new Date().toISOString(), ...(reply.hostname ? { hostname: reply.hostname } : {}),
        });
      } catch { /* 畸形或不属于本预约的帧丢弃；RelayClient 统一归还 credit。 */ }
    }));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); return; }
    timers.replay = setInterval(send, PAIRING_REPLAY_MS);
    timers.timeout = setTimeout(() => finish("timed_out"), PAIRING_TIMEOUT_MS);
    send();
  });
}

export function useDevicePairing({ getOwnerRelay, relayUrl, onPaired, onError }: UseDevicePairingOptions): DevicePairingController {
  const [state, setState] = useState<DevicePairingState>("idle");
  const [error, setError] = useState<PairingErrorCode | null>(null);
  const callbacks = useRef({ relayUrl, onPaired, onError });
  const attempt = useRef<AbortController | null>(null);
  useEffect(() => { callbacks.current = { relayUrl, onPaired, onError }; }, [relayUrl, onPaired, onError]);
  const cancel = useCallback(() => { const old = attempt.current; attempt.current = null; old?.abort(); }, []);
  useEffect(() => cancel, [cancel]);
  const close = useCallback(() => { cancel(); setState("idle"); setError(null); }, [cancel]);
  const open = useCallback(() => { setError(null); setState("scanning"); }, []);
  const clearError = useCallback(() => setError(null), []);
  const pairFromCode = useCallback(async (raw: string) => {
    // 双击不创建第二预约，也不改变正在重放的请求 ID。
    if (attempt.current) return;
    const code = normalizePairCode(raw);
    const relay = getOwnerRelay();
    const invalid: PairingErrorCode | null = !code ? "invalid_code" : !relay || relay.state !== "open" ? "relay_unavailable" : null;
    if (invalid || !code || !relay) { setError(invalid); callbacks.current.onError?.(invalid); return; }
    const controller = new AbortController();
    attempt.current = controller;
    setState("pairing"); setError(null);
    try {
      const result = await pairDevice(relay, code, callbacks.current.relayUrl, controller.signal);
      if (attempt.current !== controller) return;
      await callbacks.current.onPaired(result);
      if (attempt.current === controller) setState("idle");
    } catch (reason) {
      if (attempt.current !== controller) return;
      const message = reason instanceof Error ? reason.message : undefined;
      const code: PairingErrorCode = message === "stale_target" || message === "expired_code" || message === "protocol_mismatch"
        || message === "notification_storage" || message === "timed_out" ? message : "failed";
      setError(code); callbacks.current.onError?.(code); setState("scanning");
    } finally { if (attempt.current === controller) attempt.current = null; }
  }, [getOwnerRelay]);
  return { state, error, open, close, clearError, pairFromCode };
}
