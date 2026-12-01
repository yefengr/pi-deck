import { useState, type FormEvent } from "react";
import { Button, Group, Text, TextInput } from "@mantine/core";
import type { WireModel } from "@/lib/pi-deck/types";
import { useI18n } from "@/lib/i18n";

export type PingState = "idle" | "pending" | "success" | "error";
type MinimalSessionControlsProps = {
  online: boolean;
  currentModel: WireModel | null;
  modelPending: "pending" | "accepted" | "unknown" | null;
  modelFeedback: string | null;
  pingState: PingState;
  onSetModel: (provider: string, modelId: string) => boolean;
  onPing: () => void;
};

/** 不猜测模型目录：用户提供标识，只有 Host 回执能确认实际配置。 */
export function MinimalSessionControls({ online, currentModel, modelPending, modelFeedback, pingState, onSetModel, onPing }: MinimalSessionControlsProps) {
  const { t: { minimalSession: copy } } = useI18n();
  const [provider, setProvider] = useState("");
  const [modelId, setModelId] = useState("");
  const [sendFailed, setSendFailed] = useState(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!online || modelPending || !provider.trim() || !modelId.trim()) return;
    setSendFailed(!onSetModel(provider.trim(), modelId.trim()));
  };
  const feedback = sendFailed ? copy.sendFailed
    : modelFeedback ?? (modelPending === "unknown" ? copy.unknown
      : modelPending ? copy.waiting : currentModel ? copy.current(currentModel.provider, currentModel.id) : copy.noModel);
  return <section className="pwa-card pwa-minimal-session-controls" aria-label={copy.title}>
    <Text size="xs" c="dimmed">{copy.notice}</Text>
    <form onSubmit={submit} aria-label={copy.form}>
      <Group align="end" gap="xs" wrap="wrap" mt="xs">
        <TextInput label="Provider" placeholder="provider" value={provider} onChange={(event) => { setProvider(event.currentTarget.value); setSendFailed(false); }} disabled={!online || modelPending !== null} style={{ flex: "1 1 140px", minWidth: 0 }} />
        <TextInput label="Model ID" placeholder="model_id" value={modelId} onChange={(event) => { setModelId(event.currentTarget.value); setSendFailed(false); }} disabled={!online || modelPending !== null} style={{ flex: "1 1 140px", minWidth: 0 }} />
        <Button variant="default" size="compact-sm" type="submit" disabled={!online || modelPending !== null || !provider.trim() || !modelId.trim()}>{copy.setModel}</Button>
        <Button variant="default" size="compact-sm" type="button" disabled={!online || pingState === "pending"} onClick={onPing}>{copy.ping}</Button>
      </Group>
    </form>
    <Text size="xs" mt="xs" role="status">{feedback}</Text>
    {pingState !== "idle" ? <Text size="xs" role="status">{pingState === "pending" ? copy.pingWaiting : pingState === "success" ? copy.pingSuccess : copy.pingFailed}</Text> : null}
  </section>;
}
