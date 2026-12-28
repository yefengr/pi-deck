import { useCallback, useEffect, useRef, useState } from "react";
import { PROTOCOL_VERSION } from "@pi-air/protocol/outer";
import { getPwaDatabase } from "../lib/pwa/db";
import { parseRoute, resolveRoute, routeUrl, verifyRevision, type Route } from "./route";
import { releaseRuntime } from "./runtime";

const INTERVAL = 300_000;
export const releaseDay = (time = new Date()) => `${time.getFullYear()}-${time.getMonth() + 1}-${time.getDate()}`;

export function useReleaseRoute(ready: boolean, custom: string) {
  const runtime = releaseRuntime();
  const managed = Boolean(runtime && !custom && ready);
  const [route, setRoute] = useState<Route>();
  const refresh = useRef<() => void>(() => {});
  useEffect(() => {
    if (!managed || !runtime) return;
    const channel = runtime.selection.channel;
    const key = `air.route:${location.origin}:${channel}:${PROTOCOL_VERSION}`;
    const db = getPwaDatabase();
    let disposed = false;
    let running = false;
    let previous: Route | undefined;
    let timer: number | undefined;
    let delay = 2_000;
    let retryAfter = 0;
    async function update() {
      if (running || disposed || !runtime || Date.now() < retryAfter) return;
      running = true;
      window.clearTimeout(timer);
      let wait = INTERVAL;
      try {
        if (!previous) {
          previous = parseRoute((await db.settings.get(key))?.value);
          if (disposed) return;
          setRoute(previous);
        }
        const next = await resolveRoute(await runtime.check(), channel, previous);
        if (disposed) return;
        await db.transaction("rw", db.settings, async () => {
          const saved = parseRoute((await db.settings.get(key))?.value);
          verifyRevision(saved, next);
          if (!disposed && saved?.generation !== next.generation) await db.settings.put({ key, value: JSON.stringify(next) });
        });
        if (!disposed) { previous = next; setRoute(next); }
        delay = 2_000;
      } catch {
        wait = delay;
        retryAfter = Date.now() + Math.floor(wait * 0.8);
        delay = Math.min(INTERVAL, delay * 2);
      } finally {
        running = false;
        if (!disposed) timer = window.setTimeout(update, Math.round(wait * (0.9 + Math.random() * 0.2)));
      }
    }
    const resume = () => { if (!document.hidden) void update(); };
    refresh.current = resume;
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);
    void update();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      refresh.current = () => {};
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [managed, runtime]);
  const retry = useCallback(() => refresh.current(), []);
  const expectedRelayBuild = managed ? route?.id ?? undefined : undefined;
  return {
    url: managed ? expectedRelayBuild ? routeUrl(location.origin, expectedRelayBuild) : "" : custom,
    expectedRelayBuild, retry, unsupported: managed && route?.id === null,
  };
}

export function useReleaseCheck(ready: boolean, notify: (message: string) => void, english: boolean) {
  const runtime = releaseRuntime();
  useEffect(() => {
    if (!runtime || !ready) return;
    const { channel, version } = runtime.selection;
    const key = `air.release.check:${channel}`;
    let disposed = false;
    const check = async () => {
      if (document.hidden || !navigator.onLine) return;
      const day = releaseDay();
      const settings = getPwaDatabase().settings;
      try {
        if ((await settings.get(key))?.value === day || disposed) return;
        const latest = (await runtime.check()).channels[channel][0];
        if (disposed) return;
        await settings.put({ key, value: day });
        if (!disposed && latest && latest.version !== version) notify(english ? `Pi Air ${latest.version} available in Settings` : `Pi Air ${latest.version} 已发布，可在设置中更新`);
      } catch { /* 离线及检查失败均不改变选择。 */ }
    };
    void check();
    const timer = window.setInterval(check, INTERVAL);
    window.addEventListener("online", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener("online", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [ready, english, notify, runtime]);
}
