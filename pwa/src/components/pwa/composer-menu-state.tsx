import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { Camera, Files } from "lucide-react";
import { useI18n } from "@/lib/i18n";

/** Disclosure 中的普通按钮，保留自然 Tab 顺序，不伪装成 ARIA 菜单。 */
export function ComposerPanelItem({ children, leftSection, rightSection, className = "", ...props }: ComponentPropsWithoutRef<"button"> & {
  leftSection?: ReactNode;
  rightSection?: ReactNode;
}) {
  return <button {...props} type="button" data-composer-panel-item="true" className={`pwa-composer-panel-item ${className}`}>
    {leftSection}{children}{rightSection}
  </button>;
}

export function ComposerAttachmentPanel({ disabled, onChooseFiles, onUseCamera }: {
  disabled: boolean;
  onChooseFiles: () => void;
  onUseCamera: () => void;
}) {
  const { t } = useI18n();
  return <div className="pwa-command-menu-panel">
    <ComposerPanelItem disabled={disabled} leftSection={<Files size={16} />} onClick={onChooseFiles}>{t.attachments.choose}</ComposerPanelItem>
    <ComposerPanelItem disabled={disabled} leftSection={<Camera size={16} />} onClick={onUseCamera}>{t.composer.useCamera}</ComposerPanelItem>
  </div>;
}

export function hasValidPageFocus() {
  const activeElement = document.activeElement;
  return activeElement instanceof HTMLElement
    && activeElement !== document.body
    && activeElement !== document.documentElement
    && activeElement.isConnected
    && activeElement.closest("[inert]") === null;
}

export function scheduleFocusReturn(
  frameRef: { current: number | null },
  originRef: { current: HTMLElement | null },
  isStillClosed: () => boolean,
) {
  if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
  frameRef.current = requestAnimationFrame(() => {
    frameRef.current = null;
    if (isStillClosed() && !hasValidPageFocus()) originRef.current?.focus({ preventScroll: true });
  });
}
