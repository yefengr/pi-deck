import type { ComponentPropsWithoutRef, ReactNode } from "react";

/** Disclosure 中的普通按钮，保留自然 Tab 顺序，不伪装成 ARIA 菜单。 */
export function ComposerPanelItem({ children, leftSection, rightSection, className = "", ...props }: ComponentPropsWithoutRef<"button"> & {
  leftSection?: ReactNode;
  rightSection?: ReactNode;
}) {
  return <button {...props} type="button" data-composer-panel-item="true" className={`pwa-composer-panel-item ${className}`}>
    {leftSection}{children}{rightSection}
  </button>;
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
