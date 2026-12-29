import react from "@vitejs/plugin-react";
import { serwist } from "@serwist/vite";
import { defineConfig, type UserConfig } from "vite";
import { buildPushWorker, pwaAlias } from "./scripts/build-push-worker.mjs";
import { renderProductHtml } from "./scripts/channel-html.mjs";
import { pwaRoutingPlugin } from "./scripts/pwa-routing.mjs";
import { AIR_PUSH_SCRIPT, versionPath } from "./src/release/resource-paths.ts";

export function createPwaConfig(command: "build" | "serve", id?: number): UserConfig {
  const channelBuild = id !== undefined;
  return {
    base: channelBuild ? versionPath(id, "") : "/",
    appType: "mpa",
    resolve: { alias: pwaAlias },
    plugins: [
      react(),
      pwaRoutingPlugin(),
      {
        name: "pwa-appearance-boot",
        transformIndexHtml: (html) => renderProductHtml(html, id),
      },
      !channelBuild && command === "build" && {
        name: "pi-air-push-worker",
        async generateBundle() {
          this.emitFile({ type: "asset", fileName: AIR_PUSH_SCRIPT, source: await buildPushWorker() });
        },
      },
      // 多版本的稳定 SW 由 channel-build 独立打包，绝不注入单版本 precache。
      !channelBuild && serwist({
        disable: command !== "build",
        swSrc: "src/app/sw.ts",
        swDest: "sw.js",
        globDirectory: "dist",
        // 主入口已超过 Serwist 默认的 2 MiB；首次安装后断网启动仍需完整应用壳。
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
        globPatterns: ["**/*.{html,js,css,woff,woff2,png,svg,webmanifest}"],
        // 启动图只在 iOS 添加到主屏幕时下载一次，不进入每个客户端的预缓存。
        globIgnores: ["sw.js", AIR_PUSH_SCRIPT, "**/*.map", "startup/**"],
        injectionPoint: "self.__SW_MANIFEST",
        rollupFormat: "iife",
        scope: "/app",
        manifestTransforms: [async (entries) => ({
          // 静态服务器只通过 /app 提供页面；离线缓存必须使用实际访问地址。
          manifest: entries.map((entry) => entry.url === "index.html" ? { ...entry, url: "app" } : entry),
          warnings: [],
        })],
      }),
    ],
    server: { host: "0.0.0.0", port: 3000, strictPort: true },
    build: { outDir: "dist", target: "es2022", ...(channelBuild ? { copyPublicDir: false } : {}) },
  };
}

export default defineConfig(({ command }) => createPwaConfig(command));
