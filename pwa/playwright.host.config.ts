import { defineConfig, devices } from "playwright/test";

export default defineConfig({
  testDir: "./e2e/host",
  outputDir: "./test-results/host",
  fullyParallel: false,
  // 只在完成三组对照的 Apple 芯片 Mac 上按文件并行，同文件用例仍按顺序运行。
  workers: process.platform === "darwin" && process.arch === "arm64" ? 2 : 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 }, serviceWorkers: "block", trace: "retain-on-failure", screenshot: "only-on-failure" },
});
