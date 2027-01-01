import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { ConnectionIssueKind } from "@/lib/pwa/connection-hint";
import type { ConnectionViewState } from "@/components/pwa/workspace-view";
import { RelayClient } from "@/lib/pi-air/relay-client";
import type { ControlFrame, OwnerKeyPair } from "@/lib/pi-air/types";
import { reconnectDelayMs, ReconnectState, type ReconnectTrigger } from "@/lib/pwa/reconnect-state";
import type { PwaDeviceRecord } from "@/lib/pwa/db";

/** 回到前台后等待 Relay 回包的时限；超时视为连接已在后台失效。 */
export const RELAY_PROBE_TIMEOUT_MS = 5_000;

type UseRelayConnectionOptions = {
  identity: OwnerKeyPair | null;
  ready: boolean;
  relayUrl: string;
  expectedRelayBuild?: number;
  devices: readonly PwaDeviceRecord[];
  pendingDeviceIds?: readonly string[];
  onRecovery?: () => void;
  onControl: (frame: ControlFrame, relay: RelayClient) => void;
  onSessionDisconnect: (retainSnapshot: boolean) => void;
  onAllEndpointsOffline: () => void;
  onRetryFinished: () => void;
  setConnection: Dispatch<SetStateAction<ConnectionViewState>>;
  setConnectionFeedback: Dispatch<SetStateAction<ConnectionIssueKind | null>>;
};

