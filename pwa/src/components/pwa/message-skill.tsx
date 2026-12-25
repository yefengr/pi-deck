import { Button } from "@mantine/core";
import { createContext, useContext, useRef, useState } from "react";
import { commandNameSchema, type WireCommand } from "@pi-deck/protocol/session";
import type { TimelineEvent } from "@/lib/pi-deck/protocol-v2/schema";
import { useI18n } from "@/lib/i18n";
import { matchesLocalCommand, type LocalCommand } from "@/lib/pwa/pending-command";
import { ComposerCommandIcon } from "./composer-command-icon";
import { CopyButton } from "./copy-button";
import { SkillDetails } from "./skill-details";

// 在线目录仅提供可用的详情，不用它判断历史事件的来源。
export const MessageCommandCatalog = createContext<readonly WireCommand[] | undefined>(undefined);

type UserEvent = Extract<TimelineEvent, { kind: "user" }>;
type SkillReference = { name: string; remainder: string; copy?: string };
type PendingReference = { command: LocalCommand; remainder: string };

export function messageSkill(event: UserEvent | null, caption?: string): SkillReference | undefined {
  if (!event?.skill_ref || event.origin !== "pwa") return;
  const first = event.blocks[0];
  if (first?.type !== "text") return;
  const text = caption ?? first.text;
  const match = /^\/skill:([a-z0-9-]+)(?= |\n|$)/.exec(text);
  if (!match || !commandNameSchema.safeParse(match[0].slice(1)).success) return;
  const [prefix, name] = match;
  const remainder = text.slice(prefix.length);
  if (caption !== undefined && (remainder.startsWith("\n") || first.text.split(/[ \n]/, 1)[0] !== prefix)) return;
  // 附件元数据可能落在下一页。降级块的换行后可能是文件名，只供原样阅读与选择。
  const ambiguous = caption === undefined && (text.includes("\n") || event.blocks.length > 1);
  return { name, remainder, copy: ambiguous ? undefined : text };
}

export function messagePendingCommand(text: string, command?: LocalCommand): PendingReference | undefined {
  if (matchesLocalCommand(text, command)) return { command, remainder: text.slice(command.name.length + 1) };
}

function MessageCommandLabel({ command }: { command: LocalCommand }) {
  const name = command.source === "skill" ? command.name.slice("skill:".length) : `/${command.name}`;
  return <><ComposerCommandIcon command={command} /><span>{name}</span></>;
}

export function MessageSkill({ reference }: { reference: SkillReference | PendingReference }) {
  if ("command" in reference) return <><span className="pwa-message-command" title={`/${reference.command.name}`}>
    <MessageCommandLabel command={reference.command} />
  </span>{reference.remainder}</>;
  return <FormalSkill reference={reference} />;
}

function FormalSkill({ reference: { name, remainder, copy } }: { reference: SkillReference }) {
  const { t } = useI18n();
  const catalog = useContext(MessageCommandCatalog);
  const [opened, setOpened] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const command = { source: "skill", name: `skill:${name}` } as const;
  const detail = catalog?.find(item => item.source === "skill" && item.name === command.name);
  const close = () => setOpened(false);
  return <><button ref={opener} type="button" className="pwa-message-command pwa-message-skill" aria-label={t.commands.skillDetails(name)}
    title={`/${command.name}`} aria-haspopup="dialog" onClick={() => setOpened(true)}>
    <MessageCommandLabel command={command} />
  </button>{remainder}<SkillDetails name={name} opened={opened} close={close} description={detail?.description}
    afterClose={() => opener.current?.focus({ preventScroll: true })}>
    <Button type="button" variant="default" onClick={close}>{t.common.close}</Button>
    {copy && <CopyButton text={copy} feedback="button" label={t.commands.copyInvocation} />}
  </SkillDetails></>;
}
