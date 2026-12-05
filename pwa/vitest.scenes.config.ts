import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";
import { sceneCaptureCommand } from "./src/test/screenshots/scene-capture-command.ts";
import { SCENE_DEVICE_SCALE, SCENE_VIEWPORTS, type SceneLayout } from "./src/test/screenshots/scene-manifest.ts";
import readmeScreenshotConfig from "./vitest.screenshots.config.ts";

const layouts = Object.keys(SCENE_VIEWPORTS) as SceneLayout[];

export default defineConfig({
  ...readmeScreenshotConfig,
  test: {
    ...readmeScreenshotConfig.test,
    include: ["src/test/screenshots/**/*.scene.tsx"],
    browser: {
      ...readmeScreenshotConfig.test?.browser,
      ui: false,
      // 外层测试窗口须大于场景 iframe，避免 Vitest 自动缩放截图。
      instances: layouts.map((layout) => {
        const { viewport, outerViewport } = SCENE_VIEWPORTS[layout];
        return {
          browser: "chromium",
          name: `scenes-${layout}`,
          viewport,
          provide: { scene: { layout, viewport, outerViewport } },
          provider: playwright({ contextOptions: {
            viewport: outerViewport,
            deviceScaleFactor: SCENE_DEVICE_SCALE,
            timezoneId: "Asia/Shanghai",
            locale: "zh-CN",
            reducedMotion: "reduce",
            isMobile: layout === "mobile",
            hasTouch: layout === "mobile",
          } }),
        };
      }),
      commands: { writeScenePng: sceneCaptureCommand(process.env.PI_DECK_SCENE_STAGING_RUN) },
      screenshotDirectory: "../.pi/tmp/pwa-scene-failures",
    },
  },
});
