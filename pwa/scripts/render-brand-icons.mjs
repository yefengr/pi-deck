#!/usr/bin/env node
// 生成 Pi Air 的简化 favicon、完整单色 Logo 与安装图标。
// 用法（在 pwa/ 下）：node scripts/render-brand-icons.mjs
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import brandMark from "../src/lib/ui/brand-mark.json" with { type: "json" };

const publicDir = fileURLToPath(new URL("../public/", import.meta.url));
const { p, i, air, foreground, background, logoTransform, favicon: small } = brandMark;
const attributes = (shape) => Object.entries(shape).map(([key, value]) => `${key}="${value}"`).join(" ");
const fullMark = `<path transform="${p.transform}" fill-rule="evenodd" d="${p.d}"/><path transform="${i.transform}" d="${i.d}"/>` +
  `<g transform="${air.transform}"><path fill-rule="evenodd" d="${air.a}"/><g transform="${air.irTransform}">` +
  `<circle ${attributes(air.dot)}/><rect ${attributes(air.stem)}/><path d="${air.r}"/></g></g>`;
const svg = (content) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${brandMark.viewBox}">${content}</svg>`;

// 只有浏览器标签用未平移的 P、i 和圆点；16px 下无法辨认 Air。
const favicon = svg(`<rect width="100" height="100" rx="14" fill="${background}"/><g fill="${foreground}" transform="${small.transform}">` +
  `<path fill-rule="evenodd" d="${p.d}"/><path d="${i.d}"/><circle ${attributes(small.dot)}/></g>`);
const logo = svg(`<g fill="currentColor" transform="${logoTransform}">${fullMark}</g>`);
// 安装图标交给系统裁角：雾蓝底满版，白标落在 maskable 的中央 80% 直径安全区内。
const install = svg(`<rect width="100" height="100" fill="${background}"/><g fill="${foreground}">${fullMark}</g>`);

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
