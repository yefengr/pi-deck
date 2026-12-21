import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useReaderHistory } from "./use-reader-history";
import { readerHasOverlay } from "./reader-shared";

type Handlers = { close: () => void; blocked: () => boolean };
type Session = { register: (value: Handlers | null) => void; history: ReturnType<typeof useReaderHistory> };
const ReaderSessionContext = createContext<Session | null>(null);

/** 一次打开只占一条历史。更换阅读项、改变窗口宽度都不重新压栈。 */
export function ReaderSession({ opened, historyKey, children }: { opened: boolean; historyKey: string; children: ReactNode }) {
  const [stateKey] = useState(historyKey);
  const handlers = useRef<Handlers | null>(null);
  const history = useReaderHistory({ opened, stateKey, marker: true,
    onClose: () => handlers.current?.close(), ignorePop: () => handlers.current?.blocked() ?? false });
  const register = (value: Handlers | null) => { handlers.current = value; };
  return <ReaderSessionContext.Provider value={{ register, history }}>{children}</ReaderSessionContext.Provider>;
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
