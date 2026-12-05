import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";
import readmeScreenshotConfig from "./vitest.screenshots.config.ts";

export default defineConfig({
  ...readmeScreenshotConfig,
  test: {
    ...readmeScreenshotConfig.test,
    include: ["src/test/screenshots/**/*.scene.tsx"],
    browser: {
      ...readmeScreenshotConfig.test?.browser,
      // 外层测试窗口须大于场景 iframe，避免 Vitest 自动缩放截图。
      provider: playwright({ contextOptions: { viewport: { width: 1600, height: 1000 }, reducedMotion: "reduce" } }),
      screenshotDirectory: "../.pi/tmp/pwa-scene-failures",
    },
  },
});
