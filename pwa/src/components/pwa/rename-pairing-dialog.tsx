import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Group, Modal, Stack, Text, TextInput } from "@mantine/core";
import type { PwaDeviceRecord } from "@/lib/pwa/db";
import { displayDevice } from "@/components/pwa/workspace-view";
import { useI18n } from "@/lib/i18n";

type RenamePairingDialogProps = {
  device: PwaDeviceRecord;
  onSave: (nickname: string) => Promise<void>;
  onClose: () => void;
  focusOrigin?: HTMLElement | null;
  focusFallbackSelectors?: readonly string[];
};

function suggestedName(device: PwaDeviceRecord): string {
  return device.nickname || device.hostname || "";
}

export function RenamePairingDialog({ device, ...props }: RenamePairingDialogProps) {
  const { t } = useI18n();
  return <RenameDialog {...props} initialName={suggestedName(device)} title={t.rename.title} label={t.rename.label} maxLength={80}
    description={<>{t.rename.descriptionBefore}<Text component="strong">{displayDevice(device)}</Text>{t.rename.descriptionAfter}</>} saveFailed={t.rename.saveFailed} />;
}

type RenameDialogProps = Omit<RenamePairingDialogProps, "device"> & {
  initialName: string;
  title: string;
  description: ReactNode;
  label: string;
  saveFailed: string;
  invalidName?: string;
  maxLength?: number;
  validate?: (value: string) => boolean;
};

export function RenameDialog({ initialName, title, description, label, saveFailed, maxLength, validate, invalidName, onSave, onClose, focusOrigin = null, focusFallbackSelectors = [] }: RenameDialogProps) {
  const [value, setValue] = useState(initialName);
  const [saving, setSaving] = useState(false);
  const { t } = useI18n();
  const [saveError, setSaveError] = useState(false);
  const savingRef = useRef(false);
  const mountedRef = useRef(false);
  const focusOriginRef = useRef<HTMLElement | null>(focusOrigin);
  const focusOriginCapturedRef = useRef(focusOrigin !== null);
  const focusFallbackSelectorsRef = useRef(focusFallbackSelectors);

  useEffect(() => {
    mountedRef.current = true;
    if (!focusOriginCapturedRef.current) {
      focusOriginCapturedRef.current = true;
      const activeElement = document.activeElement;
      focusOriginRef.current = activeElement instanceof HTMLElement && activeElement !== document.body && activeElement !== document.documentElement
        ? activeElement
        : null;
    }
    const input = document.getElementById("pwa-rename-input") as HTMLInputElement | null;
    input?.focus();
    input?.select();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const restoreFocusAndClose = () => {
    if (savingRef.current) return;
    const candidates = [
      focusOriginRef.current,
      ...focusFallbackSelectorsRef.current.map((selector) => document.querySelector<HTMLElement>(selector)),
    ];
    const focusTarget = candidates.find((candidate): candidate is HTMLElement => (
      candidate !== null
      && candidate !== document.body
      && candidate !== document.documentElement
      && candidate.isConnected
      && !candidate.matches(":disabled")
      && candidate.getClientRects().length > 0
      && !candidate.closest('[aria-hidden="true"], [inert]')
    ));
    focusTarget?.focus({ preventScroll: true });
    onClose();
  };

  const name = value.trim();
  const valid = name.length > 0 && (!validate || validate(name));
  const submit = async () => {
    if (!valid || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError(false);
    let saved = false;
    try {
      await onSave(name);
      saved = true;
    } catch {
      if (mountedRef.current) setSaveError(true);
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
    if (saved && mountedRef.current) restoreFocusAndClose();
  };

  return <Modal
    opened
    zIndex="var(--pwa-z-modal)"
    onClose={restoreFocusAndClose}
    title={<span id="pwa-rename-title" className="pwa-rename-title">{title}</span>}
    aria-labelledby="pwa-rename-title"
    aria-describedby="pwa-rename-description"
    centered
    withinPortal={false}
    trapFocus
    returnFocus
    closeOnClickOutside={!saving}
    closeOnEscape={!saving}
    closeButtonProps={{ disabled: saving, "aria-label": t.rename.close, title: t.common.close }}
    classNames={{ content: "pwa-rename-dialog", header: "pwa-rename-head", close: "pwa-icon-button" }}
    styles={{ body: { padding: 0 } }}
  >
    <Stack gap={0}>
      <Text component="p" id="pwa-rename-description" className="pwa-rename-description">{description}</Text>
      <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <TextInput
          className="pwa-input pwa-rename-field"
          id="pwa-rename-input"
          label={label}
          value={value}
          onChange={(event) => { setValue(event.target.value); setSaveError(false); }}
          maxLength={maxLength}
          error={name && !valid ? invalidName : undefined}
          autoCapitalize="words"
          autoCorrect="off"
          spellCheck={false}
          data-autofocus
          disabled={saving}
        />
        {saveError ? <Text component="p" className="pwa-error" role="alert">{saveFailed}</Text> : null}
        <Group className="pwa-rename-actions" justify="flex-end" gap="xs">
          <Button variant="default" type="button" onClick={restoreFocusAndClose} disabled={saving}>{t.common.cancel}</Button>
          <Button type="submit" disabled={!valid || saving}>{saving ? t.rename.saving : t.rename.save}</Button>
        </Group>
      </form>
    </Stack>
  </Modal>;
}
