import { Menu } from "@mantine/core";
import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { APPEARANCE_STORAGE_KEY } from "@/lib/ui/appearance";
import { renderPwa } from "@/test/browser/render";
import { enableTouch, resetTouch } from "@/test/browser/swipe";
import { ComposerPanelItem } from "./composer-menu-state";
import "./composer-inline-panel.css";
import "./reader-document.css";

for (const touch of [false, true]) {
  test.each(["light", "dark"] as const)(`menu focus surrounds the visual background within the hit area in %s (touch=${touch})`, async appearance => {
    const saved = localStorage.getItem(APPEARANCE_STORAGE_KEY);
    await page.viewport(touch ? 390 : 1280, 900);
    localStorage.setItem(APPEARANCE_STORAGE_KEY, appearance);
    if (touch) await enableTouch();
    const screen = await renderPwa(<>
      <ComposerPanelItem data-selected>Skill entry</ComposerPanelItem>
      <ComposerPanelItem disabled>Disabled skill</ComposerPanelItem>
      <Menu opened withinPortal portalProps={{ target: ".pwa-root" }}>
        <Menu.Target><button type="button">Open contents</button></Menu.Target>
        <Menu.Dropdown className="pwa-reader-toc pwa-menu-motion">
          <div className="pwa-reader-toc-scroll" data-testid="contents-scroll" style={{ maxHeight: 90 }}>
            <Menu.Item className="pwa-reader-toc-item" data-reader-current="true" aria-current="location">First chapter</Menu.Item>
            <Menu.Item className="pwa-reader-toc-item" disabled>Disabled entry</Menu.Item>
            <Menu.Item className="pwa-reader-toc-item">Last chapter</Menu.Item>
          </div>
        </Menu.Dropdown>
      </Menu>
      <span data-testid="colors" style={{ color: "var(--pwa-accent)", backgroundColor: "var(--pwa-selected)" }} />
    </>);
    try {
      await expect.poll(() => document.documentElement.dataset.mantineColorScheme).toBe(appearance);
      await userEvent.keyboard("{Tab}");
      const colors = getComputedStyle(screen.getByTestId("colors").element());
      const contents = screen.getByTestId("contents-scroll").element() as HTMLElement;
      expect(contents.scrollHeight).toBeGreaterThan(contents.clientHeight);
      for (const [role, name, selected] of [
        ["button", "Skill entry", true], ["menuitem", "First chapter", true], ["menuitem", "Last chapter", false],
      ] as const) {
        const item = screen.getByRole(role, { name, exact: true }).element() as HTMLElement;
        if (name === "Last chapter") contents.scrollTop = contents.scrollHeight;
        item.focus({ preventScroll: true });
        expect(item.matches(":focus-visible")).toBe(true);
        const style = getComputedStyle(item);
        const visual = getComputedStyle(item, "::before");
        expect(style.outlineStyle).toBe("none");
        expect(style.backgroundColor).toBe("rgba(0, 0, 0, 0)");
        expect(visual.outlineStyle).toBe("solid");
        expect(visual.outlineWidth).toBe("2px");
        expect(visual.outlineColor).toBe(colors.color);
        expect(visual.outlineOffset).toBe("0px");
        expect(visual.boxShadow).toBe("none");
        for (const inset of [visual.top, visual.bottom, visual.left, visual.right]) {
          expect(parseFloat(inset)).toBeGreaterThanOrEqual(parseFloat(visual.outlineWidth));
        }
        expect(visual.borderRadius).toBe(style.borderRadius);
        if (selected) expect(visual.backgroundColor).toBe(colors.backgroundColor);
        const row = item.getBoundingClientRect();
        expect(item.offsetHeight).toBeGreaterThanOrEqual(44);
        if (role === "menuitem") {
          const viewport = contents.getBoundingClientRect();
          expect(row.top).toBeGreaterThanOrEqual(viewport.top);
          expect(row.bottom).toBeLessThanOrEqual(viewport.bottom + 1);
          expect(row.left).toBeGreaterThanOrEqual(viewport.left);
          expect(row.right).toBeLessThanOrEqual(viewport.right);
        }
      }
      for (const item of [screen.getByRole("button", { name: "Disabled skill" }), screen.getByRole("menuitem", { name: "Disabled entry" })]) {
        expect(getComputedStyle(item.element(), "::before").outlineStyle).toBe("none");
      }
    } finally {
      await screen.unmount();
      if (touch) await resetTouch();
      await page.viewport(1280, 900);
      if (saved === null) localStorage.removeItem(APPEARANCE_STORAGE_KEY);
      else localStorage.setItem(APPEARANCE_STORAGE_KEY, saved);
    }
  });
}
