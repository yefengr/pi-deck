import { useState, type FormEvent } from "react";
import { Button, TextInput } from "@mantine/core";
import type { WireModel } from "@/lib/pi-deck/types";
import { useI18n } from "@/lib/i18n";
import "./minimal-session-controls.css";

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
  const modelDisabled = !online || modelPending !== null;
  return <div className="pwa-minimal-session-layout">
    <section className="pwa-card pwa-minimal-session-controls" aria-label={copy.title}>
      <p>{copy.notice}</p>
      <form className="pwa-minimal-session-form" onSubmit={submit} aria-label={copy.form}>
        <TextInput className="pwa-minimal-session-field" label="Provider" placeholder="provider" value={provider} onChange={(event) => { setProvider(event.currentTarget.value); setSendFailed(false); }} disabled={modelDisabled} />
        <TextInput className="pwa-minimal-session-field" label="Model ID" placeholder="model_id" value={modelId} onChange={(event) => { setModelId(event.currentTarget.value); setSendFailed(false); }} disabled={modelDisabled} />
        <div className="pwa-minimal-session-actions">
          <Button variant="default" type="submit" disabled={modelDisabled || !provider.trim() || !modelId.trim()}>{copy.setModel}</Button>
          <Button variant="default" type="button" disabled={!online || pingState === "pending"} onClick={onPing}>{copy.ping}</Button>
        </div>
      </form>
      <p role="status">{feedback}</p>
      {pingState !== "idle" ? <p role="status">{pingState === "pending" ? copy.pingWaiting : pingState === "success" ? copy.pingSuccess : copy.pingFailed}</p> : null}
    </section>
  </div>;
}
