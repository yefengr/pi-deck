import { ActionIcon, Textarea, UnstyledButton } from "@mantine/core";
import { ArrowUp, Plus, Slash } from "lucide-react";
import type { ThinkingLevel } from "@/lib/pi-deck/types";
import { useI18n } from "@/lib/i18n";
import { ComposerHint } from "./composer-hint";

type ReadOnlyComposerProps = {
  notice: string;
  /** 该 Pi 最后已知的模型；本地没有记录时不显示模型标签。 */
  modelName: string | null;
  thinking: ThinkingLevel | null;
  displayChannel?: string;
};

/** 只读历史与已退出 Pi 的输入区：与在线输入框同一结构和样式，卡片内提示行说明不能发送的原因。 */
export function ReadOnlyComposer({ notice, modelName, thinking, displayChannel }: ReadOnlyComposerProps) {
  const { t } = useI18n();
  const modelLabel = modelName ? t.commands.modelChipLabel(modelName, thinking, displayChannel) : null;
  return (
    <div className="pwa-composer">
      <div className="pwa-composer-card">
        {/* 与在线输入框同一外观，只换卡片内提示行（ADR-20261105）。 */}
        <ComposerHint hint={{ text: notice, tone: "neutral", busy: false }} instant />
        <Textarea className="pwa-textarea" classNames={{ root: "pwa-composer-textarea", input: "pwa-composer-input" }} resize="none" value="" placeholder={t.composer.readOnlyPlaceholder} aria-label={t.composer.readOnlyPlaceholder} disabled rows={1} />
        <div className="pwa-composer-footer">
          <div className="pwa-composer-tools">
            <div className="pwa-composer-menu"><ActionIcon className="pwa-composer-icon" type="button" disabled aria-label={t.attachments.add} title={t.attachments.add}><Plus size={20} /></ActionIcon></div>
            <div className="pwa-composer-command"><ActionIcon className="pwa-composer-icon" type="button" disabled aria-label={t.commands.piCommands} title={t.commands.piCommands}><Slash size={20} /></ActionIcon></div>
          </div>
          <div className="pwa-composer-actions">
            {modelName && modelLabel ? <UnstyledButton className="pwa-composer-model" disabled aria-label={modelLabel} title={modelLabel}>
              <span className="pwa-composer-model-name">{modelName}</span>
              {thinking !== null ? <span className="pwa-composer-model-thinking" aria-hidden="true"> · {thinking}</span> : null}
            </UnstyledButton> : null}
            <ActionIcon className="pwa-composer-send" variant="filled" type="button" disabled aria-label={t.composer.send} title={t.composer.send}><ArrowUp size={20} /></ActionIcon>
          </div>
        </div>
      </div>
    </div>
  );
}
