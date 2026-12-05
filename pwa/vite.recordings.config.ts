import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const RECORDING_HTML = "/src/test/screenshots/flows/recording.html";
const workspaceRoute = /^\/app(?:\/settings)?(?=\?|$)/u;

export default defineConfig({
  root: fileURLToPath(new URL("./", import.meta.url)),
  cacheDir: fileURLToPath(new URL("../.pi/tmp/pwa-recordings-vite-cache", import.meta.url)),
  appType: "mpa",
  resolve: { alias: [
    { find: /^@\/lib\/pi-deck\/relay-client$/u, replacement: fileURLToPath(new URL("./src/test/screenshots/shared/memory-relay.ts", import.meta.url)) },
    { find: "@", replacement: fileURLToPath(new URL("./src", import.meta.url)) },
  ] },
  plugins: [react(), {
    name: "pwa-recording-routes",
    configureServer(server) {
      server.middlewares.use((request, _response, next) => {
        // 保留浏览器中的真实历史路由，只替换 Vite 返回的 HTML。
        if (request.method === "GET" || request.method === "HEAD") request.url = request.url?.replace(workspaceRoute, RECORDING_HTML);
        next();
      });
    },
  }],
  optimizeDeps: { entries: [RECORDING_HTML.slice(1)] },
  server: { host: "127.0.0.1", strictPort: true, hmr: false, ws: false },
});
