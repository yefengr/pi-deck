import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, test } from "vitest";
import { checkScenes, commitSceneStaging } from "../../../scripts/sync-pwa-scenes.mjs";
import { PWA_SCENES, scenePixelSize } from "./scene-manifest";

const sceneDirectory = fileURLToPath(new URL("./", import.meta.url));

describe("截图清单", () => {
  test("103 张图恰好存在，索引与生成结果相同", () => {
    expect(PWA_SCENES).toHaveLength(103);
    checkScenes();
  });

  test("每个 SceneId 有且只有一处静态采集调用", () => {
    const captures: string[] = [];
    for (const entry of readdirSync(sceneDirectory)) {
      if (!entry.endsWith(".scene.tsx")) continue;
      const source = ts.createSourceFile(entry, readFileSync(join(sceneDirectory, entry), "utf8"), ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "captureScene") {
          const [id] = node.arguments;
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
          if (!id || !ts.isStringLiteral(id)) throw new Error(`${entry}:${line + 1} 的 captureScene 必须直接传入 SceneId 字面量`);
          captures.push(id.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(captures.sort()).toEqual(PWA_SCENES.map(({ id }) => id).sort());
  });

  test("不完整的 staging 不改正式目录，也不生成索引", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-deck-scenes-check-"));
    try {
      const stage = join(root, "staging");
      const destination = join(root, "existing");
      mkdirSync(stage);
      mkdirSync(destination);
      writeFileSync(join(destination, "README.md"), "保留现有索引");
      writeFileSync(join(destination, "old.png"), "保留旧图");
      expect(() => commitSceneStaging(stage, destination)).toThrow(`缺少 ${PWA_SCENES.length} 项`);
      expect(readdirSync(stage)).toEqual([]);
      expect(readFileSync(join(destination, "old.png"), "utf8")).toBe("保留旧图");
      expect(readFileSync(join(destination, "README.md"), "utf8")).toBe("保留现有索引");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("只有全集和尺寸正确才替换旧图，清理孤儿并保留无关文件", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-deck-scenes-publish-"));
    try {
      const stage = join(root, "staging");
      const destination = join(root, "existing");
      mkdirSync(destination);
      const abandoned = "README.md.11111111-1111-4111-8111-111111111111.tmp";
      for (const name of ["README.md", "stale.png", ".DS_Store", abandoned, "keep.txt"]) writeFileSync(join(destination, name), "旧文件");
      const writeHeader = (path: string, width: number, height: number) => {
        const file = join(stage, path);
        mkdirSync(dirname(file), { recursive: true });
        // 守卫只检查 PNG 的文件头和像素尺寸，不依赖图片解码器。
        const header = Buffer.alloc(24);
        Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(header);
        header.writeUInt32BE(width, 16);
        header.writeUInt32BE(height, 20);
        writeFileSync(file, header);
      };
      for (const { path, layout } of PWA_SCENES) writeHeader(path, ...scenePixelSize(layout));
      writeFileSync(join(stage, "extra.png"), "不在本次清单");
      expect(() => commitSceneStaging(stage, destination)).toThrow(/多出 1 项：extra\.png/);
      rmSync(join(stage, "extra.png"));
      const first = PWA_SCENES[0];
      writeHeader(first.path, 1, 1);
      expect(() => commitSceneStaging(stage, destination)).toThrow(/PNG 尺寸或文件头无效/);
      expect(readFileSync(join(destination, "README.md"), "utf8")).toBe("旧文件");
      expect(readFileSync(join(destination, "stale.png"), "utf8")).toBe("旧文件");
      writeHeader(first.path, ...scenePixelSize(first.layout));
      expect(commitSceneStaging(stage, destination)).toBe(PWA_SCENES.length);
      checkScenes(destination);
      const remaining = readdirSync(destination);
      for (const removed of ["stale.png", ".DS_Store", abandoned]) expect(remaining).not.toContain(removed);
      expect(readFileSync(join(destination, "keep.txt"), "utf8")).toBe("旧文件");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
