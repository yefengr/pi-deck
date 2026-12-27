#!/usr/bin/env node
// 生成 Pi Air D1-6 标识的 favicon、单色 Logo 与安装图标。
// 用法（在 pwa/ 下）：node scripts/render-brand-icons.mjs
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import brandMark from "../src/lib/ui/brand-mark.json" with { type: "json" };

const publicDir = fileURLToPath(new URL("../public/", import.meta.url));
const MIST_BLUE = "#446396";
const WHITE = "#FFFFFF";
const paths = brandMark.paths.map((d) => `<path d="${d}"/>`).join("");
const svg = (content) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${brandMark.viewBox}">${content}</svg>`;
const mark = (fill, transform) => `<g fill="${fill}"${transform ? ` transform="${transform}"` : ""}>${paths}</g>`;

// favicon 保留圆角底，放大白标并对齐 16px 下横画与双竖之间的留白。
const favicon = svg(`<rect width="100" height="100" rx="14" fill="${MIST_BLUE}"/>${mark(WHITE, "translate(5 8) scale(.9)")}`);
const logo = svg(mark(MIST_BLUE));
// 安装图标交给系统裁角：雾蓝底满版，白标落在 maskable 的中央 80% 直径安全区内。
const install = svg(`<rect width="100" height="100" fill="${MIST_BLUE}"/>${mark(WHITE, "translate(15 15) scale(.7)")}`);

await writeFile(`${publicDir}icon.svg`, `${favicon}\n`);
await writeFile(`${publicDir}logo.svg`, `${logo}\n`);

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  for (const [file, size] of [["app-icon-192.png", 192], ["app-icon-512.png", 512], ["apple-touch-icon.png", 180]]) {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(`<html><body style="margin:0">${install.replace("<svg ", `<svg width="${size}" height="${size}" `)}</body></html>`);
    await page.locator("svg").screenshot({ path: `${publicDir}${file}`, omitBackground: false });
  }
} finally {
  await browser.close();
}
console.log("brand icons written to public/");
