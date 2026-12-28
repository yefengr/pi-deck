import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ColorSchemeScript } from "@mantine/core";
import { RELEASE_SHELL_MESSAGE, versionPath } from "../src/release/resource-paths.ts";
import { APPEARANCE_STORAGE_KEY, DARK_SCHEME_QUERY, DARK_THEME_COLOR, LIGHT_THEME_COLOR } from "../src/lib/ui/appearance.ts";
import { startupImageLinks } from "./startup-images.mjs";

const DEFAULT_RELAY_META = '<meta name="pi-air-default-relay-url" content="ws://127.0.0.1:3000" />';
const MULTIVERSION_RELAY_META = '<meta name="pi-air-default-relay-url" content="wss://air-relay.yefengr.cn" />';
const PRODUCT_MODULE = '<script type="module" src="/src/main.tsx"></script>';
const MANIFEST = "/manifest.webmanifest";
const STARTUP_SLOT = "<!-- startup-images -->";
const APPEARANCE_SLOT = "<!-- color-scheme -->";

// 复用 Mantine 已恢复的外观；存储不可用时与 CSS 一样退回系统偏好。
const themeColorScript = `(() => {
  const scheme = document.documentElement.getAttribute("data-mantine-color-scheme");
  const dark = scheme === "dark" || (scheme !== "light" && window.matchMedia(${JSON.stringify(DARK_SCHEME_QUERY)}).matches);
  const color = dark ? ${JSON.stringify(DARK_THEME_COLOR)} : ${JSON.stringify(LIGHT_THEME_COLOR)};
  document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => { meta.content = color; });
})();`;

function appearanceMarkup() {
  const colorSchemeScript = renderToStaticMarkup(createElement(ColorSchemeScript, {
    defaultColorScheme: "auto",
    localStorageKey: APPEARANCE_STORAGE_KEY,
  }));
  return `${colorSchemeScript}<script>${themeColorScript}</script>`;
}

function replaceSlot(html, slot, contents) {
  if (html.indexOf(slot) === -1 || html.indexOf(slot) !== html.lastIndexOf(slot)) {
    throw new Error(`HTML 入口必须包含唯一占位：${slot}`);
  }
  return html.replace(slot, () => contents);
}

/**
 * @param {string} html
 * @param {number} [id]
 */
export function renderProductHtml(html, id) {
  let links = startupImageLinks();
  if (id !== undefined) {
    html = replaceSlot(html, DEFAULT_RELAY_META, MULTIVERSION_RELAY_META);
    // Vite 已重写 public 资源链接；只有 manifest 继续使用固定安装入口。
    html = replaceSlot(html, `href="${versionPath(id, MANIFEST.slice(1))}"`, `href="${MANIFEST}"`);
    links = links.replaceAll('href="/startup/', `href="${versionPath(id, "startup/")}`);
    return replaceSlot(replaceSlot(html, APPEARANCE_SLOT, appearanceMarkup()), STARTUP_SLOT, links);
  }
  return html.replace(APPEARANCE_SLOT, () => appearanceMarkup()).replace(STARTUP_SLOT, () => links);
}

export function renderShellHtml(template, selector, legacyHtml) {
  // 恶意或不兼容的 raw-text 序列不能跨出脚本元素；不改写任意打包后的 JS 语法。
  if (!selector.trim() || /<!--|<\/script(?=[\s/>])/i.test(selector)) {
    throw new Error("版本选择器不是安全的内联脚本");
  }
  const legacy = legacyHtml === undefined ? "" : `window.__PI_AIR_LEGACY_HTML__=${JSON.stringify(legacyHtml)
    .replace(/[<\u2028\u2029]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`)};\n`;
  let html = replaceSlot(template, DEFAULT_RELAY_META, MULTIVERSION_RELAY_META);
  // 壳的固定入口不依赖任何构建目录；iOS 启动图由实际产品版本链接。
  html = replaceSlot(html, STARTUP_SLOT, "");
  html = replaceSlot(html, APPEARANCE_SLOT, appearanceMarkup());
  return replaceSlot(html, PRODUCT_MODULE, `<!-- ${RELEASE_SHELL_MESSAGE} -->\n    <script>\n${legacy}${selector}\n</script>`);
}
