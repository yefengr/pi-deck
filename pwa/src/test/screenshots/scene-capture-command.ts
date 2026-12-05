import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserCommand } from "vitest/node";
import { sceneById, type SceneId } from "./scene-manifest.ts";

type CaptureArgs = [id: SceneId, png: string];

declare module "vitest/browser" {
  interface BrowserCommands {
    writeScenePng: (...args: CaptureArgs) => Promise<void>;
  }
}

const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const stagingRoot = join(repositoryRoot, ".pi/tmp/pwa-scenes-staging");
const formalOutput = join(repositoryRoot, "docs/assets/pwa-scenes");
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function sceneCaptureCommand(run?: string): BrowserCommand<CaptureArgs, void> {
  // 每次 staging 运行须独占一个新目录，全部写入仅限该目录；直接定向重拍仍可覆盖正式图。
  if (run !== undefined && !slug.test(run)) {
    throw new Error("PI_DECK_SCENE_STAGING_RUN 必须是非空的小写短横线标识");
  }
  const output = run === undefined ? formalOutput : join(stagingRoot, run);
  // Vite 会再次读取配置，直到第一次真实采集才为运行独占目录。
  let stagingReady: Promise<void> | undefined;
  const captured = new Set<string>();
  return async (_context, id, png) => {
    const path = join(output, sceneById(id).path);
    if (captured.has(path)) throw new Error(`重复采集截图：${path}`);
    captured.add(path);
    if (run !== undefined) {
      stagingReady ??= mkdir(stagingRoot, { recursive: true }).then(() => mkdir(output));
      await stagingReady;
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, png, { encoding: "base64", flag: run === undefined ? "w" : "wx" });
  };
}