/** Maintains the Owner Relay transport while session channels remain app-owned. */
export function useRelayConnection({
  identity,
  ready,
  relayUrl,
  expectedRelayBuild,
  devices,
  pendingDeviceIds,
  onRecovery,
  onControl,
  onSessionDisconnect,
  onAllEndpointsOffline,
  onRetryFinished,
  setConnection,
  setConnectionFeedback,
}: UseRelayConnectionOptions) {
  const [retryAttempt, setRetryAttempt] = useState(0);
  const [generation, setGeneration] = useState(0);
  const [connectedRelay, setConnectedRelay] = useState<{ client: RelayClient; url: string; build?: number; identity: OwnerKeyPair } | null>(null);
  // Relay 与网络本身的状态，与会话连接分开：未打开会话时标题区和连接提示条只看它。
  const [relayStatus, setRelayStatus] = useState<ConnectionViewState>("connecting");
  const [relayVersion, setRelayVersion] = useState<string | null>(null);
  const [relayUnavailable, setRelayUnavailable] = useState(false);
  const devicesRef = useRef(devices);
  const discoveryRef = useRef({ pendingDeviceIds, onRecovery });
  const relayRef = useRef<RelayClient | null>(null);
  const routeRef = useRef<{ relayUrl: string; expectedRelayBuild?: number } | null>(null);
  const subscribeRef = useRef<((force: boolean) => boolean) | null>(null);
  const reconnectNowRef = useRef<(() => void) | null>(null);
  const retryDiscoveryRef = useRef<(() => void) | null>(null);
  const intentionalCloseRef = useRef(false);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryAttemptRef = useRef(0);
  const onlineRef = useRef(typeof navigator === "undefined" || navigator.onLine);

  useLayoutEffect(() => { devicesRef.current = devices; }, [devices]);
  useLayoutEffect(() => { discoveryRef.current = { pendingDeviceIds, onRecovery }; }, [onRecovery, pendingDeviceIds]);

  useLayoutEffect(() => {
    const previous = routeRef.current;
    const routeChanged = previous !== null && (previous.relayUrl !== relayUrl || previous.expectedRelayBuild !== expectedRelayBuild);
    routeRef.current = ready && identity ? { relayUrl, expectedRelayBuild } : null;
    if (routeChanged && previous.relayUrl) {
      // 旧路由在 cleanup 已废止。新路由只重订阅，不继承业务会话、端点和待发操作。
      onSessionDisconnect(false);
      onRetryFinished();
    }
    if (!identity || !ready) return;
    onAllEndpointsOffline();
    let cancelled = false;
    const resetTransportView = () => {
      setConnectedRelay(null);
      setRelayVersion(null);
      if (routeChanged) {
        retryAttemptRef.current = 0;
        setRetryAttempt(0);
      }
    };
    if (!relayUrl) {
      queueMicrotask(() => {
        if (cancelled) return;
        resetTransportView();
        setRelayStatus("offline");
        setConnection("offline");
        setRelayUnavailable(true);
      });
      return () => { cancelled = true; };
    }
    let activeToken = 0;
    const controller = new ReconnectState();
    const relay = new RelayClient({ relayUrl, expectedRelayBuild, identity });
    relayRef.current = relay;
    let connectRelay: (token: number) => void = () => undefined;
    let probeTimer: ReturnType<typeof setTimeout> | null = null;
    let replacingConnection = false;
    let foregroundReconnectPending = false;
    let foregroundDiscovery: { pendingAtStart: readonly string[] | undefined } | null = null;
    let subscribedPairings: ReadonlyMap<string, string> | null = null;
    const cancelProbe = () => {
      if (probeTimer) clearTimeout(probeTimer);
      probeTimer = null;
    };
    const subscribe = (force: boolean) => {
      if (cancelled || relay.state !== "open") return false;
      // 首次订阅由 connect 完成回调负责，配对 effect 只更新已订阅的连接。
      if (!force && !subscribedPairings) return false;
      const next = new Map(devicesRef.current.map(({ deviceId, pairedAt }) => [deviceId, pairedAt]));
      if (!force && subscribedPairings?.size === next.size && [...next].every(([id, stamp]) => subscribedPairings?.get(id) === stamp)) return true;
      if (!relay.subscribeDevices([...next.keys()])) return false;
      subscribedPairings = next;
      if (next.size === 0) { cancelProbe(); foregroundDiscovery = null; }
      return true;
    };
    subscribeRef.current = subscribe;
    // Relay 层的状态变化同时写入会话连接状态（保持原有行为）与独立的 Relay 状态。
    const reportRelay = (state: ConnectionViewState) => {
      // 手动重连清零退避次数，但不会让失联的 Relay 在握手途中变为可用。
      if (state === "no_network" || state === "offline" || (state === "retrying" && relay.state !== "open")) setRelayUnavailable(true);
      setRelayStatus(state);
      setConnection(state);
    };

    const scheduleReconnect = (trigger: ReconnectTrigger): boolean => {
      if (cancelled || !onlineRef.current) {
        if (!onlineRef.current) reportRelay("no_network");
        return false;
      }
      const attempt = retryAttemptRef.current + 1;
      const token = activeToken;
      if (!controller.request(trigger, () => {
        reconnectTimerRef.current = setTimeout(() => {
          reconnectTimerRef.current = null;
          if (cancelled || !onlineRef.current) {
            controller.cancel();
            reportRelay("no_network");
            return;
          }
          activeToken = controller.beginConnection();
          connectRelay(activeToken);
        }, reconnectDelayMs(attempt));
      }, token)) return false;
      retryAttemptRef.current = attempt;
      setRetryAttempt(attempt);
      onRetryFinished();
      reportRelay("retrying");
      return true;
    };

    connectRelay = (token: number) => {
      if (cancelled || !onlineRef.current) return;
      intentionalCloseRef.current = false;
      if (relay.state !== "open") setRelayVersion(null);
      reportRelay("connecting");
      void relay.connect().then(() => {
        if (cancelled || relayRef.current !== relay || !onlineRef.current || token !== activeToken) return;
        // 已在前台建立的新连接自带状态核对，不再为紧随其后的亮屏事件重复读。
        if (document.visibilityState === "visible" && devicesRef.current.length > 0) {
          foregroundDiscovery = { pendingAtStart: discoveryRef.current.pendingDeviceIds };
        }
        foregroundReconnectPending = false;
        activeToken = controller.beginConnection();
        retryAttemptRef.current = 0;
        setRetryAttempt(0);
        if (!subscribe(true)) {
          relay.close(1000, "Relay subscription failed");
          return;
        }
        setRelayUnavailable(false);
        setRelayStatus("online");
        setConnectedRelay({ client: relay, url: relayUrl, build: expectedRelayBuild, identity });
        setGeneration((current) => current + 1);
      }).catch(() => {
        if (cancelled || relayRef.current !== relay || !onlineRef.current || token !== activeToken) return;
        foregroundReconnectPending = false;
        setConnectionFeedback("relay");
        scheduleReconnect("connect_rejected");
      });
    };

    const prepareRecovery = () => {
      cancelProbe();
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
      controller.userRecover();
      activeToken = controller.beginConnection();
      retryAttemptRef.current = 0;
      setRetryAttempt(0);
    };
    const reconnectNow = () => {
      if (cancelled || !onlineRef.current) {
        if (!onlineRef.current) reportRelay("no_network");
        return;
      }
      prepareRecovery();
      foregroundReconnectPending = true;
      // 未结束的握手会合并 connect()；先废弃旧 socket，且不为主动替换排退避任务。
      if (relay.state === "connecting" || relay.state === "authenticating") {
        replacingConnection = true;
        try { relay.close(1000, "Relay foreground recovery"); } finally { replacingConnection = false; }
      }
      connectRelay(activeToken);
    };
    reconnectNowRef.current = reconnectNow;

    // 移动端切到后台后，Relay 可能已因心跳超时断开，而浏览器在回到前台时仍报告连接打开。
    // 重新订阅必然得到每台电脑的 device_state 回包；时限内收不到任何 Relay 帧就按失效连接立即重连。
    // 没有已配对电脑时订阅没有回包，无从确认，保持原连接。
    const resubscribeAndProbe = (foreground: boolean) => {
      prepareRecovery();
      if (devicesRef.current.length > 0) foregroundDiscovery = { pendingAtStart: discoveryRef.current.pendingDeviceIds };
      // 回前台先开启整轮核实；手动补缺只重发订阅和探针，不能重置已确认电脑或重读其首页。
      if (foreground) discoveryRef.current.onRecovery?.();
      if (!subscribe(true)) {
        relay.close(1000, "Relay probe send failed");
        reconnectNow();
        return false;
      }
      if (devicesRef.current.length === 0) return true;
      probeTimer = setTimeout(() => {
        probeTimer = null;
        if (cancelled || relayRef.current !== relay || relay.state !== "open") return;
        relay.close(1000, "Relay probe timed out");
        reconnectNow();
      }, RELAY_PROBE_TIMEOUT_MS);
      return true;
    };

    const retryDiscovery = (foreground = false) => {
      if (probeTimer !== null || foregroundReconnectPending) return;
      if (onlineRef.current && relay.state === "open") {
        if (resubscribeAndProbe(foreground)) setRelayStatus("online");
      } else reconnectNow();
    };
    retryDiscoveryRef.current = retryDiscovery;

    const unsubscribeRoute = relay.on("route", cancelProbe);
    const unsubscribeControl = relay.on("control", (frame) => {
      cancelProbe();
      if (cancelled || relayRef.current !== relay) return;
      if (frame.type === "relay_info") {
        setRelayVersion(expectedRelayBuild === undefined ? frame.version : `#${expectedRelayBuild}`);
        return;
      }
      onControl(frame, relay);
    });
    const unsubscribeState = relay.on("state", (state) => {
      if (cancelled || relayRef.current !== relay || state !== "closed") return;
      cancelProbe();
      foregroundDiscovery = null;
      subscribedPairings = null;
      setRelayUnavailable(true);
      setRelayVersion(null);
      setConnectedRelay(null);
      onSessionDisconnect(!intentionalCloseRef.current);
      onAllEndpointsOffline();
      if (replacingConnection) return;
      if (!onlineRef.current) {
        intentionalCloseRef.current = false;
        onRetryFinished();
        reportRelay("no_network");
        return;
      }
      if (intentionalCloseRef.current) {
        intentionalCloseRef.current = false;
        onRetryFinished();
        reportRelay("offline");
        return;
      }
      if (!scheduleReconnect("closed") && !reconnectTimerRef.current) reportRelay("offline");
    });
    const unsubscribeError = relay.on("error", () => {
      if (cancelled || relayRef.current !== relay) return;
      setConnectionFeedback("relay");
      scheduleReconnect("error");
    });

    const handleOffline = () => {
      onlineRef.current = false;
      intentionalCloseRef.current = false;
      foregroundReconnectPending = false;
      foregroundDiscovery = null;
      cancelProbe();
      controller.cancel();
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
      onSessionDisconnect(true);
      onRetryFinished();
      relay.close(1000, "browser offline");
      setConnectionFeedback("network");
      reportRelay("no_network");
    };
    const handleOnline = () => {
      onlineRef.current = true;
      setConnectionFeedback((current) => current === "network" ? "relay" : current);
      if (foregroundReconnectPending || probeTimer !== null) return;
      if (relay.state !== "open") { reconnectNow(); return; }
      if (document.visibilityState !== "visible") return;
      const pending = discoveryRef.current.pendingDeviceIds;
      // 任意帧能证明 socket 活着，却不能证明本轮配对均已回复。首次提交前也合并连续事件。
      if (foregroundDiscovery && pending && (pending === foregroundDiscovery.pendingAtStart || pending.length > 0)) return;
      retryDiscovery(true);
    };
    const handleVisibility = () => {
      // 后台计时器可能被挂起，回到前台时再重新确认。
      if (document.visibilityState !== "visible") {
        cancelProbe();
        foregroundReconnectPending = false;
        foregroundDiscovery = null;
      } else if (navigator.onLine) handleOnline();
    };
    const handlePageShow = () => { if (navigator.onLine) handleOnline(); };

    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("pageshow", handlePageShow);
    onlineRef.current = typeof navigator === "undefined" || navigator.onLine;
    queueMicrotask(() => {
      if (cancelled || activeToken !== 0) return;
      resetTransportView();
      activeToken = controller.beginConnection();
      if (onlineRef.current) connectRelay(activeToken);
      else {
        setConnectionFeedback("network");
        reportRelay("no_network");
      }
    });

    return () => {
      cancelled = true;
      cancelProbe();
      controller.cancel();
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("pageshow", handlePageShow);
      unsubscribeRoute();
      unsubscribeControl();
      unsubscribeState();
      unsubscribeError();
      if (subscribeRef.current === subscribe) subscribeRef.current = null;
      if (reconnectNowRef.current === reconnectNow) reconnectNowRef.current = null;
      if (retryDiscoveryRef.current === retryDiscovery) retryDiscoveryRef.current = null;
      if (relayRef.current === relay) relayRef.current = null;
      relay.close();
    };
  }, [expectedRelayBuild, identity, onAllEndpointsOffline, onControl, onRetryFinished, onSessionDisconnect, ready, relayUrl, setConnection, setConnectionFeedback]);

  useEffect(() => { subscribeRef.current?.(false); }, [devices]);

  const reconnectNow = useCallback(() => reconnectNowRef.current?.(), []);
  const retryDiscovery = useCallback(() => retryDiscoveryRef.current?.(), []);
  const resubscribe = useCallback(() => subscribeRef.current?.(true) ?? false, []);
  const closeIntentionally = useCallback((reason: string) => {
    const relay = relayRef.current;
    if (!relay) return;
    intentionalCloseRef.current = true;
    relay.close(1000, reason);
  }, []);

  const relay = ready && relayStatus === "online" && connectedRelay?.identity === identity
    && connectedRelay.url === relayUrl && connectedRelay.build === expectedRelayBuild && connectedRelay.client.state === "open" ? connectedRelay.client : null;
  const visibleStatus = ready && !relayUrl ? "offline" : !relay && relayStatus === "online" ? "connecting" : relayStatus;
  return { relay, relayRef, onlineRef, relayStatus: visibleStatus, relayVersion: relay ? relayVersion : null,
    relayUnavailable: (ready && !relayUrl) || relayUnavailable, retryAttempt, generation, reconnectNow, resubscribe, retryDiscovery, closeIntentionally };
}
