import { Menu } from "@mantine/core";
import { expect, test } from "vitest";
import { userEvent } from "vitest/browser";
import { APPEARANCE_STORAGE_KEY } from "@/lib/ui/appearance";
import { renderPwa } from "@/test/browser/render";
import { enableTouch, resetTouch } from "@/test/browser/swipe";
import { ComposerPanelItem } from "./composer-menu-state";
import "./composer-inline-panel.css";

for (const touch of [false, true]) {
  test.each(["light", "dark"] as const)(`menu focus uses the visual background's exact inset and radius in %s (touch=${touch})`, async appearance => {
    const saved = localStorage.getItem(APPEARANCE_STORAGE_KEY);
    localStorage.setItem(APPEARANCE_STORAGE_KEY, appearance);
    if (touch) await enableTouch();
    const screen = await renderPwa(<>
      <ComposerPanelItem data-selected>Skill entry</ComposerPanelItem>
      <Menu opened withinPortal portalProps={{ target: ".pwa-root" }}>
        <Menu.Target><button type="button">Open projects</button></Menu.Target>
        <Menu.Dropdown className="pwa-menu-motion"><Menu.Item>Project entry</Menu.Item></Menu.Dropdown>
      </Menu>
      <span data-testid="accent" style={{ color: "var(--pwa-accent)" }} />
    </>);
    try {
      await expect.poll(() => document.documentElement.dataset.mantineColorScheme).toBe(appearance);
      await userEvent.keyboard("{Tab}");
      for (const locator of [screen.getByRole("button", { name: "Skill entry" }), screen.getByRole("menuitem", { name: "Project entry" })]) {
        const item = locator.element() as HTMLElement;
        item.focus();
        expect(item.matches(":focus-visible")).toBe(true);
        const style = getComputedStyle(item);
        const visual = getComputedStyle(item, "::before");
        const inset = touch ? "0px" : "2px";
        expect(style.outlineStyle).toBe("none");
        expect(visual.top).toBe(inset);
        expect(visual.bottom).toBe(inset);
        expect(visual.left).toBe("0px");
        expect(visual.right).toBe("0px");
        expect(visual.borderRadius).toBe(style.borderRadius);
        expect(visual.boxShadow).toBe(`${getComputedStyle(screen.getByTestId("accent").element()).color} 0px 0px 0px 2px inset`);
        expect(item.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      }
    } finally {
      await screen.unmount();
      if (touch) await resetTouch();
      if (saved === null) localStorage.removeItem(APPEARANCE_STORAGE_KEY);
      else localStorage.setItem(APPEARANCE_STORAGE_KEY, saved);
    }
  });
}
