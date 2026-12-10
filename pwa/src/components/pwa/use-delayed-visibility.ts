import { useEffect, useState } from "react";

/** 300ms 内完成不显示；一旦显示至少保持 500ms，切换身份时独立计时。 */
export function useDelayedVisibility(active: boolean, delay = 300, minimum = 500, scopeKey?: string | number): boolean {
  const [state, setState] = useState({ scopeKey, shownAt: null as number | null });
  const scopeChanged = !Object.is(state.scopeKey, scopeKey);
  if (scopeChanged) setState({ scopeKey, shownAt: null });
  useEffect(() => {
    const { shownAt } = state;
    if (active === (shownAt !== null)) return;
    const wait = shownAt === null ? delay : Math.max(0, minimum - (Date.now() - shownAt));
    const timer = window.setTimeout(() => {
      const nextShownAt = active ? Date.now() : null;
      // 旧计时只更新当初创建它的状态，即使后来又切回同一个身份。
      setState(current => current === state ? { scopeKey: state.scopeKey, shownAt: nextShownAt } : current);
    }, wait);
    return () => window.clearTimeout(timer);
  }, [active, delay, minimum, state]);
  return !scopeChanged && state.shownAt !== null;
}
