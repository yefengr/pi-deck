import { afterEach, beforeEach, expect, test } from "vitest";
import { page } from "vitest/browser";
import { cleanup, render } from "vitest-browser-react";
import { PwaUiProvider } from "./pwa-ui-provider";
import { DesktopSidebar, type WorkspaceNavigationProps } from "./workspace-view";
import { useScrollIndicator } from "@/lib/ui/scroll-indicator";
import type { TimelineSessionSummary } from "@/lib/pwa/timeline-store";
import type { UnifiedSession } from "@/lib/pwa/unified-sessions";
import { SessionSheet } from "./session-sheet";

/** 足够长的历史列表，让侧栏导航区在 520px 高度内可滚动。 */
const history: TimelineSessionSummary[] = Array.from({ length: 20 }, (_, index) => ({
  id: `history-${index}`,
  deviceId: "device-key",
  endpointId: `endpoint-${index}`,
  sessionId: `session-${index}`,
  leafId: `leaf-${index}`,
  startedAt: index,
  updatedAt: index + 1,
  eventCount: 4,
  preview: `Saved conversation ${index}`,
}));

const navigation: WorkspaceNavigationProps = {
  devices: [{ id: "device:main", deviceId: "device-key", nickname: "MacBook Pro", relayUrl: "https://relay.example.test", pairedAt: "2026-01-01" }],
  endpoints: [{ id: "endpoint", deviceId: "device-key", endpointId: "pi", runtimeInstanceId: "runtime", name: "Pi Deck", cwd: "/workspace/pi-deck", online: true, updatedAt: 1 }],
  history,
  activeDeviceId: "device:main",
  activeEndpointId: "pi",
  selectedHistoryId: null,
  snapshotReady: true,
  onPair() {},
  onSettings() {},
  onSelectDevice() {},
  onSelectEndpoint() {},
  onSelectHistory() {},
  onRename() {},
  onRemove() {},
};

function SidebarScrollHarness() {
  useScrollIndicator();
  return <div className="pwa-root">
    <div className="pwa-desktop-navigation" style={{ height: 520 }}>
      <DesktopSidebar {...navigation} />
    </div>
  </div>;
}

beforeEach(async () => {
  await page.viewport(1280, 900);
});

afterEach(async () => {
  await cleanup();
});

function ChatScrollHarness({ mobile, count, scope = "all", failed = false }: { mobile: boolean; count: number; scope?: string; failed?: boolean }) {
  useScrollIndicator();
  const sessions: UnifiedSession[] = Array.from({ length: count }, (_, index) => ({ key: `session-${index}`, deviceId: "device-key", title: `Conversation ${index}`, projectName: "Demo", liveness: "stopped", liveReady: false, canResume: false, working: false, completedUnseen: false, hasLocalHistory: true }));
  const props: WorkspaceNavigationProps = { ...navigation, chat: {
    sessions, scopeKey: scope, selectedKey: null, busy: false, computerFilter: { deviceId: null, onChange() {} }, onNew() {}, onRefresh() {}, onSelect() {},
    paging: { more: false, loading: false, failed, load() {}, retry() {}, setVisible() {} },
  } };
  return <div className="pwa-root" data-chat-workspace>
    {mobile ? <SessionSheet {...props} opened withinPortal={false} instant onClose={() => {}} /> : <div className="pwa-desktop-navigation" style={{ height: 520 }}><DesktopSidebar {...props} /></div>}
  </div>;
}

for (const mobile of [false, true]) test(`navigation bottom edge follows scrolling, dynamic content and scope replacement (${mobile ? "mobile" : "desktop"})`, async () => {
  await page.viewport(mobile ? 390 : 1280, mobile ? 520 : 900);
  const fixture = (count: number, scope?: string, failed?: boolean) => <PwaUiProvider><ChatScrollHarness mobile={mobile} count={count} scope={scope} failed={failed} /></PwaUiProvider>;
  const screen = await render(fixture(20));
  const scroll = document.querySelector<HTMLElement>(".pwa-navigation-scroll")!;
  const foot = document.querySelector<HTMLElement>(mobile ? ".pwa-session-sheet-foot" : ".pwa-sidebar-foot")!;
  const line = () => getComputedStyle(foot, "::before");
  await expect.poll(() => line().opacity).toBe("1");
  expect(line().left).toBe("8px");
  expect(line().right).toBe("8px");
  const brand = document.querySelector<HTMLElement>(".pwa-sidebar-brand")!;
  const group = document.querySelector<HTMLElement>(".pwa-nav-section-heading")!;
  const trigger = document.querySelector<HTMLElement>('.pwa-chat-manage-trigger .mantine-Button-section[data-position="left"]')!;
  expect(group.getBoundingClientRect().left + parseFloat(getComputedStyle(group).paddingLeft)).toBeCloseTo(brand.getBoundingClientRect().left + parseFloat(getComputedStyle(brand).paddingLeft));
  expect(trigger.getBoundingClientRect().left).toBeCloseTo(group.getBoundingClientRect().left + parseFloat(getComputedStyle(group).paddingLeft));
  scroll.scrollTop = scroll.scrollHeight;
  scroll.dispatchEvent(new Event("scroll"));
  await expect.poll(() => line().opacity).toBe("0");
  await screen.rerender(fixture(24, "all", true));
  await expect.poll(() => line().opacity).toBe("1");
  await screen.rerender(fixture(0, "empty"));
  await expect.poll(() => line().opacity).toBe("0");
  expect(scroll.hasAttribute("data-scroll-bottom-edge")).toBe(false);
  await screen.rerender(fixture(20, "replaced"));
  await expect.poll(() => line().opacity).toBe("1");
  scroll.style.height = "2000px";
  scroll.style.flex = "none";
  await expect.poll(() => line().opacity).toBe("0");
});

test("the desktop navigation edge line follows the scroll position", async () => {
  await render(<PwaUiProvider><SidebarScrollHarness /></PwaUiProvider>);
  const brand = document.querySelector<HTMLElement>(".pwa-desktop-navigation .pwa-sidebar-brand")!;
  const scroll = document.querySelector<HTMLElement>(".pwa-desktop-navigation .pwa-navigation-scroll")!;

  expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
  expect(getComputedStyle(brand, "::after").opacity).toBe("0");

  scroll.scrollTop = 160;
  scroll.dispatchEvent(new Event("scroll", { bubbles: true }));
  await expect.poll(() => getComputedStyle(brand, "::after").opacity).toBe("1");
  await page.screenshot({ path: "../../../.vitest/screenshots/workspace-navigation-scroll-edge.png" });

  scroll.scrollTop = 0;
  scroll.dispatchEvent(new Event("scroll", { bubbles: true }));
  await expect.poll(() => getComputedStyle(brand, "::after").opacity).toBe("0");
});
