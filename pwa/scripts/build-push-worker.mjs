import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const PWA_ROOT = fileURLToPath(new URL("../", import.meta.url));
export const pwaAlias = { "@": join(PWA_ROOT, "src") };

/** @param {string} entry @param {Record<string, string>} [define] */
export async function buildIife(entry, define) {
  const result = await build({
    root: PWA_ROOT, configFile: false, envDir: false, publicDir: false, logLevel: "warn",
    resolve: { alias: pwaAlias }, define,
    build: {
      target: "es2022", write: false,
      // IIFE 禁止拆块；Rolldown 将内联动态导入记作引用自身的块。
      lib: { entry, name: "PiAirRelease", formats: ["iife"] },
    },
  });
  const outputs = Array.isArray(result) ? result : [result];
  const [script, extra] = outputs.flatMap((out) => "output" in out ? out.output : []);
  if (!script || extra || script.type !== "chunk" || !script.isEntry ||
      script.imports.length || script.dynamicImports.some((name) => name !== script.fileName) ||
      script.referencedFiles?.length || !script.code.trim()) {
    throw new Error("稳定入口必须打包为单个无外部依赖的 IIFE");
  }
  return script.code;
}

export function buildPushWorker() {
  return buildIife(join(PWA_ROOT, "src/app/air-push.ts"));
}
