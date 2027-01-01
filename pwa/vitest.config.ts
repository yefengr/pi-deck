import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { playwright } from "@vitest/browser-playwright";
import { searchForWorkspaceRoot } from "vite";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

const src = fileURLToPath(new URL("./src", import.meta.url));
const TOUCH_EMULATION_PATTERN = /\b(?:enableTouch|resetTouch|setTouchEmulationEnabled)\b/;
const DESKTOP_HOVER_ASSERTION_PATTERN = /\(hover:\s*hover\)\s*and\s*\(pointer:\s*fine\)/;

function browserPointerTier(spec: TestSpecification): number {
  if (!spec.project.config.browser?.enabled) return 0;
  let source = "";
  try { source = readFileSync(spec.moduleId, "utf8"); } catch { return 0; }
  if (!TOUCH_EMULATION_PATTERN.test(source)) return 0;
  return DESKTOP_HOVER_ASSERTION_PATTERN.test(source) ? 1 : 2;
}

/**
 * Linux headless Chromium 在调用 Emulation.setTouchEmulationEnabled 后，即使关闭触控模拟也会永久丢失
 * Playwright 启动参数注入的 fine pointer / hover 能力；同一共享页面内先跑不切换触控模拟的用例。
 */
class PointerSafeBrowserSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = await super.sort(files);
    const projectOrder = new Map<string, number>();
    for (const spec of sorted) {
      if (!projectOrder.has(spec.project.name)) projectOrder.set(spec.project.name, projectOrder.size);
    }
    return sorted
      .map((spec, index) => ({ spec, index, project: projectOrder.get(spec.project.name) ?? 0, tier: browserPointerTier(spec) }))
      .sort((a, b) => (a.project - b.project) || (a.tier - b.tier) || (a.index - b.index))
      .map(({ spec }) => spec);
  }
}

// 自动失败截图也受 Vite 文件系统限制，仅追加当前步骤的截图目录。
const screenshotDirectory = process.env.PI_AIR_VITEST_SCREENSHOTS;
if (screenshotDirectory !== undefined && !isAbsolute(screenshotDirectory)) {
  throw new Error("PI_AIR_VITEST_SCREENSHOTS must be absolute");
}
// 本机并行门禁启动多个独立 Vitest 进程，不能同时改写同一份 Vite 预构建缓存。
const lane = process.env.PI_AIR_VITEST_LANE;
if (lane && !["app", "layout", "remaining", "core"].includes(lane)) {
  throw new Error("Unknown PI_AIR_VITEST_LANE");
}

export default defineConfig({
  server: screenshotDirectory ? { fs: { allow: [searchForWorkspaceRoot(src), screenshotDirectory] } } : undefined,
  cacheDir: lane ? `node_modules/.vite-verify-${lane}` : undefined,
  plugins: [react()],
  optimizeDeps: { include: ["@mantine/hooks"] },
  resolve: {
    alias: [
      { find: /^@\//, replacement: `${src}/` },
    ],
  },
  test: {
    passWithNoTests: true,
    sequence: {
      sequencer: PointerSafeBrowserSequencer,
    },
    projects: [
      {
        extends: true,
        test: {
          name: "node",
          environment: "node",
          include: ["src/**/*.node.test.{ts,tsx}"],
          setupFiles: ["src/test/node/setup.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "browser",
          tags: [
            { name: "macos-pr", description: "macOS PR 门禁：快捷键、焦点与设置转场" },
            { name: "macos-pr-settings-transition", description: "macOS PR 门禁必须通过的设置转场快捷键竞态回归" },
          ],
          include: ["src/**/*.browser.test.tsx"],
          setupFiles: ["src/test/browser/setup.ts"],
          testTimeout: 15_000,
          hookTimeout: 15_000,
          browser: {
            enabled: true,
            provider: playwright({
              actionTimeout: 5_000,
            }),
            headless: true,
            instances: [
              {
                browser: "chromium",
                viewport: { width: 1280, height: 900 },
                screenshotFailures: true,
                screenshotDirectory: screenshotDirectory ?? "./.vitest/screenshots",
              },
            ],
          },
        },
      },
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      exclude: [
        "src/app/**",
        "src/test/**",
        "public/**",
        "**/*.browser.test.{ts,tsx}",
        "**/*.node.test.{ts,tsx}",
        "**/*.config.{js,ts,mjs,cjs}",
      ],
    },
  },
});
