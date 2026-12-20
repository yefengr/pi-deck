import { useState } from "react";
import { Button, Group, Modal, Stack, Text } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { MOBILE_LAYOUT_QUERY } from "@/lib/ui/viewport-queries";
import { localizeFeedback } from "@/lib/pwa/feedback-messages";
import { useI18n, type Messages } from "@/lib/i18n";
import { PWA_CONFIRM_DIALOG_SIZE } from "@/lib/ui/pi-deck-theme";

export type ConfirmActionDialogAction =
  | { kind: "remove-pairing"; label: string }
  | { kind: "clear-local-data" }
  | { kind: "reset-settings" }
  | { kind: "leave-attachments"; uploads?: boolean; files?: boolean }
  | { kind: "withdraw-message"; running: boolean };

type ConfirmActionDialogProps = {
  action: ConfirmActionDialogAction | null;
  pending: boolean;
  error?: string | null;
  onConfirm: () => void;
  onClose: () => void;
  onExitTransitionEnd?: () => void;
  withinPortal?: boolean;
  fetchingFiles?: boolean;
};

type DialogCopy = {
  title: string;
  description: string;
  confirmLabel: string;
  pendingLabel: string;
  destructive: boolean;
};

function dialogCopy(action: ConfirmActionDialogAction, t: Messages["confirm"], attachments: Messages["attachments"], files: Messages["files"]): DialogCopy {
  switch (action.kind) {
    case "withdraw-message":
      return {
        title: t.withdrawTitle,
        description: action.running ? `${t.withdrawBody} ${t.withdrawRunning}` : t.withdrawBody,
        confirmLabel: t.withdrawConfirm, pendingLabel: t.withdrawConfirm, destructive: false,
      };
    case "leave-attachments":
      if (action.files) return {
        title: action.uploads ? files.mixedLeaveTitle : files.leaveTitle,
        description: action.uploads ? files.mixedLeaveBody : files.leaveBody,
        confirmLabel: files.leaveConfirm, pendingLabel: files.leaveConfirm, destructive: false,
      };
      return { title: attachments.leaveTitle, description: attachments.leaveBody, confirmLabel: attachments.leaveConfirm, pendingLabel: attachments.leaveConfirm, destructive: false };
    case "remove-pairing":
      return {
        title: t.removeTitle(action.label),
        description: t.removeBody,
        confirmLabel: t.removeConfirm,
        pendingLabel: t.removePending,
        destructive: true,
      };
    case "reset-settings":
      return {
        title: t.resetSettingsTitle,
        description: t.resetSettingsBody,
        confirmLabel: t.resetSettingsConfirm,
        pendingLabel: t.resetSettingsConfirm,
        destructive: false,
      };
    case "clear-local-data":
      return {
        title: t.clearTitle,
        description: t.clearBody,
        confirmLabel: t.clearConfirm,
        pendingLabel: t.clearPending,
        destructive: true,
      };
  }
}

export function ConfirmActionDialog({ action, pending, error, onConfirm, onClose, onExitTransitionEnd, withinPortal = true, fetchingFiles = false }: ConfirmActionDialogProps) {
  const { t, locale } = useI18n();
  const running = action?.kind === "withdraw-message" ? action.running : null;
  const [lastWithdrawRunning, setLastWithdrawRunning] = useState(running);
  if (action && running !== lastWithdrawRunning) setLastWithdrawRunning(running);
  // 退出过渡中仍显示已确认的操作，不在遮罩消失前换成清理数据文案。
  const visibleAction = action ?? (lastWithdrawRunning === null ? { kind: "clear-local-data" } : { kind: "withdraw-message", running: lastWithdrawRunning });
  const copy = dialogCopy(visibleAction, t.confirm, t.attachments, t.files);
  // 危险确认是确认弹窗的最后一步，使用实心错误色；其余确认为主操作。
  const confirmButtonProps = copy.destructive ? { variant: "filled" as const, className: "pwa-danger-confirm" } : {};
  // 移动端按钮纵向排列：确认在上、取消在最下（靠近拇指的位置放安全选项）；DOM 顺序随之调整，使 Tab 与读屏顺序和视觉一致。
  const mobile = useMediaQuery(MOBILE_LAYOUT_QUERY) ?? false;
  const titleId = "pwa-confirm-action-title";
  const descriptionId = "pwa-confirm-action-description";

  const cancelButton = <Button key="cancel" variant="default" type="button" onClick={onClose} disabled={pending}>{visibleAction.kind === "leave-attachments" ? visibleAction.files ? t.files.leaveCancel : t.attachments.leaveCancel : t.common.cancel}</Button>;
  const confirmButton = <Button key="confirm" {...confirmButtonProps} type="button" onClick={onConfirm} disabled={pending}>{pending ? copy.pendingLabel : copy.confirmLabel}</Button>;

  return <Modal
    opened={action !== null}
    onClose={onClose}
    title={<span id={titleId} className="pwa-confirm-title">{copy.title}</span>}
    aria-labelledby={titleId}
    aria-describedby={descriptionId}
    centered
    size={PWA_CONFIRM_DIALOG_SIZE}
    withinPortal={withinPortal}
    portalProps={{ target: ".pwa-root" }}
    zIndex="var(--pwa-z-modal-top)"
    trapFocus
    returnFocus={visibleAction.kind !== "withdraw-message" || !onExitTransitionEnd}
    onExitTransitionEnd={onExitTransitionEnd}
    closeOnClickOutside={!pending}
    closeOnEscape={!pending}
    closeButtonProps={{ disabled: pending, "aria-label": t.confirm.close, title: t.confirm.close }}
    classNames={{ content: "pwa-confirm-dialog", header: "pwa-confirm-head", close: "pwa-icon-button" }}
    styles={{ body: { padding: 0 } }}
  >
    <Stack gap={0}>
      <Text component="p" id={descriptionId} className="pwa-confirm-description">{copy.description}{fetchingFiles && visibleAction.kind !== "leave-attachments" && visibleAction.kind !== "reset-settings" ? ` ${t.files.cancelFetching}` : ""}</Text>
      {error ? <Text component="p" className="pwa-confirm-error" role="alert">{localizeFeedback(error, locale)}</Text> : null}
      <Group className="pwa-confirm-actions" justify="flex-end" gap="xs">
        {mobile ? confirmButton : cancelButton}
        {mobile ? cancelButton : confirmButton}
      </Group>
    </Stack>
  </Modal>;
}
