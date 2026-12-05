import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, closeSync, copyFileSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PWA_SCENE_GROUPS, PWA_SCENES, SCENE_VIEWPORTS, scenePixelSize } from "../src/test/screenshots/scene-manifest.ts";

const pwaRoot = fileURLToPath(new URL("../", import.meta.url));
const stagingRoot = fileURLToPath(new URL("../../.pi/tmp/pwa-scenes-staging/", import.meta.url));
export const sceneOutput = fileURLToPath(new URL("../../docs/assets/pwa-scenes/", import.meta.url));
const indexName = "README.md";
const runPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
const abandonedCopy = /(?:^|\/)(?:[\w-]+\.png|README\.md)\.[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.tmp$/u;

export function renderSceneReadme() {
  const dimensions = (layout) => {
    const { width, height } = SCENE_VIEWPORTS[layout].viewport;
    return `**${width} × ${height}**（PNG ${scenePixelSize(layout).join(" × ")}）`;
  };
  const lines = [
    "# Pi Deck PWA 界面截图",
    "",
    "<!-- 由 pwa/scripts/sync-pwa-scenes.mjs 根据 scene-manifest.ts 生成，请勿手工编辑。 -->",
    "",
    `涵盖工作区、设置、弹层、阅读器和异常状态，共 **${PWA_SCENES.length} 张**。桌面视口 ${dimensions("desktop")}，手机触屏视口 ${dimensions("mobile")}。点击链接查看原图。`,
    "",
    "本地 Chromium 运行实际 PWA 组件及合成数据，不连接真实设备、Relay 或模型，不读取个人配置。iOS 与 macOS 的安装图是应用内引导，不含原生弹窗；配对扫码不访问真实摄像头。手机触屏仿真不代替真机验收。",
  ];
  for (const [index, group] of PWA_SCENE_GROUPS.entries()) {
    lines.push("", `## ${index + 1}. ${group.label}`, "", "| 场景 | 桌面 | 手机触屏 |", "| --- | --- | --- |");
    for (const { label, scenes } of group.rows) {
      const column = (layout) => scenes.filter((scene) => scene.layout === layout)
        .map((scene) => `[${scene.label}](${group.id}/${scene.id}.png)`).join(" · ") || "—";
      lines.push(`| ${label} | ${column("desktop")} | ${column("mobile")} |`);
    }
  }
  lines.push("", "## 重新生成", "", "在仓库根目录运行：", "", "```sh", "pnpm --filter pwa screenshots:scenes", "```", "",
    "需要安装项目依赖及 Chromium（`pnpm --filter pwa exec playwright install chromium`）。全量重拍先写入独立 staging，校验场景全集和图片尺寸后才逐文件更新本目录。",
    "只重拍一组时，可直接运行 `pnpm --filter pwa exec vitest run --config vitest.scenes.config.ts settings.scene.tsx`（先构建协议包）；定向重拍只更新命中的 PNG，不重写索引或清理其他图片。",
    "",
    "截图独立于常规测试，也不覆盖单独维护的 README 宣传图。查看转场与连续操作可运行 `pnpm --filter pwa record:flows`，再打开 `.pi/tmp/pwa-recordings/index.html`。",
    "");
  return lines.join("\n");
}

function listFiles(root, prefix = "") {
  const dir = join(root, prefix);
  if (!lstatSync(dir).isDirectory()) throw new Error(`截图目录必须是实际目录：${dir}`);
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const relative = `${prefix ? `${prefix}/` : ""}${entry.name}`;
    if (entry.isDirectory()) return listFiles(root, relative);
    if (!entry.isFile()) throw new Error(`截图目录包含非常规文件：${relative}`);
    return [relative];
  });
}

function verifyPng(path, layout) {
  const header = Buffer.alloc(24);
  const fd = openSync(path, "r");
  try {
    const [width, height] = scenePixelSize(layout);
    if (readSync(fd, header) !== header.length || !header.subarray(0, 8).equals(pngSignature)
      || header.toString("ascii", 12, 16) !== "IHDR" || header.readUInt32BE(16) !== width || header.readUInt32BE(20) !== height) {
      throw new Error(`PNG 尺寸或文件头无效，应为 ${width}×${height}：${path}`);
    }
  } finally { closeSync(fd); }
}

export function validateScenePngs(root) {
  const expected = new Set(PWA_SCENES.map(({ path }) => path));
  if (expected.size !== PWA_SCENES.length || new Set(PWA_SCENES.map(({ id }) => id)).size !== PWA_SCENES.length) throw new Error("截图清单包含重复 ID 或路径");
  const present = new Set(listFiles(root).filter((path) => /\.png$/iu.test(path)));
  const missing = [...expected].filter((path) => !present.has(path));
  const extra = [...present].filter((path) => !expected.has(path));
  if (missing.length || extra.length) throw new Error(`截图集合不一致；缺少 ${missing.length} 项：${missing.join(", ")}；多出 ${extra.length} 项：${extra.join(", ")}`);
  for (const { path, layout } of PWA_SCENES) verifyPng(join(root, path), layout);
}

export function checkScenes(root = sceneOutput) {
  validateScenePngs(root);
  if (readFileSync(join(root, indexName), "utf8") !== renderSceneReadme()) throw new Error("截图 README 与清单生成结果不一致");
}

function copySceneFile(source, destination) {
  mkdirSync(dirname(destination), { recursive: true });
  const temp = `${destination}.${randomUUID()}.tmp`;
  try {
    copyFileSync(source, temp, constants.COPYFILE_EXCL);
    // 每个文件先写完整再替换；不把已存在的非空目录当作可原子替换文件。
    renameSync(temp, destination);
  } finally { rmSync(temp, { force: true }); }
}

export function commitSceneStaging(stage, destination = sceneOutput) {
  validateScenePngs(stage);
  writeFileSync(join(stage, indexName), renderSceneReadme());
  const existing = listFiles(destination);
  const paths = PWA_SCENES.map(({ path }) => path);
  for (const path of [...paths, indexName]) copySceneFile(join(stage, path), join(destination, path));
  const keep = new Set(paths);
  for (const path of existing) {
    if ((/\.png$/iu.test(path) && !keep.has(path)) || path.split("/").at(-1) === ".DS_Store" || abandonedCopy.test(path)) {
      rmSync(join(destination, path));
    }
  }
  return paths.length;
}

function stagePath(id) {
  if (typeof id !== "string" || !runPattern.test(id)) throw new Error("staging ID 必须是非空的小写短横线标识");
  return join(stagingRoot, id);
}

function main(args) {
  if (args.length === 1 && args[0] === "--check") {
    checkScenes();
    console.log(`${PWA_SCENES.length} 张截图与 README 一致`);
    return;
  }
  let id;
  if (args.length === 2 && args[0] === "--commit-staging") id = args[1];
  else if (args.length === 0) {
    id = `run-${Date.now()}-${randomUUID()}`;
    const result = spawnSync("pnpm", ["exec", "vitest", "run", "--config", "vitest.scenes.config.ts"], {
      cwd: pwaRoot, env: { ...process.env, PI_DECK_SCENE_STAGING_RUN: id }, stdio: "inherit",
    });
    if (result.status !== 0) throw new Error(`截图采集失败；正式目录保持原样。Staging: ${stagePath(id)}`, { cause: result.error });
  } else throw new Error("用法：sync-pwa-scenes.mjs [--check | --commit-staging <run-id>]");
  console.log(`已校验并更新 ${commitSceneStaging(stagePath(id))} 张截图与 README。Staging: ${stagePath(id)}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error); process.exitCode = 1; }
}
