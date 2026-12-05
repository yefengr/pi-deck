import type { ReactNode } from "react";
import { expect, inject, test } from "vitest";
import { commands, page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { PwaAppShell } from "@/components/pwa/pwa-app-shell";
import { PwaUiProvider } from "@/components/pwa/pwa-ui-provider";
import { setLanguagePreference, type LanguagePreference } from "@/lib/i18n";
import { APPEARANCE_STORAGE_KEY } from "@/lib/ui/appearance";
import { finishCssTransitions } from "@/test/browser/motion";
import { SCENE_DEVICE_SCALE, sceneById, type SceneId, type SceneLayout } from "./scene-manifest";

export type { SceneLayout } from "./scene-manifest";
export type SceneViewport = {
  layout: SceneLayout;
  viewport: { width: number; height: number };
  outerViewport: { width: number; height: number };
};

declare module "vitest" {
  interface ProvidedContext {
    scene: SceneViewport;
  }
}

export function sceneTest(layout: SceneLayout, name: string, run: () => Promise<void>, timeout?: number) {
  (inject("scene").layout === layout ? test : test.skip)(name, run, timeout);
}

export async function prepareScene(layout: SceneLayout, options: { appearance?: "light" | "dark"; language?: LanguagePreference } = {}) {
  const scene = inject("scene");
  expect(scene.layout).toBe(layout);
  const { width, height } = scene.viewport;
  const mobile = layout === "mobile";
  const frameRect = window.frameElement?.getBoundingClientRect();
  expect([frameRect?.width, frameRect?.height]).toEqual([width, height]);
  expect([innerWidth, innerHeight, window.visualViewport?.scale]).toEqual([width, height, 1]);
  expect([window.top?.innerWidth, window.top?.innerHeight]).toEqual([scene.outerViewport.width, scene.outerViewport.height]);
  expect(devicePixelRatio).toBe(SCENE_DEVICE_SCALE);
  expect(navigator.language).toBe("zh-CN");
  expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe("Asia/Shanghai");
  expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
  expect(navigator.maxTouchPoints > 0).toBe(mobile);
  expect(matchMedia(mobile ? "(pointer: coarse) and (hover: none)" : "(pointer: fine) and (hover: hover)").matches).toBe(true);
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.localStorage.setItem(APPEARANCE_STORAGE_KEY, options.appearance ?? "light");
  setLanguagePreference(options.language ?? "zh");
}

export function renderScene(content: ReactNode, props: Pick<Parameters<typeof PwaAppShell>[0], "runtimeNotice"> = { runtimeNotice: null }) {
  return render(<PwaUiProvider><PwaAppShell {...props}>{content}</PwaAppShell></PwaUiProvider>);
}

/** 调用方先验证该场景独有的可见标记，再等待字体和绘制完成。 */
export async function captureScene(id: SceneId, { settleSelector }: { settleSelector?: string } = {}) {
  expect(inject("scene").layout).toBe(sceneById(id).layout);
  await document.fonts.ready;
  if (settleSelector) {
    await expect.poll(() => {
      const target = document.querySelector(settleSelector);
      return target && getComputedStyle(target).opacity;
    }).toBe("1");
  }
  await finishCssTransitions();
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  const png = await page.screenshot({ save: false, animations: "disabled" });
  await commands.writeScenePng(id, png);
}
