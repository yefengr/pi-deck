import { expect } from "vitest";
import { SettingsPage } from "@/components/pwa/settings-page";
import { getMessages } from "@/lib/i18n";
import { prepareScene, renderScene, sceneTest, type SceneLayout } from "./scenes";

export function notificationSettingsScene(layout: SceneLayout, capture: () => Promise<void>) {
  sceneTest(layout, "设置：系统通知按电脑显示实际状态", async () => {
    const mobile = layout === "mobile";
    await prepareScene(layout, { appearance: mobile ? "dark" : "light" });
    const { settings: s } = getMessages();
    // 只注入 F4 返回状态，不申请浏览器权限、不注册 SW、不连接 Relay。
    const screen = await renderScene(<div className="pwa-root" data-view="settings">
      <div className="pwa-settings-view" role="main" aria-labelledby="pwa-settings-title">
        <SettingsPage
          pushNotifications={{
            enabled: true, busy: false, supported: true, permission: "granted",
            active: 2, pending: 1, failed: mobile ? 0 : 1, needsGesture: mobile, unconfigured: mobile ? 0 : 1,
            setEnabled: () => {}, continueSetup: () => {},
          }}
          relayUrl="https://relay.example.test" defaultRelayUrl="https://relay.example.test"
          relayVersion={null} relayStatus="offline" extensionVersion={null} extensionStatus="offline" extensionTarget={null}
          onSave={async () => {}} onBack={() => {}} backLabel={mobile ? s.backToNavigation : s.backToWorkspace}
          onClearData={() => {}} onShowShortcuts={() => {}}
        />
      </div>
    </div>);
    const region = screen.getByRole("region", { name: s.notifications, exact: true });
    const target = await region.findElement();
    const view = target.closest<HTMLElement>(".pwa-settings-view")!;
    const header = view.querySelector(".pwa-settings-header")!;
    if (mobile) {
      view.scrollBy({ top: target.getBoundingClientRect().top - header.getBoundingClientRect().bottom - 12, behavior: "instant" });
      await expect.element(region.getByRole("button", { name: s.notificationContinue })).toBeVisible();
    } else {
      const anchor = screen.getByRole("navigation", { name: s.title, exact: true }).getByRole("button", { name: s.notifications, exact: true });
      await anchor.click();
      await expect.element(anchor).toHaveAttribute("aria-current", "location");
      await expect.element(region.getByText(s.notificationFailed(1), { exact: true })).toBeVisible();
      await expect.element(region.getByText(s.notificationUnconfigured(1), { exact: true })).toBeVisible();
    }
    await expect.element(region.getByRole("switch", { name: s.notificationEnabled })).toBeChecked();
    await expect.element(region.getByText(s.notificationActive(2), { exact: true })).toBeVisible();
    await expect.element(region.getByText(s.notificationPending(1), { exact: true })).toBeVisible();
    await expect.poll(() => {
      const { top, bottom } = target.getBoundingClientRect();
      return top >= header.getBoundingClientRect().bottom - 1 && bottom <= view.getBoundingClientRect().bottom + 1;
    }).toBe(true);
    await capture();
  });
}
