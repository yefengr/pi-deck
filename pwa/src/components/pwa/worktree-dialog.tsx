import { Button, Modal } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { useId, type ReactNode } from "react";
import { useI18n } from "@/lib/i18n";
import { PWA_CONFIRM_DIALOG_SIZE } from "@/lib/ui/pi-deck-theme";
import { MOBILE_LAYOUT_QUERY } from "@/lib/ui/viewport-queries";

type DialogProps = {
  opened: boolean;
  title: string;
  children: ReactNode;
  confirm: string;
  destructive?: boolean;
  pending: boolean;
  disabled: boolean;
  onSubmit: () => void;
  onClose: () => void;
  onExited: () => void;
};

export function WorktreeDialog({ opened, title, children, confirm, destructive, pending, disabled, onSubmit, onClose, onExited }: DialogProps) {
  const { t } = useI18n();
  const mobile = useMediaQuery(MOBILE_LAYOUT_QUERY);
  const titleId = useId();
  const cancel = <Button key="cancel" type="button" variant="default" data-autofocus={destructive || undefined} onClick={onClose} disabled={pending}>{t.common.cancel}</Button>;
  const submit = <Button key="confirm" type="submit" className={destructive ? "pwa-danger-confirm" : undefined} loading={pending} disabled={pending || disabled || !opened}>{confirm}</Button>;
  return <Modal
    opened={opened} centered withinPortal trapFocus returnFocus lockScroll
    size={destructive ? PWA_CONFIRM_DIALOG_SIZE : undefined}
    portalProps={{ target: ".pwa-root" }} zIndex="var(--pwa-z-modal-top)"
    title={<span id={titleId} className="pwa-confirm-title">{title}</span>} aria-labelledby={titleId}
    onClose={onClose} onExitTransitionEnd={onExited}
    closeOnClickOutside={!pending} closeOnEscape={!pending}
    closeButtonProps={{ disabled: pending, "aria-label": t.confirm.close, title: t.confirm.close }}
    classNames={{ content: "pwa-confirm-dialog", header: "pwa-confirm-head", close: "pwa-icon-button" }}
    styles={{ body: { padding: 0 } }}
  >
    <form onSubmit={(event) => {
      // 选择器挂在输入表单中；Portal 的合成 submit 不能触发首发。
      event.preventDefault();
      event.stopPropagation();
      if (opened && !pending && !disabled) onSubmit();
    }}>
      <div className="pwa-worktree-fields">{children}</div>
      <div className="pwa-confirm-actions">{mobile ? submit : cancel}{mobile ? cancel : submit}</div>
    </form>
  </Modal>;
}
