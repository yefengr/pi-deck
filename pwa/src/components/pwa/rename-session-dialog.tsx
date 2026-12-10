import { useI18n } from "@/lib/i18n";
import { normalizeSessionName } from "@/lib/pwa/session-name-action";
import { RenameDialog } from "./rename-pairing-dialog";

type Props = {
  initialName: string;
  focusOrigin: HTMLElement | null;
  onSave: (name: string) => Promise<void>;
  onClose: () => void;
};

export function RenameSessionDialog(props: Props) {
  const { t } = useI18n();
  return <RenameDialog {...props} title={t.chat.renameSession} label={t.chat.sessionName} description={t.chat.renameSessionDescription}
    saveFailed={t.chat.sessionRenameFailed} invalidName={t.chat.sessionNameInvalid} validate={(name) => normalizeSessionName(name) !== undefined}
    focusFallbackSelectors={[".pwa-session-sheet .pwa-navigation-close", ".pwa-session-trigger"]} />;
}
