import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useReaderHistory } from "./use-reader-history";
import { readerHasOverlay } from "./reader-shared";

type Handlers = { close: () => void; blocked: () => boolean };
type Session = {
  register: (value: Handlers | null) => void;
  registerPending: (value: Handlers | null) => void;
  history: ReturnType<typeof useReaderHistory>;
};
const ReaderSessionContext = createContext<Session | null>(null);

/** 一次打开只占一条历史。更换阅读项、改变窗口宽度都不重新压栈。 */
export function ReaderSession({ opened, historyKey, children }: { opened: boolean; historyKey: string; children: ReactNode }) {
  const [stateKey] = useState(historyKey);
  const handlers = useRef<Handlers | null>(null);
  const pending = useRef<Handlers | null>(null);
  const [earlyHistory, setEarlyHistory] = useState(false);
  if (opened && earlyHistory) setEarlyHistory(false);
  // 无壳等待也只使用本次 ReaderSession 的记录；owner 打开后自然接续同一条记录。
  const history = useReaderHistory({ opened: opened || earlyHistory, stateKey, marker: true,
    onClose: () => (pending.current ?? handlers.current)?.close(), ignorePop: () => (pending.current ?? handlers.current)?.blocked() ?? false });
  const register = (value: Handlers | null) => { handlers.current = value; };
  const registerPending = (value: Handlers | null) => {
    pending.current = value;
    if (value && !opened) setEarlyHistory(true);
  };
  return <ReaderSessionContext.Provider value={{ register, registerPending, history }}>{children}</ReaderSessionContext.Provider>;
}

/** 等待层比未打开的壳先拥有关闭入口，不另建历史记录。 */
export function usePendingReader(active: boolean, surface: HTMLDivElement | null, onClose: () => void) {
  const session = useContext(ReaderSessionContext);
  useLayoutEffect(() => {
    if (!active || !surface) return;
    const blocked = () => readerHasOverlay(surface);
    const close = () => { if (!blocked()) onClose(); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented || blocked()) return;
      event.preventDefault();
      onClose();
    };
    session?.registerPending({ close, blocked });
    document.addEventListener("keydown", escape);
    return () => {
      session?.registerPending(null);
      document.removeEventListener("keydown", escape);
    };
  }, [active, surface, onClose, session]);
}

/** 独立阅读器和叠加的灯箱自持返回记录；抽屉下的灯箱只忽略底层阅读器。 */
export function useReaderSurface(opened: boolean, stateKey: string, surface: HTMLElement | null, onClose: () => void, secondary: boolean) {
  const parent = useContext(ReaderSessionContext);
  const session = secondary ? null : parent;
  const blocked = () => readerHasOverlay(surface, secondary);
  const close = () => { if (!blocked()) onClose(); };
  const history = useReaderHistory({ opened: !session && opened, stateKey, marker: true, onClose: close, ignorePop: blocked });
  useLayoutEffect(() => {
    session?.register({ close, blocked });
    return () => session?.register(null);
  });
  return { ...(session?.history ?? history), close };
}
