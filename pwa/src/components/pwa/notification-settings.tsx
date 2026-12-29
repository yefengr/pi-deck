import { Button, Switch } from "@mantine/core";
import { useI18n } from "@/lib/i18n";
import type { usePushNotifications } from "@/lib/pwa/use-push-notifications";

export function NotificationSettings({ status }: { status: ReturnType<typeof usePushNotifications> }) {
  const { t: { settings: s } } = useI18n();
  const { enabled, busy, permission, active, pending, failed, needsGesture, unconfigured, setEnabled, continueSetup } = status;
  const available = status.supported && permission !== "unsupported";
  const canContinue = available && enabled && permission !== "denied" && needsGesture;
  const details = new Map<string, string>();
  if (!available) {
    details.set("unsupported", s.notificationUnsupported);
  } else {
    if (permission === "denied") details.set("denied", s.notificationDenied);
    if (busy) details.set("saving", s.notificationSaving);
    if (canContinue) details.set("gesture", permission === "default" ? s.notificationPermissionRequired : s.notificationGestureRequired);
    if (enabled && permission === "granted" && active > 0) details.set("active", s.notificationActive(active));
    if (pending > 0) details.set("pending", s.notificationPending(pending));
    if (failed > 0) details.set("failed", s.notificationFailed(failed));
    if (enabled && unconfigured > 0) details.set("unconfigured", s.notificationUnconfigured(unconfigured));
    if (enabled && permission === "granted" && details.size === 0) details.set("inactive", s.notificationNotActive);
  }

  return <section className="pwa-settings-section" aria-labelledby="pwa-notifications-heading">
    <h2 id="pwa-notifications-heading" className="pwa-settings-section-title">{s.notifications}</h2>
    <div className="pwa-card pwa-settings-group">
      <Switch
        className="pwa-settings-row pwa-settings-switch"
        size="md"
        labelPosition="left"
        label={s.notificationEnabled}
        description={s.notificationHint}
        checked={enabled}
        disabled={!available || busy}
        onChange={(event) => setEnabled(event.currentTarget.checked)}
      />
      {canContinue ? <div className="pwa-settings-group-actions">
        <Button variant="default" type="button" disabled={busy} onClick={() => continueSetup()}>{s.notificationContinue}</Button>
      </div> : null}
    </div>
    <div role="status">
      {[...details].map(([id, detail]) => <p key={id} className="pwa-settings-section-description pwa-settings-footnote">{detail}</p>)}
    </div>
  </section>;
}
