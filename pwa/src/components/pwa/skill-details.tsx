import { Modal } from "@mantine/core";
import { useId, type ReactNode } from "react";
import { useI18n } from "@/lib/i18n";
import "./composer-command-menu.css";

export function SkillDetails({ opened, close, afterClose, name, description, children }: {
  opened: boolean; close: () => void; afterClose?: () => void;
  name?: string; description?: ReactNode; children: ReactNode;
}) {
  const { t } = useI18n();
  const titleId = useId();
  return <Modal opened={opened} onClose={close} onExitTransitionEnd={afterClose}
    centered withinPortal trapFocus returnFocus={!afterClose} lockScroll portalProps={{ target: ".pwa-root" }} zIndex="var(--pwa-z-modal-top)"
    title={<span id={titleId} className="pwa-confirm-title">{name}</span>} aria-labelledby={titleId}
    closeButtonProps={{ "aria-label": t.common.close }} classNames={{ root: "pwa-skill-modal", content: "pwa-confirm-dialog", header: "pwa-confirm-head", close: "pwa-icon-button" }}
    styles={{ body: { padding: 0 } }}>
    <div className="pwa-skill-description">{description ?? t.commands.noDescription}</div>
    <div className="pwa-skill-actions">{children}</div>
  </Modal>;
}
