import { Button } from "@mantine/core";
import { Info, LoaderCircle, RefreshCw } from "lucide-react";
import { useContext, useRef, useState } from "react";
import type { WireCommand } from "@pi-deck/protocol/session";
import type { ThinkingLevel } from "@/lib/pi-deck/types";
import { useI18n } from "@/lib/i18n";
import { matchCommands, NO_SLASH_COMMANDS, type CommandMatch, type ComposerCommand } from "@/lib/pwa/composer-slash-commands";
import type { OperationAction } from "@/lib/pwa/operation-feedback";
import { ComposerCommandIcon } from "./composer-command-icon";
import { ComposerPanelFrozenContext } from "./composer-inline-panel";
import { ComposerPanelItem } from "./composer-menu-state";
import "./operation-feedback.css";
import { SkillDetails } from "./skill-details";

export type ModelListStatus = "idle" | "loading" | "success" | "error";
export type ComposerCommandAction = OperationAction;
export const COMPOSER_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly ThinkingLevel[];

export type ComposerCommandMenuPanelProps = {
  isOnline: boolean;
  isWorking: boolean;
  pendingAction: ComposerCommandAction | null;
  commands?: readonly WireCommand[];
  matches?: CommandMatch[];
  truncated?: boolean;
  hideBuiltins?: boolean;
  showSessionNameCommand?: boolean;
  commandsStatus?: ModelListStatus;
  onRetryCommands?: () => void;
  prefix?: string;
  canInsert?: boolean;
  canInsertSkill?: boolean;
  selectedName?: string;
  onSelect?: (name: string) => void;
  onCompactSession: () => void;
  onReloadSession?: () => void;
};
export type ComposerCommandMenuProps = ComposerCommandMenuPanelProps;

function highlight(text: string, hit: CommandMatch["hit"], preview = false) {
  if (!hit) return text;
  const { start, end } = hit;
  // 窄屏也要看得到命中词；截取时按 Unicode 字符保留前文，不切断代理对。
  const before = text.slice(0, start);
  const lead = preview ? Array.from(before).slice(-2).join("") : before;
  return <>{lead.length < start ? "…" : null}{lead}<mark>{text.slice(start, end)}</mark>{text.slice(end)}</>;
}

export function commandMatches(t: ReturnType<typeof useI18n>["t"], prefix: string, { commands = NO_SLASH_COMMANDS, isOnline, hideBuiltins, showSessionNameCommand, onReloadSession }:
    Pick<ComposerCommandMenuPanelProps, "commands" | "isOnline" | "hideBuiltins" | "showSessionNameCommand" | "onReloadSession">) {
  const builtins: ComposerCommand[] = [];
  if (!hideBuiltins) {
    builtins.push({ name: "compact", source: "builtin", description: t.commands.compactContext });
    if (isOnline && onReloadSession) builtins.push({ name: "reload", source: "builtin", description: t.commands.reloadSession });
  }
  if (showSessionNameCommand) builtins.push({ name: "name", source: "builtin", description: t.chat.renameSession });
  return matchCommands(prefix, builtins, commands);
}

export function ComposerCommandMenuPanel(props: ComposerCommandMenuPanelProps) {
  const { isOnline, isWorking, pendingAction, truncated = false, commandsStatus = "success", onRetryCommands,
    prefix = "", canInsert = false, onSelect, onCompactSession, onReloadSession } = props;
  const { t } = useI18n();
  const c = t.commands;
  const disabled = !isOnline || pendingAction !== null || isWorking;
  const cannotInsert = !isOnline || !canInsert || !onSelect;
  const cannotInsertSkill = !isOnline || !(props.canInsertSkill ?? canInsert) || !onSelect;
  const loading = commandsStatus === "idle" || commandsStatus === "loading";
  const rows = props.matches ?? commandMatches(t, prefix, props);
  const opener = useRef<HTMLButtonElement | null>(null);
  const [detail, setDetail] = useState<string>();
  const [opened, setOpened] = useState(false);
  const frozen = useContext(ComposerPanelFrozenContext);
  const skill = detail === undefined ? undefined : rows.find(({ command }) => command.source === "skill" && command.name === detail);
  if (opened && !skill) setOpened(false);
  const close = () => setOpened(false);
  const finishDetail = () => {
    if (!frozen && opener.current?.isConnected) opener.current.focus({ preventScroll: true });
    opener.current = null;
    setDetail(undefined);
  };
  return <div className="pwa-command-menu-panel">
    {rows.map(({ command, label, hit }) => {
      const { name, source, description } = command;
      const run = source !== "builtin" ? undefined : name === "compact" ? onCompactSession : name === "reload" ? onReloadSession : undefined;
      const renameBlocked = name === "name" && (pendingAction === "session_reload" || pendingAction === "session_message_withdraw");
      return <div className="pwa-command-line" key={name}>
        <ComposerPanelItem className="pwa-command-row" disabled={run ? disabled : source === 'skill' ? cannotInsertSkill : cannotInsert || renameBlocked}
          aria-pressed={props.selectedName === name ? true : undefined}
          leftSection={<ComposerCommandIcon command={command} />}
          aria-label={source === "builtin" ? `/${name} ${description}` : `/${name}`}
          aria-description={source === "builtin" || !description ? c.kind[source] : `${c.kind[source]} · ${description}`}
          title={`/${name}`} onClick={run ?? (() => onSelect?.(name))}>
          <code>{highlight(label, hit?.field === "name" ? hit : undefined)}</code>
          {description && <small>{highlight(description, hit?.field === "description" ? hit : undefined, true)}</small>}
        </ComposerPanelItem>
        {source === "skill" && <ComposerPanelItem className="pwa-skill-info" aria-haspopup="dialog" aria-label={c.skillDetails(label)}
          onClick={event => { opener.current = event.currentTarget; event.currentTarget.focus({ preventScroll: true }); setDetail(name); setOpened(true); }}>
          <Info size={16} aria-hidden="true" />
        </ComposerPanelItem>}
      </div>;
    })}
    {loading && <p className="pwa-command-empty pwa-operation-list-status" role="status"><LoaderCircle className="pwa-spin" size={16} aria-hidden="true" />{c.loading}</p>}
    {commandsStatus === "error" && <><p className="pwa-command-empty" role="status">{c.loadError}</p><ComposerPanelItem className="pwa-command-row" leftSection={<RefreshCw size={16} />} disabled={!isOnline || !onRetryCommands} onClick={onRetryCommands}>{t.common.retry}</ComposerPanelItem></>}
    {commandsStatus === "success" && !rows.length && !truncated && <p className="pwa-command-empty" role="status">{prefix ? c.noMatches : c.empty}</p>}
    {truncated && <p className="pwa-command-empty">{c.truncated}</p>}
    <SkillDetails opened={opened && !!skill && !frozen} close={close} afterClose={finishDetail} command={skill?.command}
      description={highlight(skill?.command.description ?? c.noDescription, skill?.hit?.field === "description" ? skill.hit : undefined)}>
        <Button type="button" variant="default" onClick={close}>{t.common.cancel}</Button>
        <Button type="button" disabled={cannotInsertSkill} onClick={() => {
          if (!skill || frozen || !opened) return;
          opener.current = null;
          close();
          onSelect?.(skill.command.name);
        }}>{c.useSkill}</Button>
    </SkillDetails>
  </div>;
}

export function ComposerCommandMenu(props: ComposerCommandMenuProps) {
  return <ComposerCommandMenuPanel {...props} />;
}
