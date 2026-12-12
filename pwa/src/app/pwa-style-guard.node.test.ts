// CSS 静态守卫：防止样式字面量回退，不替代盒模型、点击区域与行为测试。
// 只扫描 pwa/src 下的 CSS；TSX 中的 Mantine props、内联样式与 theme 字面量不在范围内。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const SOURCE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const THEME_FILE = "app/pwa-theme.css";
/** 通用间距档位（DESIGN「间距」）。gutter 20 不是档位。 */
const SPACING_SCALE = new Set([0, 4, 8, 12, 16, 24, 32, 48]);
/** 领域细档 2／6／10（DESIGN「间距」）。 */
const SPACING_DENSITY = new Set([2, 6, 10]);
/** 间距 token 的固定取值；只允许在主题文件定义，且不得漂移。 */
const SPACING_TOKENS = new Map([
  ["--pwa-space-2xs", 4],
  ["--pwa-space-xs", 8],
  ["--pwa-space-sm", 12],
  ["--pwa-space-md", 16],
  ["--pwa-space-lg", 24],
  ["--pwa-space-xl", 32],
  ["--pwa-space-2xl", 48],
  ["--pwa-space-pair", 2],
  ["--pwa-space-status", 6],
  ["--pwa-space-menu-pad", 12],
  ["--pwa-space-composer", 10],
]);
/** 通用圆角五档；气泡、Composer、Toast 与胶囊是专用圆角，只允许各自登记的选择器使用。 */
const RADIUS_TOKENS = new Map([
  ["--pwa-radius-xs", "4px"],
  ["--pwa-radius-md", "8px"],
  ["--pwa-radius-lg", "12px"],
  ["--pwa-radius-xl", "16px"],
  ["--pwa-radius-2xl", "24px"],
  ["--pwa-radius-bubble", "20px"],
  ["--pwa-radius-composer", "32px"],
  ["--pwa-radius-toast", "22px"],
  ["--pwa-radius-pill", "999px"],
]);
const RADIUS_VALUE = /^(?:0|50%|inherit|var\(--pwa-radius-(?:xs|md|lg|xl|2xl)\))$/;
/** 随指针类型切换的圆角：触控为胶囊，纯细指针为 8；只在主题与 pwa-controls.css 定义。 */
const INPUT_RADII = new Map([
  ["--pwa-button-radius", ["var(--pwa-radius-toast)", "var(--pwa-radius-md)"]],
  ["--pwa-chip-radius", ["var(--pwa-radius-pill)", "var(--pwa-radius-md)"]],
]);
/** 专用圆角 token → 允许使用的「文件 | 选择器」。 */
const DEDICATED_RADII = new Map([
  ["var(--pwa-radius-composer)", ["app/globals.css | .pwa-composer-card"]],
  ["var(--pwa-radius-bubble)", [
    "components/pwa/timeline-content.css | .pwa-message.user",
    "components/pwa/timeline-content.css | .pwa-user-bubble-frame",
    "app/workspace-shell.css | .pwa-root .pwa-skeleton-user",
  ]],
  ["var(--pwa-button-radius)", ["app/globals.css | .pwa-ui-scope .pwa-button"]],
  ["var(--pwa-chip-radius)", [
    "app/globals.css | .pwa-ui-scope .pwa-composer-model::before",
    "app/globals.css | .pwa-operation-notifications .pwa-toast-action::before",
    "app/workspace-shell.css | .pwa-root .pwa-composer-hint-action::before",
  ]],
  ["var(--pwa-radius-toast)", ["app/globals.css | .pwa-operation-notifications .pwa-operation-notification", "app/globals.css | .pwa-status-error"]],
  ["var(--pwa-radius-pill)", [
    "app/globals.css | .pwa-ui-scope .pwa-button.pwa-latest-button",
    "app/workspace-navigation.css | .pwa-root .pwa-presence-label, .pwa-root .pwa-current-label",
    "app/session-status.css | .pwa-root .pwa-session-status-level",
  ]],
]);
/** 边框与轮廓宽度只用细线。 */
const BORDER_WIDTHS = new Set([0, 1, 2, 3]);
const SPACING_PROPERTY = /^(?:(?:scroll-)?(?:margin|padding)(?:-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?)?|(?:row-|column-)?gap)$/;
/** 名称含间距语义的自定义属性，例如 --pwa-timeline-pad-bottom。 */
const SPACING_CUSTOM_PROPERTY = /^--pwa-(?!space-)[a-z0-9-]*(?:pad|gap|margin|inset)[a-z0-9-]*$/;
const BORDER_WIDTH_PROPERTY = /^(?:border|outline)(?:-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?)?(?:-width)?$/;
const HEX_COLOR = /#[0-9a-f]{3,8}\b/i;
/** 派生色只在主题文件定义成 token（如 --pwa-error-line）。 */
const COLOR_MIX = /color-mix\(/i;
/** 函数写法的颜色（rgb、hsl 等）同 hex 一样只在主题文件出现。 */
const FUNCTIONAL_COLOR = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(/i;
/** opacity 只写动效端点 0／1 或引用 --pwa-opacity-* token。 */
const OPACITY_VALUE = /^(?:0|1|var\(--pwa-opacity-[a-z]+(?:-[a-z]+)*\))(?:\s*!important)?$/;
const MOTION_PROPERTY = /^(?:transition|animation)(?:-(?:duration|delay|timing-function))?$/;
/** 非零时长字面量；时长只引用 --pwa-duration-*（DESIGN「动效时长」）。 */
const DURATION_LITERAL = /(?<![\w.-])(\d*\.?\d+)m?s\b/g;
/** 曲线只引用 --pwa-ease-*；linear 只允许用于无限循环。 */
const EASING_LITERAL = /cubic-bezier\(|steps\(|\bease(?:-in|-out|-in-out)?\b/;
/** 字号只引用档位 token；输入框以 max(16px, …) 保证移动浏览器不缩放（DESIGN「基础层」）。 */
const FONT_SIZE_VALUE = /^(?:inherit|var\(--pwa-text-[a-z]+\)|max\(16px, var\(--pwa-text-[a-z]+\)\))(?:\s*!important)?$/;
const FONT_WEIGHT_VALUE = /^(?:inherit|var\(--pwa-weight-(?:regular|strong)\))(?:\s*!important)?$/;
/** font 简写去掉字重、字号、行高与字体族 token 后，只应剩下分隔用的空白与 `/`。 */
const FONT_SHORTHAND_TOKEN = /var\(--pwa-(?:weight|text|leading|font)-[a-z]+\)/g;
/** translate 函数与 translate 属性；位移距离只引用 token 或按自身尺寸取百分比（DESIGN「动效」）。 */
const TRANSLATE_FUNCTION = /\btranslate(?:X|Y|Z|3d)?\(/g;
/** 44px 点击区只由 --pwa-hit-target 定义（DESIGN「按钮尺寸」）。 */
const HIT_TARGET_LITERAL = /(?<![\d.])44px/;

type Declaration = { file: string; selector: string; property: string; value: string };
type Exception = { file: string; selector: string; property: string; values: number[]; reason: string };

const OPTICAL = "1px 光学校正或读屏隐藏（.pwa-sr-only 同款）";
const ALIGN = "负外边距让可见文字或图标与内容边缘对齐，或抵消点击区／gutter 超出视觉的部分";

/** 已登记的非档位、非细档间距；数值不在 values 中或登记失效都会失败。新增时同步 DESIGN。 */
const EXCEPTIONS: Exception[] = [
  { file: "app/globals.css", selector: ".pwa-sr-only", property: "margin", values: [-1], reason: OPTICAL },
  { file: "app/globals.css", selector: ".pwa-message-list", property: "--pwa-timeline-pad-bottom", values: [88], reason: "消息区底部为浮动「最新」入口预留" },
  { file: "app/workspace-shell.css", selector: ".pwa-root .pwa-composer-hint-action", property: "margin-block", values: [-10], reason: ALIGN },
  { file: "app/globals.css", selector: ".pwa-ui-scope .pwa-root .pwa-button.pwa-settings-back", property: "margin-left", values: [-8], reason: ALIGN },
  { file: "app/globals.css", selector: ".pwa-ui-scope :is(.pwa-pairing-head, .pwa-rename-head, .pwa-confirm-head) > .mantine-Modal-close", property: "margin", values: [-10], reason: ALIGN },
  { file: "app/globals.css", selector: ".pwa-field-error svg", property: "margin-top", values: [1], reason: OPTICAL },
  { file: "app/globals.css", selector: ".pwa-runtime-notice .pwa-runtime-notice-dismiss", property: "margin", values: [-4], reason: ALIGN },
  { file: "app/globals.css", selector: ".pwa-app-shell[data-compact-height] .pwa-runtime-notice-fallback .pwa-runtime-notice-description", property: "margin", values: [-1], reason: OPTICAL },
  { file: "app/workspace-shell.css", selector: ".pwa-root[data-sidebar-collapsed] .pwa-title-bar", property: "padding-left", values: [56], reason: "收起侧栏后标题区避让展开入口（8＋44＋4），另加左安全区" },
  { file: "dev/ui-states.css", selector: ".pwa-root.pwa-ui-states .pwa-ui-states-frame[data-collapsed] .pwa-title-bar", property: "padding-left", values: [56], reason: "展厅复现正式规则：收起侧栏后标题区避让展开入口（8＋44＋4）" },
  { file: "app/workspace-shell.css", selector: ".pwa-root .pwa-workspace-state", property: "padding", values: [260], reason: "主区空状态顶部 clamp(48px, 24dvh, 260px) 的上限" },
  { file: "components/pwa/attachment-cards.css", selector: ".pwa-attachment-meta", property: "gap", values: [3], reason: "附件卡片 58 高的领域密度" },
  { file: "components/pwa/published-files.css", selector: ".pwa-root .pwa-published-placeholder", property: "padding", values: [20], reason: "媒体占位区留白" },
  { file: "components/pwa/published-files.css", selector: ".pwa-root .pwa-file-image-stage", property: "padding", values: [20], reason: "图片舞台留白，避免图片贴边" },
  { file: "components/pwa/timeline-content.css", selector: ".pwa-markdown ul, .pwa-markdown ol", property: "padding-left", values: [20], reason: "Markdown 列表缩进" },
  { file: "components/pwa/timeline-content.css", selector: ".pwa-markdown code", property: "padding", values: [1], reason: OPTICAL },
  { file: "components/pwa/timeline-content.css", selector: ".pwa-ui-scope .pwa-icon-button.pwa-code-copy", property: "margin-block", values: [-4], reason: ALIGN },
  { file: "components/pwa/timeline-row.css", selector: ".pwa-timeline-chevron", property: "margin-inline-end", values: [-5], reason: ALIGN },
  { file: "components/pwa/timeline-content.css", selector: ".pwa-ui-scope .pwa-button.pwa-delivery-action", property: "margin-inline-end", values: [-8], reason: ALIGN },
  { file: "components/pwa/timeline-content.css", selector: ".pwa-ui-scope .pwa-icon-button.pwa-delivery-action", property: "margin-inline-end", values: [-14], reason: ALIGN },
];

type HoverRule = { file: string; selector: string };
/** 不在 @media (hover: hover) 内的 :hover 规则只允许取消 Mantine 默认悬停或保持选中态；登记失效会失败。 */
const HOVER_OVERRIDES: (HoverRule & { reason: string })[] = [
  { file: "app/globals.css", selector: ".pwa-ui-scope .pwa-composer .pwa-composer-input, .pwa-ui-scope .pwa-composer .pwa-composer-input:hover, .pwa-ui-scope .pwa-composer .pwa-composer-input:focus, .pwa-ui-scope .pwa-composer .pwa-composer-input:focus-within", reason: "取消 Mantine 输入框的悬停与聚焦样式" },

  { file: "app/workspace-navigation.css", selector: ".pwa-root .pwa-computer-select:hover, .pwa-root .pwa-computer-select:active, .pwa-root .pwa-computer-select[data-active], .pwa-root .pwa-computer-select[data-active]:hover, .pwa-root .pwa-computer-select[data-active]:active", reason: "取消 Mantine NavLink 悬停底色，由外层卡片负责" },
];

function cssFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return cssFiles(path);
    return path.endsWith(".css") ? [path] : [];
  });
}

/** 逐条提取声明：去掉注释后按最内层花括号分块，选择器取 `;` 之后的部分（排除 @import 等语句）。 */
function declarations(): Declaration[] {
  return cssFiles(SOURCE_ROOT).sort().flatMap((path) => {
    const file = relative(SOURCE_ROOT, path);
    const text = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    return [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap((block) => {
      const selector = block[1].split(";").at(-1)!.trim().replace(/\s+/g, " ");
      return block[2].split(";").flatMap((raw) => {
        const colon = raw.indexOf(":");
        if (colon < 0) return [];
        return [{ file, selector, property: raw.slice(0, colon).trim(), value: raw.slice(colon + 1).trim() }];
      });
    });
  });
}

/** 逐字符跟踪花括号栈，找出外层没有 @media (hover: hover) 的 :hover 规则。 */
function hoverRulesOutsideHoverMedia(): HoverRule[] {
  return cssFiles(SOURCE_ROOT).sort().flatMap((path) => {
    const file = relative(SOURCE_ROOT, path);
    const text = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const stack: string[] = [];
    const found: HoverRule[] = [];
    let head = "";
    for (const char of text) {
      if (char === "{") {
        const selector = head.trim().replace(/\s+/g, " ");
        if (!selector.startsWith("@") && selector.includes(":hover") && !stack.some((outer) => /\(hover:\s*hover\)/.test(outer))) found.push({ file, selector });
        stack.push(selector);
        head = "";
      } else if (char === "}") {
        stack.pop();
        head = "";
      } else if (char === ";") {
        head = "";
      } else {
        head += char;
      }
    }
    return found;
  });
}

/** 取出 translate 函数的完整参数（含嵌套 calc、var）；translate 属性取整个值。 */
function translateArguments(property: string, value: string): string[] {
  if (property === "translate") return [value];
  return [...value.matchAll(TRANSLATE_FUNCTION)].map((match) => {
    const start = match.index + match[0].length;
    let depth = 1;
    let end = start;
    for (; end < value.length && depth > 0; end++) {
      if (value[end] === "(") depth++;
      else if (value[end] === ")") depth--;
    }
    return value.slice(start, end - 1);
  });
}

const pxValues = (value: string) => [...value.matchAll(/(-?\d*\.?\d+)px/g)].map((match) => Number(match[1]));
const keyOf = (entry: { file: string; selector: string; property: string }) => `${entry.file} | ${entry.selector} | ${entry.property}`;
const isApprovedSpacing = (value: number) => value >= 0 && (SPACING_SCALE.has(value) || SPACING_DENSITY.has(value));
const isSpacingDeclaration = (property: string) => SPACING_PROPERTY.test(property) || SPACING_CUSTOM_PROPERTY.test(property);

describe("CSS static guard", () => {
  const all = declarations();

  test("finds declarations in every stylesheet", () => {
    expect(new Set(all.map((entry) => entry.file)).size).toBe(cssFiles(SOURCE_ROOT).length);
  });

  test("hex colors appear only in the theme tokens", () => {
    const offenders = all.filter((entry) => entry.file !== THEME_FILE && HEX_COLOR.test(entry.value)).map(keyOf);
    expect(offenders).toEqual([]);
  });

  test("production derived colors are defined once as theme tokens", () => {
    // 历史开发评审样式保留当时的对照取色，与圆角守卫同样不受限制。
    const offenders = all.filter((entry) => entry.file !== THEME_FILE && !entry.file.startsWith("dev/") && COLOR_MIX.test(entry.value)).map(keyOf);
    expect(offenders).toEqual([]);
  });

  test("opacity syntax accepts compound theme token names but rejects literal intermediate values", () => {
    // test-state 仅作为语法夹具，保留复合名称覆盖，不依赖某个生产 token 是否仍被消费。
    for (const value of ["0", "1", "var(--pwa-opacity-breathe)", "var(--pwa-opacity-test-state) !important"]) {
      expect(OPACITY_VALUE.test(value), value).toBe(true);
    }
    for (const value of ["0.48", "48%", "var(--pwa-running)", "var(--pwa-opacity--breathe)", "var(--pwa-opacity-test-state, 0.48)"]) {
      expect(OPACITY_VALUE.test(value), value).toBe(false);
    }
  });

  test("production functional colors and element opacities come from theme tokens", () => {
    // 半透明色与中间透明度只在主题文件按透明度刻度定义（DESIGN「透明度」）；动效端点 0／1 可直接写。
    const offenders = all.filter((entry) => entry.file !== THEME_FILE && !entry.file.startsWith("dev/")).filter(({ property, value }) =>
      FUNCTIONAL_COLOR.test(value) || (property === "opacity" && !OPACITY_VALUE.test(value))).map((entry) => `${keyOf(entry)}: ${entry.value}`);
    expect(offenders).toEqual([]);
  });

  test("production motion references duration and easing tokens, with linear only for infinite loops", () => {
    const offenders = all.filter((entry) => entry.file !== THEME_FILE && !entry.file.startsWith("dev/") && MOTION_PROPERTY.test(entry.property))
      .filter((entry) => {
        const bare = entry.value.replace(/var\([^)]*\)/g, "");
        const literal = [...bare.matchAll(DURATION_LITERAL)].some((match) => Number(match[1]) !== 0);
        const easing = EASING_LITERAL.test(bare) || (/\blinear\b/.test(bare) && !/\binfinite\b/.test(bare));
        return literal || easing;
      }).map((entry) => `${keyOf(entry)}: ${entry.value}`);
    expect(offenders).toEqual([]);
  });

  test("production translate distances reference shift tokens or percentages", () => {
    const offenders = all.filter((entry) => entry.file !== THEME_FILE && !entry.file.startsWith("dev/"))
      .filter((entry) => translateArguments(entry.property, entry.value).some((args) => pxValues(args).some((value) => value !== 0)))
      .map((entry) => `${keyOf(entry)}: ${entry.value}`);
    expect(offenders).toEqual([]);
  });

  test("translate scanner reads nested arguments and allows zero, percentages and tokens", () => {
    const distances = (property: string, value: string) => translateArguments(property, value).flatMap(pxValues);
    expect(distances("transform", "translateY(calc(6px * var(--pwa-motion-shift))) scale(0.9)")).toEqual([6]);
    expect(distances("transform", "translate(-50%, -50%) translateX(0px)")).toEqual([0]);
    expect(distances("transform", "translateY(calc(var(--pwa-overlay-shift) * var(--pwa-motion-shift)))")).toEqual([]);
    expect(distances("translate", "0 -4px")).toEqual([-4]);
  });

  test("production font sizes and weights reference typography tokens", () => {
    const offenders = all.filter((entry) => entry.file !== THEME_FILE && !entry.file.startsWith("dev/")).filter(({ property, value }) => {
      if (property === "font-size") return !FONT_SIZE_VALUE.test(value);
      if (property === "font-weight") return !FONT_WEIGHT_VALUE.test(value);
      if (property !== "font" || value === "inherit") return false;
      return !value.includes("var(--pwa-text-") || /[^\s/]/.test(value.replace(FONT_SHORTHAND_TOKEN, ""));
    }).map((entry) => `${keyOf(entry)}: ${entry.value}`);
    expect(offenders).toEqual([]);
  });

  test("production hit areas reference the hit target token instead of 44px", () => {
    const offenders = all.filter((entry) => entry.file !== THEME_FILE && !entry.file.startsWith("dev/") && HIT_TARGET_LITERAL.test(entry.value))
      .map((entry) => `${keyOf(entry)}: ${entry.value}`);
    expect(offenders).toEqual([]);
  });

  test("spacing uses the scale, a density value, or a registered selector and property exception", () => {
    const exceptions = new Map(EXCEPTIONS.map((exception) => [keyOf(exception), exception]));
    const offenders = all.filter((entry) => isSpacingDeclaration(entry.property)).flatMap((entry) => {
      const allowed = exceptions.get(keyOf(entry))?.values ?? [];
      const outside = pxValues(entry.value).filter((value) => !isApprovedSpacing(value) && !allowed.includes(value));
      return outside.length ? [`${keyOf(entry)}: ${outside.join(", ")}px`] : [];
    });
    expect(offenders).toEqual([]);
  });

  test("every registered exception still matches a declaration and an unapproved value", () => {
    const stale = EXCEPTIONS.filter((exception) => !all.some((entry) => keyOf(entry) === keyOf(exception)
      && exception.values.every((value) => pxValues(entry.value).includes(value)))).map(keyOf);
    expect(stale).toEqual([]);
    expect(EXCEPTIONS.every((exception) => exception.reason.length > 0)).toBe(true);

    const unnecessary = EXCEPTIONS.filter((exception) => exception.values.every(isApprovedSpacing)).map(keyOf);
    expect(unnecessary).toEqual([]);
  });

  test("spacing tokens are defined once with their documented values", () => {
    const definitions = all.filter((entry) => entry.property.startsWith("--pwa-space-"));
    const offenders = definitions.flatMap((entry) => {
      const expected = SPACING_TOKENS.get(entry.property);
      const actual = pxValues(entry.value);
      if (entry.file !== THEME_FILE) return [`${keyOf(entry)}: defined outside theme`];
      if (expected === undefined) return [`${keyOf(entry)}: unknown token`];
      return actual.length === 1 && actual[0] === expected ? [] : [`${keyOf(entry)}: ${entry.value}`];
    });
    const duplicates = definitions.filter((entry, index) => definitions.findIndex((other) => keyOf(other) === keyOf(entry)) !== index).map(keyOf);
    expect(offenders).toEqual([]);
    expect(duplicates).toEqual([]);
    expect(new Set(definitions.map((entry) => entry.property)).size).toBe(SPACING_TOKENS.size);
  });

  test("radius tokens are defined once with the shared sizes and the dedicated bubble, Composer, Toast and pill sizes", () => {
    const definitions = all.filter((entry) => entry.property.startsWith("--pwa-radius-"));
    const offenders = definitions.filter((entry) => entry.file !== THEME_FILE
      || RADIUS_TOKENS.get(entry.property) !== entry.value).map(keyOf);
    expect(offenders).toEqual([]);
    for (const token of RADIUS_TOKENS.keys()) {
      expect(definitions.filter((entry) => entry.property === token), token).toHaveLength(1);
    }
  });

  test("production radii use shared tokens, edge or circle geometry, with dedicated radii isolated", () => {
    const offenders = all.filter((entry) => !entry.file.startsWith("dev/")
      && entry.property.includes("radius") && !entry.property.startsWith("--pwa-radius-") && !INPUT_RADII.has(entry.property)).filter((entry) => {
      const value = entry.value.replace(/\s*!important$/, "");
      const dedicated = DEDICATED_RADII.get(value);
      if (dedicated) return entry.property !== "border-radius" || !dedicated.includes(`${entry.file} | ${entry.selector}`);
      return !value.split(/\s+/).every((part) => RADIUS_VALUE.test(part));
    }).map(keyOf);
    expect(offenders).toEqual([]);
    // 登记失效（选择器改名或不再使用）同样失败。
    for (const [value, selectors] of DEDICATED_RADII) {
      for (const selector of selectors) {
        expect(all.some((entry) => `${entry.file} | ${entry.selector}` === selector && entry.property === "border-radius" && entry.value === value), `${value} ${selector}`).toBe(true);
      }
    }
  });

  test("new-session target tray reuses queued-panel geometry and removes the grouped target capsule", () => {
    const file = "components/pwa/chat-workspace.css";
    const value = (selector: string, property: string) => all.find((entry) => entry.file === file && entry.selector === selector && entry.property === property)?.value;
    const panel = ".pwa-root .pwa-chat-target-tray";
    expect(value(panel, "background")).toBe("var(--pwa-panel)");
    expect(value(panel, "border")).toBe("var(--pwa-hairline) solid var(--pwa-edge)");
    expect(value(panel, "border-radius")).toBe("var(--pwa-radius-xl)");
    const overlap = ".pwa-root .pwa-composer > .pwa-chat-target-tray-slot > .pwa-chat-target-tray";
    expect(value(overlap, "margin")).toBe("0 var(--pwa-space-xs) calc(-1 * var(--pwa-radius-composer))");
    expect(value(overlap, "padding-bottom")).toBe("var(--pwa-radius-composer)");
    expect(value(".pwa-root .pwa-chat-target-computer", "flex")).toBe("0 1 auto");
    expect(value(".pwa-root .pwa-chat-target-computer", "max-width")).toBe("45%");
    expect(value(".pwa-root .pwa-chat-target-project", "flex")).toBe("1 1 0");
    expect(value(".pwa-root .pwa-chat-target-project", "min-width")).toBe("0");
    expect(value(".pwa-root .pwa-chat-target-trigger", "min-height")).toBe("var(--pwa-hit-target)");
    expect(value(".pwa-root .pwa-chat-target-menu", "max-height")).toContain("var(--pwa-chat-target-available-height");
    expect(value(".pwa-root .pwa-chat-target-menu", "overflow")).toBe("auto");
    const retiredSelector = /\.pwa-chat-(?:target(?:-arrow|-panel)?|projects|project-group|project-check)(?![\w-])/;
    expect(all.filter((entry) => entry.file === file && retiredSelector.test(entry.selector))).toEqual([]);
  });

  test("button and inline action radii switch with the pointer type only in the theme and control density rules", () => {
    const definitions = all.filter((entry) => INPUT_RADII.has(entry.property));
    const offenders = definitions.filter((entry) => ![THEME_FILE, "app/pwa-controls.css"].includes(entry.file)
      || !INPUT_RADII.get(entry.property)!.includes(entry.value)).map(keyOf);
    expect(offenders).toEqual([]);
    for (const [token, values] of INPUT_RADII) {
      // 主题默认按触控取胶囊；pwa-controls.css 在纯细指针时改为 8，存在粗指针时改回。
      expect(definitions.filter((entry) => entry.property === token).map((entry) => `${entry.file} ${entry.value}`), token)
        .toEqual([`app/pwa-controls.css ${values[1]}`, `app/pwa-controls.css ${values[0]}`, `${THEME_FILE} ${values[0]}`]);
    }
  });

  test("image radii follow display roles rather than their content source", () => {
    const roles = [
      ["components/pwa/attachment-cards.css", ".pwa-attachment-thumb", "xs"],
      ["app/queued-messages.css", ".pwa-queued-message-images img", "xs"],
      ["components/pwa/timeline-content.css", ".pwa-message-image", "lg"],
      ["components/pwa/timeline-content.css", ".pwa-markdown img", "lg"],
      ["components/pwa/tool-reader.css", ".pwa-root .pwa-tool-output-image", "lg"],
      ["components/pwa/published-files.css", ".pwa-root .pwa-published-image", "lg"],
      ["components/pwa/published-files.css", ".pwa-root .pwa-published-image img", "lg"],
      ["components/pwa/published-files.css", ".pwa-root .pwa-file-image-stage img", "lg"],
      ["components/pwa/published-files.css", ".pwa-root .pwa-published-image-transition", "lg"],
    ] as const;
    for (const [file, selector, size] of roles) {
      const matches = all.filter((entry) => entry.file === file && entry.selector === selector && entry.property === "border-radius");
      expect(matches, `${file}: ${selector}`).toHaveLength(1);
      expect(matches[0].value).toBe(`var(--pwa-radius-${size})`);
    }
  });

  test("hover feedback stays inside @media (hover: hover) except registered overrides", () => {
    const key = (rule: HoverRule) => `${rule.file} | ${rule.selector}`;
    const allowed = new Set(HOVER_OVERRIDES.map(key));
    const found = hoverRulesOutsideHoverMedia();
    expect(found.map(key).filter((rule) => !allowed.has(rule))).toEqual([]);
    const present = new Set(found.map(key));
    expect(HOVER_OVERRIDES.map(key).filter((rule) => !present.has(rule))).toEqual([]);
  });

  test("timeline reading slots and compact controls stay separate from regular buttons", () => {
    const files = ["components/pwa/timeline-row.css", "components/pwa/process-group.css", "components/pwa/timeline-content.css"];
    const rows = all.filter(entry => files.includes(entry.file));
    expect(rows.filter(entry => /--pwa-timeline-(?:target|overflow)/.test(`${entry.property} ${entry.value}`))).toEqual([]);
    expect(rows.find(entry => entry.property === "--pwa-timeline-slot")?.value).toBe("calc(var(--pwa-text-body) * var(--pwa-leading-body))");
    expect(rows.find(entry => entry.property === "--pwa-timeline-action")?.value).toBe("max(var(--pwa-timeline-slot), var(--pwa-timeline-action-min))");
    const copy = rows.filter(entry => entry.selector === ".pwa-ui-scope .pwa-icon-button.pwa-turn-copy");
    for (const dimension of ["width", "height"]) expect(copy.find(entry => entry.property === dimension)?.value).toBe("var(--pwa-timeline-action)");
    const head = rows.filter(entry => entry.selector === ".pwa-root .pwa-process-group > button.pwa-process-head");
    expect(head.find(entry => entry.property === "min-height")?.value).toBe("var(--pwa-timeline-slot)");
    expect(head.find(entry => entry.property === "line-height")?.value).toBe("var(--pwa-timeline-slot)");
    expect(head.filter(entry => /margin|border|opacity/.test(entry.property))).toEqual([]);
    expect(rows.find(entry => entry.selector === ".pwa-root .pwa-process-group .pwa-process-entries" && entry.property === "padding")?.value).toBe("var(--pwa-space-pair)");
    const processActions = /\.pwa-(?:timeline-toggle|process-head|tool-action|thinking-process-row-action)(?![\w-])/;
    const backgrounds = all.filter(entry => processActions.test(entry.selector) && /^background(?:-color)?$/.test(entry.property));
    expect(backgrounds.filter(entry => entry.value !== "transparent").map(keyOf)).toEqual([]);
  });

  test("disabled controls keep the default cursor instead of not-allowed", () => {
    // 禁用已由 disabled-bg 与 secondary 表达；与系统控件一致，禁用时不换成禁止光标。
    const offenders = all.filter((entry) => !entry.file.startsWith("dev/") && entry.property === "cursor" && entry.value.includes("not-allowed")).map(keyOf);
    expect(offenders).toEqual([]);
  });

  test("border and outline widths stay hairline", () => {
    const offenders = all.filter((entry) => BORDER_WIDTH_PROPERTY.test(entry.property))
      .filter((entry) => pxValues(entry.value).some((value) => !BORDER_WIDTHS.has(value))).map(keyOf);
    expect(offenders).toEqual([]);
  });

  test("the hairline is 1px by default and 0.5px only under the measured flag, defined only in the theme", () => {
    // 0.5px 不按屏幕密度媒体查询启用：Chromium 会把它画成 1px，只有 lib/ui/hairline.ts 实测通过时才打标记。
    const definitions = all.filter((entry) => entry.property === "--pwa-hairline");
    expect(definitions.map((entry) => `${entry.file} | ${entry.selector} | ${entry.value}`).sort()).toEqual([
      `${THEME_FILE} | :root | 1px`,
      `${THEME_FILE} | :root[data-pwa-hairline] | 0.5px`,
    ]);
    for (const role of ["separator", "edge"]) {
      const tiers = all.filter((entry) => entry.property === `--pwa-${role}`);
      expect(tiers.map((entry) => `${entry.file} | ${entry.selector} | ${entry.value}`).sort()).toEqual([
        `${THEME_FILE} | :root | var(--pwa-${role}-regular)`,
        `${THEME_FILE} | :root[data-pwa-hairline] | var(--pwa-${role}-hairline)`,
      ]);
    }
  });

  test("production tables keep the separate border model so hairlines survive WebKit", () => {
    // WebKit 在 border-collapse: collapse 下画不出 0.5px 边框，iOS 上表格格线会整行消失。
    const offenders = all.filter((entry) => !entry.file.startsWith("dev/") && entry.property === "border-collapse" && entry.value !== "separate")
      .map((entry) => `${keyOf(entry)}: ${entry.value}`);
    expect(offenders).toEqual([]);
  });

  test("production hairlines pair the hairline width with the separator or edge color", () => {
    // 发丝线只配行间分隔色或浮层外框色；控件轮廓、选中描边与状态边框仍用 1px，不借用发丝线。
    // 运行时提示经 Mantine Alert 的 --alert-bd 取外框色。
    const offenders = all.filter((entry) => !entry.file.startsWith("dev/") && entry.file !== THEME_FILE
      && /^border(?:-(?:top|right|bottom|left))?$/.test(entry.property) && entry.value.includes("var(--pwa-hairline)")
      && !/var\(--(?:pwa-separator|pwa-edge|alert-bd)\)/.test(entry.value))
      .map((entry) => `${keyOf(entry)}: ${entry.value}`);
    expect(offenders).toEqual([]);
  });

  test("embedded cards take their fill and shape from the shared card rule", () => {
    // 卡片底只由公共规则引用，页面只改写 token；各卡片的布局类不再自己写底色、描边或圆角。
    const production = all.filter((entry) => !entry.file.startsWith("dev/") && entry.file !== THEME_FILE);
    expect(production.filter((entry) => entry.value.includes("var(--pwa-card)")).map(keyOf)).toEqual([
      "app/globals.css | :is(.pwa-root, .pwa-startup-error) .pwa-card | background",
    ]);
    expect(production.filter((entry) => entry.property === "--pwa-card").map((entry) => `${keyOf(entry)}: ${entry.value}`)).toEqual([
      "app/globals.css | .pwa-root .pwa-settings-page | --pwa-card: var(--pwa-surface)",
    ]);
    const layoutOnly = [".pwa-root .pwa-settings-group", ".pwa-startup-card", ".pwa-root .pwa-choose-pi-list .pwa-nav-session"];
    const offenders = production.filter((entry) => layoutOnly.includes(entry.selector) && /^(?:background(?:-color)?|border(?:-radius)?|box-shadow)$/.test(entry.property)).map(keyOf);
    expect(layoutOnly.every((selector) => production.some((entry) => entry.selector === selector))).toBe(true);
    expect(offenders).toEqual([]);
  });
});
