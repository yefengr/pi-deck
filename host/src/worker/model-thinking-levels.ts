import { findPackageJSON } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { ThinkingLevel } from '@pi-deck/protocol/session';

type Model = NonNullable<ReturnType<ModelRuntime['getModel']>>;
export type ThinkingApi = {
  getSupportedThinkingLevels(model: Model): ThinkingLevel[];
  clampThinkingLevel(model: Model, level: ThinkingLevel): ThinkingLevel;
};

let thinkingApi: Promise<ThinkingApi> | undefined;
export function loadSdkThinkingApi(): Promise<ThinkingApi> {
  if (thinkingApi) return thinkingApi;
  // 用 SDK 自身解析到的 pi-ai，不依赖包管理器是否把传递依赖提升到 Host。
  const sdkEntry = import.meta.resolve('@earendil-works/pi-coding-agent');
  const piAi = findPackageJSON('@earendil-works/pi-ai', sdkEntry);
  if (!piAi) throw new Error('missing SDK model library');
  thinkingApi = import(pathToFileURL(join(dirname(piAi), 'dist', 'index.js')).href) as Promise<ThinkingApi>;
  return thinkingApi;
}
