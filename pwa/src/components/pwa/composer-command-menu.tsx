import { FileText, LoaderCircle, Minimize2, Pencil, Puzzle, RefreshCw, Sparkles } from "lucide-react";
import type { WireCommand } from "@pi-deck/protocol/session";
import type { ThinkingLevel } from "@/lib/pi-deck/types";
import { useI18n } from "@/lib/i18n";
import { NO_SLASH_COMMANDS, SESSION_NAME_COMMAND, SESSION_RELOAD_COMMAND } from "@/lib/pwa/composer-slash-commands";
import type { OperationAction } from "@/lib/pwa/operation-feedback";
import { ComposerPanelItem } from "./composer-menu-state";
import "./operation-feedback.css";

export type ModelListStatus = "idle" | "loading" | "success" | "error";
export type ComposerCommandAction = OperationAction;
export const COMPOSER_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly ThinkingLevel[];

export type ComposerCommandMenuPanelProps = {
  isOnline: boolean;
  isWorking: boolean;
  pendingAction: ComposerCommandAction | null;
  commands?: readonly WireCommand[];
  truncated?: boolean;
  hideBuiltins?: boolean;
  showSessionNameCommand?: boolean;
  commandsStatus?: ModelListStatus;
  onRetryCommands?: () => void;
  prefix?: string;
  canInsert?: boolean;
  onSelect?: (name: string) => void;
  onCompactSession: () => void;
  onReloadSession?: () => void;
};
export type ComposerCommandMenuProps = ComposerCommandMenuPanelProps;

export function ComposerCommandMenuPanel({
  isOnline, isWorking, pendingAction, commands = NO_SLASH_COMMANDS, truncated = false, hideBuiltins = false, showSessionNameCommand = false,
  commandsStatus = "success", onRetryCommands, prefix = "", canInsert = false, onSelect, onCompactSession, onReloadSession,
}: ComposerCommandMenuPanelProps) {
  const { t } = useI18n();
  const c = t.commands;
  const disabled = !isOnline || pendingAction !== null || isWorking;
  const match = prefix.toLowerCase();
  const showCompact = !hideBuiltins && "compact".startsWith(match);
  const showName = showSessionNameCommand && SESSION_NAME_COMMAND.startsWith(match);
  const showReload = !hideBuiltins && isOnline && onReloadSession && SESSION_RELOAD_COMMAND.startsWith(match);
  const loading = commandsStatus === "idle" || commandsStatus === "loading";
  const matching = commands.filter(({ name }) => name !== SESSION_NAME_COMMAND && name !== SESSION_RELOAD_COMMAND && name.toLowerCase().startsWith(match));
  const groups = [
    { label: c.skills, items: matching.filter(({ source }) => source === "skill"), Icon: Sparkles },
    { label: c.promptTemplates, items: matching.filter(({ source }) => source === "prompt"), Icon: FileText },
    { label: c.extensions, items: matching.filter(({ source }) => source === "extension"), Icon: Puzzle },
  ];
  return <div className="pwa-command-menu-panel">
    {showCompact || showName || showReload ? <div role="group" aria-label={c.builtIn}>
      <div className="pwa-command-menu-heading">{c.builtIn}</div>
      {showCompact ? <ComposerPanelItem className="pwa-command-row" disabled={disabled} leftSection={<Minimize2 size={16} />} onClick={onCompactSession}>
        <span className="pwa-command-copy"><code>/compact</code><small>{c.compactContext}</small></span>
      </ComposerPanelItem> : null}
      {showReload ? <ComposerPanelItem className="pwa-command-row" disabled={disabled} leftSection={<RefreshCw size={16} />} onClick={onReloadSession}>
        <span className="pwa-command-copy"><code>/{SESSION_RELOAD_COMMAND}</code><small>{c.reloadSession}</small></span>
      </ComposerPanelItem> : null}
      {showName ? <ComposerPanelItem className="pwa-command-row" disabled={!isOnline || pendingAction === "session_reload" || pendingAction === "session_message_withdraw" || !canInsert || !onSelect} leftSection={<Pencil size={16} />} onClick={() => onSelect?.(SESSION_NAME_COMMAND)}>
        <span className="pwa-command-copy"><code>/name</code><small>{t.chat.renameSession}</small></span>
      </ComposerPanelItem> : null}
    </div> : null}
    {groups.map(({ label, items, Icon }) => items.length ? <div key={label} role="group" aria-label={label}>
      <div className="pwa-command-menu-heading">{label}</div>
      {items.map(({ name }) => <ComposerPanelItem key={name} className="pwa-command-row" disabled={!isOnline || !canInsert || !onSelect} leftSection={<Icon size={16} />} onClick={() => onSelect?.(name)}>
        <span className="pwa-command-copy"><code title={`/${name}`}>/{name}</code></span>
      </ComposerPanelItem>)}
    </div> : null)}
    {loading ? <p className="pwa-command-empty pwa-operation-list-status" role="status"><LoaderCircle className="pwa-spin" size={16} aria-hidden="true" />{c.loading}</p> : null}
    {commandsStatus === "error" ? <><p className="pwa-command-empty" role="status">{c.loadError}</p><ComposerPanelItem className="pwa-command-row" leftSection={<RefreshCw size={16} />} disabled={!isOnline || !onRetryCommands} onClick={onRetryCommands}>{t.common.retry}</ComposerPanelItem></> : null}
    {commandsStatus === "success" && !showCompact && !showName && !showReload && groups.every(({ items }) => !items.length) ? <p className="pwa-command-empty" role="status">{prefix ? c.noMatches : c.empty}</p> : null}
    {truncated ? <p className="pwa-command-empty">{c.truncated}</p> : null}
  </div>;
}

export function ComposerCommandMenu(props: ComposerCommandMenuProps) {
  return <ComposerCommandMenuPanel {...props} />;
}
