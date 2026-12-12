import { expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SettingsPage } from "./settings-page";
import { PwaUiProvider } from "./pwa-ui-provider";

function renderSettings(): string {
  return renderToStaticMarkup(
    <PwaUiProvider>
      <SettingsPage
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
});
