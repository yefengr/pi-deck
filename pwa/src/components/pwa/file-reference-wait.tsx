import { createContext, useCallback, useContext, useEffectEvent, useId, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Button, FocusTrap } from "@mantine/core";
import { LoaderCircle } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { readerHasOverlay } from "./reader-shared";
import { usePendingReader } from "./reader-session";
import "./file-reference-wait.css";

export const FileReferenceWaitContext = createContext<{ blocked: boolean; setWaiting: (waiting: boolean) => void } | null>(null);

/** 原位等首份元数据；挂载真实壳后再给它一帧，从关闭态正常进入。 */
export function useFileReferenceWait({ mobile, showShell, opened, source, onDismissPending }: {
  mobile: boolean;
  showShell: boolean;
  opened: boolean;
  source?: HTMLButtonElement;
  onDismissPending?: () => void;
}) {
  const { t } = useI18n();
  const statusId = useId();
  const workspace = useContext(FileReferenceWaitContext);
  const [shellMounted, setShellMounted] = useState(() => !mobile || showShell || !onDismissPending);
  const [shellStarted, setShellStarted] = useState(() => !mobile || !onDismissPending);
  const [surface, setSurface] = useState<HTMLDivElement | null>(null);
  const [showCancel] = useState(() => !showShell);
  if (!shellMounted && (!mobile || showShell)) setShellMounted(true);
  const pending = !shellStarted && !!onDismissPending;
  const dismiss = useCallback(() => {
    // 不让等待层的焦点被误判为用户已移到另一个对话框。
    if (document.activeElement instanceof HTMLElement && surface?.contains(document.activeElement)) document.activeElement.blur();
    onDismissPending?.();
  }, [onDismissPending, surface]);
  const blocked = workspace?.blocked === true;
  const setWaiting = workspace?.setWaiting;
  usePendingReader(pending, surface, dismiss);
  useLayoutEffect(() => {
    if (!pending) return;
    setWaiting?.(true);
    return () => setWaiting?.(false);
  }, [pending, setWaiting]);
  useLayoutEffect(() => {
    if (!pending || shellMounted || !source) return;
    source.setAttribute("data-reference-waiting", "");
    source.setAttribute("aria-busy", "true");
    return () => {
      source.removeAttribute("data-reference-waiting");
      source.removeAttribute("aria-busy");
    };
  }, [pending, shellMounted, source]);
  const dismissInvalid = useEffectEvent(dismiss);
  // 同一正文块重投影可能替换按钮而不更换 source 引用，不能等 Portal 的 ref 就绪才检查。
  useLayoutEffect(() => {
    if (pending && (blocked || !source?.isConnected || !source.closest(".pwa-root"))) dismissInvalid();
  });
  const tryEnter = useEffectEvent(() => {
    if (blocked || !source?.isConnected || readerHasOverlay(surface)) dismiss();
    else setShellStarted(true);
  });
  useLayoutEffect(() => {
    if (!pending || blocked || !shellMounted || !opened || !surface) return;
    const frame = requestAnimationFrame(() => tryEnter());
    return () => cancelAnimationFrame(frame);
  }, [pending, blocked, shellMounted, opened, surface]);

  const root = pending ? source?.closest(".pwa-root") : null;
  const layer = root ? createPortal(<div className="pwa-reference-wait" ref={setSurface} data-pwa-reader-overlay data-reference-wait-visible={showCancel || undefined}
    role={showCancel ? "dialog" : undefined} aria-modal={showCancel || undefined} aria-labelledby={showCancel ? statusId : undefined}>
    {showCancel ? <FocusTrap>
      <div className="pwa-reference-wait-controls">
        <span id={statusId}><LoaderCircle className="pwa-spin" size={16} aria-hidden="true" />{t.files.fetching}</span>
        <Button variant="default" data-autofocus onClick={dismiss}>{t.common.cancel}</Button>
      </div>
    </FocusTrap> : null}
  </div>, root) : null;
  return { shellMounted, shellOpened: shellStarted && opened, layer };
}
