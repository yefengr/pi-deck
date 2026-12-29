import type { ComponentProps } from "react";
import { expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SettingsPage } from "./settings-page";
import { PwaUiProvider } from "./pwa-ui-provider";

type PushSettings = NonNullable<ComponentProps<typeof SettingsPage>["pushNotifications"]>;
const pushOff: PushSettings = {
  supported: true, enabled: false, busy: false, permission: "default",
  active: 0, pending: 0, failed: 0, needsGesture: false, unconfigured: 0,
  setEnabled: () => {}, continueSetup: () => {},
};

function renderSettings(pushNotifications?: PushSettings): string {
  return renderToStaticMarkup(
    <PwaUiProvider>
      <SettingsPage
        pushNotifications={pushNotifications}
        relayUrl="https://relay.example.test"
        defaultRelayUrl="https://relay.default.test"
        relayVersion={null}
        relayStatus="offline"
        extensionVersion={null}
        extensionStatus="offline"
        extensionTarget={null}
        onSave={async () => {}}
        onBack={() => {}}
        backLabel="Back to workspace"
        onClearData={() => {}}
        onResetSettings={() => {}}
        onShowShortcuts={() => {}}
      />
    </PwaUiProvider>,
  );
}

test("renders settings as a page with a focusable title, grouped sections and data actions", () => {
  const html = renderSettings();

  expect(html).not.toMatch(/mantine-Drawer/);
  expect(html).toMatch(/<h1 id="pwa-settings-title" class="pwa-settings-title" tabindex="-1">Settings<\/h1>/);
  expect(html).toMatch(/aria-label="Back to workspace"/);
  expect(html.match(/<h2 /g)).toHaveLength(8);
  expect(html).toContain("Show session status on desktop");
  expect(html).toContain("Text size");
  expect(html).toContain("Enter sends messages");
  expect(html).toContain("Keyboard shortcuts");
  const about = html.match(/<section\b[^>]*aria-labelledby="pwa-about-heading"[\s\S]*?<\/section>/)?.[0];
  expect(about).toContain("About");
  expect(about).toMatch(/<dl\b[^>]*>[\s\S]*<dt>PWA<\/dt><dd data-version="pwa" data-version-value="true">[^<]+<\/dd>[\s\S]*<\/dl>/);
  expect(about).toContain("Not connected");
  expect(about).toContain("No online Pi selected");
  expect(about).toContain("Copy version information");
  expect(about).toMatch(/<\/dl>[\s\S]*?<button\b[^>]*data-variant="default"[^>]*>[\s\S]*?Refresh app/);
  expect(html).toMatch(/Relay URL/);
  expect(html).toMatch(/value="https:\/\/relay\.example\.test"/);
  expect(html).toMatch(/Save settings/);
  expect(html).not.toMatch(/Reset layout/);
  expect(html).toMatch(/Reset settings.*Clear local data/);
  // 恢复默认设置表示恢复默认，用 RotateCcw，与“刷新应用”的 RefreshCw 区分。
  expect(html.match(/<button\b[^>]*pwa-settings-reset-button[\s\S]*?<\/button>/)?.[0]).toContain("lucide-rotate-ccw");
  expect(html).not.toMatch(/Close settings/);
  expect(html).not.toContain("pwa-notifications-heading");
});

function renderNotificationSection(overrides: Partial<PushSettings> = {}) {
  return renderSettings({ ...pushOff, ...overrides }).match(/<section\b[^>]*aria-labelledby="pwa-notifications-heading"[\s\S]*?<\/section>/)?.[0] ?? "";
}

function switchInput(section: string) {
  return section.match(/<input\b[^>]*role="switch"[^>]*>/)?.[0] ?? "";
}

test("renders one unchecked switch by default without a permission action or an activation claim", () => {
  const section = renderNotificationSection({ unconfigured: 1 });
  expect(section).toContain("Receive system notifications");
  expect(section).toContain("does not affect in-app blue dots");
  expect(section.match(/role="switch"/g)).toHaveLength(1);
  expect(switchInput(section)).not.toMatch(/\s(?:checked|disabled)=""/);
  expect(section).not.toMatch(/Continue setup|Active on|administrator/);
});

test("distinguishes unavailable and denied permission without prompting again", () => {
  const unsupported = renderNotificationSection({ supported: false, permission: "unsupported" });
  expect(unsupported).toContain("open Pi Air from the Home Screen");
  expect(switchInput(unsupported)).toContain('disabled=""');
  const denied = renderNotificationSection({ enabled: true, permission: "denied", needsGesture: true });
  expect(denied).toContain("in your browser or system settings");
  expect(switchInput(denied)).toContain('checked=""');
  expect(switchInput(denied)).not.toContain("disabled");
  expect(denied).not.toContain("Continue setup");
});

test("reports browser permission and subscription gestures as different user actions", () => {
  const permission = renderNotificationSection({ enabled: true, needsGesture: true });
  expect(permission).toContain("Continue setup and allow notifications when prompted.");
  const gesture = renderNotificationSection({ enabled: true, permission: "granted", needsGesture: true });
  expect(gesture).toContain("Your browser needs another tap");
  expect(gesture).toContain(">Continue setup<");
  const busy = renderNotificationSection({ enabled: true, busy: true, permission: "granted", needsGesture: true });
  expect(busy).toContain("Saving notification settings");
  expect(switchInput(busy)).toContain('disabled=""');
  expect(busy).toMatch(/<button\b[^>]*disabled=""[^>]*>[\s\S]*?>Continue setup</);
});

test("keeps confirmed, pending, failed and unconfigured counts distinct and exposes cleanup after switch-off", () => {
  const statuses = { permission: "granted", active: 2, pending: 1, failed: 2, unconfigured: 3 } as const;
  const on = renderNotificationSection({ ...statuses, enabled: true });
  expect(on).toContain('role="status"');
  expect(on).toContain("Active on 2 computers.");
  expect(on).toContain("1 computer is waiting to sync.");
  expect(on).toContain("Notification setup or sync failed (2).");
  expect(on).toContain("configure notifications on 3 computers.");
  const off = renderNotificationSection(statuses);
  expect(off).toContain("1 computer is waiting to sync.");
  expect(off).toContain("Notification setup or sync failed (2).");
  expect(off).not.toMatch(/Active on|administrator/);
  const notActive = renderNotificationSection({ enabled: true, permission: "granted" });
  expect(notActive).toContain("active on any computer yet");
  expect(notActive).not.toContain("Active on 0");
});
