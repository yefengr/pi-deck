import { Modal } from "@mantine/core";
import { useId, type ReactNode } from "react";
import { useI18n } from "@/lib/i18n";
import { commandLabel, type ComposerCommand } from "@/lib/pwa/composer-slash-commands";
import { ComposerCommandIcon } from "./composer-command-icon";
import "./composer-command-menu.css";

export function SkillDetails({ opened, close, afterClose, command, description, children }: {
  opened: boolean; close: () => void; afterClose?: () => void;
  command?: ComposerCommand; description?: ReactNode; children: ReactNode;
}) {
  const { t } = useI18n();
  const titleId = useId();
  return <Modal opened={opened} onClose={close} onExitTransitionEnd={afterClose}
    centered withinPortal trapFocus returnFocus={!afterClose} lockScroll portalProps={{ target: ".pwa-root" }} zIndex="var(--pwa-z-modal-top)"
    title={<span id={titleId} className="pwa-confirm-title">
      {command && <><ComposerCommandIcon command={command} /><span>{commandLabel(command)}</span></>}
    </span>} aria-labelledby={titleId}
    closeButtonProps={{ "aria-label": t.common.close }} classNames={{ root: "pwa-skill-modal", content: "pwa-confirm-dialog", header: "pwa-confirm-head", close: "pwa-icon-button" }}
    styles={{ body: { padding: 0 } }}>
    <div className="pwa-skill-description">{description ?? t.commands.noDescription}</div>
    <div className="pwa-skill-actions">{children}</div>
  </Modal>;
}
