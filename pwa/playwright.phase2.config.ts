import { defineConfig, devices } from "playwright/test";

export default defineConfig({
  testDir: "./e2e/phase2",
  outputDir: "./test-results/phase2",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 }, serviceWorkers: "block", trace: "retain-on-failure", screenshot: "only-on-failure" },
});
