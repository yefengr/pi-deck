import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, vi } from "vitest";
import { decodeControlRequest, decodePairRequest, encodeControlResponse, encodePairOk, type ProjectSummary } from "@pi-air/protocol/control";
import type { OwnerRoute, RouteToOwner } from "@pi-air/protocol/outer";
import { PwaApp } from "@/components/pwa/pwa-app";
import { PwaInstallContext, type InstallOffer } from "@/components/pwa/pwa-install";
import { publicKeyToRelayId } from "@/lib/pi-air/crypto";
import type { OwnerKeyPair } from "@/lib/pi-air/types";
import { clearPwaData, openPwaDatabase } from "@/lib/pwa/db";
import { DEFAULT_RELAY_META_NAME } from "@/lib/pwa/runtime-config";
import { resetTextSizeStateForTest } from "@/lib/ui/text-size";
import { renderScene } from "./scenes";
import { replyWithLaunchCatalog } from "./shared/launch-catalog-fixture";

const mock = vi.hoisted(() => ({ resolveCode: undefined as ((accepted: boolean) => void) | undefined, routedActions: [] as string[] }));
const DEMO_DEVICE = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
const DEMO_CONTROL = "123e4567-e89b-42d3-a456-426614174001";
const DEMO_ATTEMPT = "123e4567-e89b-42d3-a456-426614174002";
export const DEMO_PAIRED_HOST = "演示 Mac";
const PROJECT: ProjectSummary = { project_id: "123e4567-e89b-42d3-a456-426614174003", name: "界面回归" };
export const DEMO_PAIRING_TARGET = `${DEMO_PAIRED_HOST} · ${PROJECT.name}`;

vi.mock("@/lib/pi-air/relay-client", () => ({
  RelayClient: class {
    state = "idle";
    readonly ownerId: string;
    private readonly listeners = new Map<string, Set<(payload: unknown) => void>>();
    constructor(options: { identity: OwnerKeyPair }) {
      this.ownerId = publicKeyToRelayId(options.identity.publicKey);
    }
    on(event: string, callback: (payload: unknown) => void) {
      if (!this.listeners.has(event)) this.listeners.set(event, new Set());
      const listeners = this.listeners.get(event)!;
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    }
    private emit(event: string, payload: unknown) {
      for (const listener of this.listeners.get(event) ?? []) listener(payload);
    }
    async connect() {
      this.state = "open";
    }
    subscribeDevices(ids: string[]) {
      this.emit("control", { type: "relay_info", version: "0.0.0-demo", relay_build: 0 });
      if (ids.includes(DEMO_DEVICE)) queueMicrotask(() => this.emit("control", {
        type: "device_state", device_id: DEMO_DEVICE, online: true, control_runtime_id: DEMO_CONTROL, control_version: 1, session_version: 2, host_build: 0, endpoints: [],
      }));
      return this.state === "open";
    }
    sendControl(frame: { type: string; request_id?: string }) {
      if (frame.type === "resolve_pairing_code") {
        mock.resolveCode = (accepted) => this.emit("control", {
          type: "pairing_target", in_reply_to: frame.request_id,
          ...(accepted ? { device_id: DEMO_DEVICE, control_runtime_id: DEMO_CONTROL, pair_attempt_id: DEMO_ATTEMPT, control_version: 1, session_version: 2 } : { found: false }),
        });
      }
      return this.state === "open";
    }
    sendRoute(route: OwnerRoute) {
      if (this.state !== "open") return false;
      queueMicrotask(() => {
        if (route.purpose === "pairing") {
          const request = decodePairRequest(route.ct);
          this.reply(route, encodePairOk({ type: "pair_ok", control_version: 1, in_reply_to: request.request_id, device_id: DEMO_DEVICE, hostname: DEMO_PAIRED_HOST }));
        } else if (route.purpose === "control") {
          const request = decodeControlRequest(route.ct);
          mock.routedActions.push(request.type);
          const header = { control_version: 1 as const, in_reply_to: request.request_id, target_channel_id: request.channel_id, status: "ok" as const };
          if (request.type === "list_projects") this.reply(route, encodeControlResponse({ ...header, type: "list_projects_result", result: { items: [PROJECT] } }));
          else if (request.type === "list_slots") this.reply(route, encodeControlResponse({ ...header, type: "list_slots_result", result: { items: [] } }));
          else {
            const response = replyWithLaunchCatalog(request, [PROJECT.project_id]);
            if (response) this.reply(route, encodeControlResponse(response));
          }
        }
      });
      return true;
    }
    private reply(route: OwnerRoute, ct: string) {
      const response: RouteToOwner = { ...route, target_owner_id: this.ownerId, delivery_id: "demo-delivery", ct };
      this.emit("route", response);
    }
    close() { this.state = "closed"; this.emit("state", "closed"); }
  },
}));

const metadata = document.createElement("meta");
metadata.name = DEFAULT_RELAY_META_NAME;
metadata.content = "https://relay.example.test";
let previousUrl: string;
let previousHistory: unknown;

beforeEach(async () => {
  previousUrl = location.href;
  previousHistory = history.state;
  document.head.append(metadata);
  mock.resolveCode = undefined;
  mock.routedActions.length = 0;
  resetTextSizeStateForTest();
  await openPwaDatabase();
  await clearPwaData();
});

afterEach(() => {
  metadata.remove();
  history.replaceState(previousHistory, "", previousUrl);
  vi.restoreAllMocks();
});

function InstallScenario({ offer, children }: { offer: InstallOffer | null; children: ReactNode }) {
  const [deferred, setDeferred] = useState(false);
  return <PwaInstallContext.Provider value={{ offer, deferred, setDeferred, install: async () => setDeferred(true) }}>
    {children}
  </PwaInstallContext.Provider>;
}

export function renderStartApp({ offer = null, notice = null }: { offer?: InstallOffer | null; notice?: ReactNode } = {}) {
  return renderScene(<InstallScenario offer={offer}><PwaApp /></InstallScenario>, { runtimeNotice: notice });
}

export function pairingLaunchActions() {
  return mock.routedActions.filter((type) => type === "start_slot" || type === "resume_slot");
}

export function resolveScenePairing(accepted: boolean) {
  if (!mock.resolveCode) throw new Error("Expected a demo pairing lookup.");
  mock.resolveCode(accepted);
}
