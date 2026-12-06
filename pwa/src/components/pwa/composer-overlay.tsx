import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

type ComposerOverlay = "computer" | "project" | "attachment" | "commands" | "model" | null;
type ComposerOverlayState = { opened: ComposerOverlay; setOpened: (value: ComposerOverlay) => void };
const ComposerOverlayContext = createContext<ComposerOverlayState | null>(null);

/** 托盘与输入卡共享同一个打开状态，避免跨入口残留两个浮层。 */
export function ComposerOverlayProvider({ scopeKey, children }: { scopeKey?: string; children: ReactNode }) {
  const [state, setState] = useState<{ scopeKey?: string; opened: ComposerOverlay }>({ scopeKey, opened: null });
  if (state.scopeKey !== scopeKey) setState({ scopeKey, opened: null });
  const opened = state.scopeKey === scopeKey ? state.opened : null;
  const setOpened = useCallback((value: ComposerOverlay) => setState({ scopeKey, opened: value }), [scopeKey]);
  const value = useMemo(() => ({ opened, setOpened }), [opened, setOpened]);
  return <ComposerOverlayContext.Provider value={value}>{children}</ComposerOverlayContext.Provider>;
}

export function useComposerOverlay(): ComposerOverlayState {
  const value = useContext(ComposerOverlayContext);
  if (!value) throw new Error("Composer overlays require MessageComposer");
  return value;
}

/** 共享退出钩子会在卸载时消费动作；这里只允许当前目标且仍存活的动作交接。 */
export function useComposerActionGuard(scopeKey?: string) {
  const lifetime = useRef({ alive: true, generation: 0, scopeKey });
  useLayoutEffect(() => {
    const current = lifetime.current;
    current.alive = true;
    if (current.scopeKey !== scopeKey) {
      current.scopeKey = scopeKey;
      current.generation += 1;
    }
    return () => { current.alive = false; current.generation += 1; };
  }, [scopeKey]);
  return useCallback((action: () => void) => {
    const generation = lifetime.current.generation;
    return () => {
      if (lifetime.current.alive && lifetime.current.generation === generation) action();
    };
  }, []);
}
