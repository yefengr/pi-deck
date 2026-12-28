import { PROTOCOL_VERSION } from "@pi-air/protocol/outer";
import { selectRelay, type ReleaseCatalog } from "@pi-air/protocol/release";
import { toWebSocketUrl } from "../lib/pi-air/encoding";
import { migrateLegacyDefaultRelay } from "../lib/pwa/runtime";
import { validateDefaultRelayUrl } from "../lib/pwa/runtime-config";

export type Route = { generation: number; id: number | null };
const positive = (number: unknown) => typeof number === "number" && Number.isSafeInteger(number) && number > 0;

export function parseRoute(raw?: string): Route | undefined {
  if (!raw) return;
  try {
    const value = JSON.parse(raw);
    if (positive(value.generation) && (value.id === null || positive(value.id))) return { generation: value.generation, id: value.id };
  } catch { /* 非可信缓存等同于未曾选路。 */ }
}

export function customRelay(raw: string | undefined, previousDefault: string) {
  const value = migrateLegacyDefaultRelay(raw?.trim().replace(/\/$/, ""), [previousDefault.replace(/\/$/, "")], "");
  if (!value) return "";
  const url = new URL(validateDefaultRelayUrl(value));
  if (url.pathname !== "/" || url.search || value.includes("?") || value !== `${url.protocol}//${url.host}` ||
    (!["wss:", "https:"].includes(url.protocol) && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) throw new Error("invalid_relay");
  return value;
}

// RC.2 允许自托管代理路径和查询参数。迁移不改写这些地址，也不将无效旧值静默转到公共站点。
export function savedRelay(raw: string | undefined, previousDefault: string, origin: string): string | null {
  if (!raw || raw.replace(/\/$/, "") === previousDefault.replace(/\/$/, "")) return "";
  try {
    const url = new URL(toWebSocketUrl(validateDefaultRelayUrl(raw)));
    if (url.protocol !== "wss:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return null;
    if (url.origin === new URL(toWebSocketUrl(origin)).origin && url.pathname.startsWith("/relay/")) return null;
    return raw;
  } catch { return null; }
}

export function routeUrl(origin: string, id: number) {
  const url = new URL(origin);
  if (!positive(id) || url.origin !== origin || (url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) throw new Error("invalid_route");
  return `${toWebSocketUrl(origin)}relay/${id}/`;
}

export function verifyRevision(previous: Route | undefined, next: Route) {
  if (previous && (previous.generation > next.generation ||
    (previous.generation === next.generation && previous.id !== next.id))) throw new Error("stale_route");
}

async function probe(id: number, signal: AbortSignal) {
  const response = await fetch(`/relay/${id}/health`, { signal, cache: "no-store", credentials: "omit", redirect: "error" });
  const reader = response.body?.getReader();
  if (!reader || response.status !== 200) throw new Error("relay_unavailable");
  try {
    const ok = [79, 75];
    let count = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return count === ok.length;
      for (const byte of value) if (byte !== ok[count++]) return false;
    }
  } finally { void reader.cancel().catch(() => {}); }
}

export async function resolveRoute(catalog: ReleaseCatalog, channel: "preview" | "stable", previous?: Route, health = probe): Promise<Route> {
  const next = { generation: catalog.generation, id: selectRelay(catalog, channel, PROTOCOL_VERSION)?.id ?? null };
  verifyRevision(previous, next);
  if (next.id !== null && next.id !== previous?.id && !await health(next.id, AbortSignal.timeout(6000))) throw new Error("relay_unavailable");
  return next;
}
