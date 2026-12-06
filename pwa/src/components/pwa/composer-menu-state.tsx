import type { Ref } from "react";
import { ActionIcon, Menu } from "@mantine/core";
import { Camera, Files, Plus } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useFloatingSafeMiddlewares } from "@/lib/ui/safe-area";
import { usePwaMenuTransition } from "./use-pwa-motion";

type ComposerAttachmentMenuProps = {
  disabled: boolean;
  opened: boolean;
  onChange: (opened: boolean) => void;
  onChooseFiles: () => void;
  onUseCamera: () => void;
  returnFocus?: boolean;
  triggerRef?: Ref<HTMLButtonElement>;
  withinPortal?: boolean;
  onExitTransitionEnd?: () => void;
};

export function ComposerAttachmentMenu({ disabled, opened, onChange, onChooseFiles, onUseCamera, returnFocus = true, triggerRef, withinPortal = true, onExitTransitionEnd }: ComposerAttachmentMenuProps) {
  const { t } = useI18n();
  const menuTransition = usePwaMenuTransition();
  const floatingMiddlewares = useFloatingSafeMiddlewares();
  return <Menu
    middlewares={floatingMiddlewares}
    closeOnEscape
    closeOnClickOutside
    floatingStrategy="fixed"
    onChange={onChange}
    opened={opened}
    portalProps={{ target: ".pwa-root" }}
    position="top-start"
    returnFocus={returnFocus}
    transitionProps={menuTransition}
    onExitTransitionEnd={onExitTransitionEnd}
    withinPortal={withinPortal}
    zIndex="var(--pwa-z-workspace-float)"
  >
    <Menu.Target>
      <ActionIcon ref={triggerRef} className="pwa-composer-icon" type="button" disabled={disabled} aria-label={t.attachments.add} title={t.attachments.add}><Plus size={20} /></ActionIcon>
    </Menu.Target>
    <Menu.Dropdown inert={!opened} className="pwa-composer-menu-panel pwa-menu-motion" style={{ bottom: "auto" }}>
      <Menu.Item leftSection={<Files size={16} />} onClick={onChooseFiles} disabled={disabled}>{t.attachments.choose}</Menu.Item>
      <Menu.Item leftSection={<Camera size={16} />} onClick={onUseCamera} disabled={disabled}>{t.composer.useCamera}</Menu.Item>
    </Menu.Dropdown>
  </Menu>;
}

export function hasValidPageFocus() {
  const activeElement = document.activeElement;
  return activeElement instanceof HTMLElement
    && activeElement !== document.body
    && activeElement !== document.documentElement
    && activeElement.isConnected
    // 正在关闭的 Dropdown 已被置为 inert，其内部残留焦点不应被当成有效页面焦点。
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
    // 未在退出过程中重开，且焦点已落到 body 或仍残留在关闭的菜单里时才回焦。
    if (isStillClosed() && !hasValidPageFocus()) originRef.current?.focus({ preventScroll: true });
  });
}
