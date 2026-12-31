import { expect, vi } from "vitest";
import { page } from "vitest/browser";
import { releaseFixture } from "./release-fixture";
import { captureScene, prepareScene, sceneTest } from "./scenes";

vi.mock(import("@/release/store"), async original => ({ ...await original(), readSelection: async () => "legacy" as const }));
vi.mock(import("@/release/boot"), async original => ({
  ...await original(),
  createReleaseBoot: () => ({ ...releaseFixture(), bootSelection: vi.fn(), switchVersion: vi.fn() }),
}));

for (const layout of ["desktop", "mobile"] as const) {
  sceneTest(layout, "版本与下载：旧站迁移前查看 Mac 安装包", async () => {
    await prepareScene(layout);
    const root = document.createElement("div");
    root.id = "root";
    document.body.append(root);
    // 迁移选择器在产品样式加载前运行，浏览器默认样式是界面的一部分。
    const sheets = [...document.styleSheets].filter(sheet => !sheet.disabled);
    const style = document.documentElement.style.cssText;
    const bodyStyle = document.body.style.cssText;
    vi.stubGlobal("__PI_AIR_LEGACY_HTML__", "<!doctype html><title>RC.2</title>");
    try {
      for (const sheet of sheets) sheet.disabled = true;
      // Vitest 按 body 边界截图；保留浏览器左右默认留白并覆盖完整视口，避免首行外边距折叠到截图外。
      document.body.style.cssText = "margin:0;padding-inline:8px;display:flow-root;min-height:100vh";
      await import("@/release/selector");
      await expect.element(page.getByRole("button", { name: "继续使用旧版" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "切换新版" })).toBeVisible();
      await expect.element(page.getByRole("link", { name: "Apple 芯片 · pi-air-host-1.0.0-darwin-arm64.zip" })).toBeVisible();
      await expect.element(page.getByRole("link", { name: "Intel 芯片 · pi-air-host-1.0.0-darwin-x64.zip" })).toBeVisible();
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
      if (layout === "desktop") await captureScene("desktop-legacy-selector");
      else await captureScene("mobile-legacy-selector");
    } finally {
      root.remove();
      for (const sheet of sheets) sheet.disabled = false;
      document.documentElement.style.cssText = style;
      document.body.style.cssText = bodyStyle;
      vi.unstubAllGlobals();
    }
  });
}
