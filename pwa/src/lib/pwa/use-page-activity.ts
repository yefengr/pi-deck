import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { PAGE_HEARTBEAT_MS, PAGE_IDLE_MS, PageActivityClock } from "./page-activity";

const USER_INPUT = ["pointerdown", "pointermove", "touchstart", "touchmove", "keydown", "wheel"];
const now = () => ({ wall: Date.now(), monotonic: performance.now() });

export function usePageActivity(report: () => void, recover: () => void) {
  const [clock] = useState(() => new PageActivityClock());
  const [active, setActive] = useState(false);
  const shown = useRef(true);
  const blurred = useRef(false);
  const wake = useRef<() => void>(() => {});
  const foreground = useCallback(() => shown.current && !blurred.current && !document.hidden && document.hasFocus(), []);
  const sample = useCallback(() => clock.sample(now(), foreground()), [clock, foreground]);
  const noteNotificationClick = useCallback((clickedAt: number) => {
    if (clock.notificationClick(clickedAt, now())) wake.current();
  }, [clock]);

  useLayoutEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let currentActive = false;
    let wasForeground = foreground();
    let lastReport = -Infinity;
    let reportedIdle = PAGE_IDLE_MS;
    let nextExpiry = Infinity;
    const update = (forced = false, recovered = false) => {
      const activity = sample();
      const nextForeground = foreground();
      const stamp = performance.now();
      if (recovered || nextForeground && !wasForeground) recover();
      wasForeground = nextForeground;
      // 上次可能只上报了不足一个心跳的剩余活跃期。用户及时恢复操作时不能等那个短租约过期。
      const renewedBeforeExpiry = activity.idle_ms < reportedIdle && PAGE_IDLE_MS - reportedIdle <= PAGE_HEARTBEAT_MS;
      if (currentActive !== activity.active || forced || activity.active && (renewedBeforeExpiry || stamp - lastReport >= PAGE_HEARTBEAT_MS)) {
        currentActive = activity.active;
        setActive(activity.active);
        lastReport = stamp;
        reportedIdle = activity.idle_ms;
        report();
      }
      if (!activity.active) {
        clearTimeout(timer);
        timer = undefined;
        nextExpiry = Infinity;
        return;
      }
      const expiry = Math.min(lastReport + PAGE_HEARTBEAT_MS, stamp + PAGE_IDLE_MS - activity.idle_ms);
      // 高频指针移动只写最近操作，不为每个事件重置相同的心跳计时器。
      if (timer !== undefined && expiry >= nextExpiry) return;
      clearTimeout(timer);
      nextExpiry = expiry;
      timer = setTimeout(() => { timer = undefined; update(); }, Math.max(0, expiry - stamp));
    };
    wake.current = update;
    const input = (event: Event) => {
      if (!event.isTrusted || !foreground()) return;
      // scroll 也会由滚动锚定、输出和 scrollTo 触发；只监听导致滚动的真实输入。
      clock.operate(now());
      update();
    };
    const focus = () => { blurred.current = false; update(true); };
    const blur = () => { blurred.current = true; update(true); };
    const visibility = () => update(true);
    const hide = () => { shown.current = false; update(true); };
    const show = () => { shown.current = true; blurred.current = !document.hasFocus(); update(true, true); };
    const online = () => update(true, true);
    for (const type of USER_INPUT) window.addEventListener(type, input, { capture: true, passive: true });
    window.addEventListener("focus", focus);
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    window.addEventListener("online", online);
    update();
    return () => {
      clearTimeout(timer);
      wake.current = () => {};
      for (const type of USER_INPUT) window.removeEventListener(type, input, true);
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      window.removeEventListener("online", online);
    };
  }, [clock, foreground, recover, report, sample]);

  return { active, sample, noteNotificationClick };
}
