import { createContext, useCallback, useContext, useId, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";

export type ComposerOverlay = "computer" | "project" | "attachment" | "commands" | "model" | null;
type ComposerOverlayState = {
  opened: ComposerOverlay;
  openedRef: MutableRefObject<ComposerOverlay>;
  commitPending: MutableRefObject<boolean>;
  providerId: string;
  setOpened: (value: ComposerOverlay) => void;
  closeIfCurrent: (value: ComposerOverlay) => void;
};
const ComposerOverlayContext = createContext<ComposerOverlayState | null>(null);

/** 托盘与输入卡共享同步引用，迟到的 Portal 关闭回调不能关掉新入口。 */
export function ComposerOverlayProvider({ scopeKey, children }: { scopeKey?: string; children: ReactNode }) {
  const providerId = useId();
  const [state, setState] = useState<{ scopeKey?: string; opened: ComposerOverlay }>({ scopeKey, opened: null });
  const openedRef = useRef<ComposerOverlay>(null);
  const commitPending = useRef(false);
  const scopeToken = useMemo(() => ({ scopeKey }), [scopeKey]);
  const currentScopeToken = useRef(scopeToken);
  if (state.scopeKey !== scopeKey) setState({ scopeKey, opened: null });
  const opened = state.scopeKey === scopeKey ? state.opened : null;
  useLayoutEffect(() => { currentScopeToken.current = scopeToken; openedRef.current = opened; }, [opened, scopeToken]);
  const setOpened = useCallback((value: ComposerOverlay) => {
    if (currentScopeToken.current !== scopeToken || (value && commitPending.current)) return;
    openedRef.current = value;
    setState({ scopeKey, opened: value });
  }, [scopeKey, scopeToken]);
  const closeIfCurrent = useCallback((value: ComposerOverlay) => {
    if (openedRef.current === value) setOpened(null);
  }, [setOpened]);
  const value = useMemo(() => ({ opened, openedRef, commitPending, providerId, setOpened, closeIfCurrent }), [opened, providerId, setOpened, closeIfCurrent]);
  return <ComposerOverlayContext.Provider value={value}>{children}</ComposerOverlayContext.Provider>;
}

export function useComposerOverlay(): ComposerOverlayState {
  const value = useContext(ComposerOverlayContext);
  if (!value) throw new Error("Composer overlays require MessageComposer");
  return value;
}

/** 退出动作只允许交给仍存活且未换代的目标，包括 A→B→A。 */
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
