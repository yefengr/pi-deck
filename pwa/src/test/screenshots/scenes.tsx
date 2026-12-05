import type { ReactNode } from "react";
import { commands, page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { PwaAppShell } from "@/components/pwa/pwa-app-shell";
import { PwaUiProvider } from "@/components/pwa/pwa-ui-provider";
import { setLanguagePreference, type LanguagePreference } from "@/lib/i18n";
import { APPEARANCE_STORAGE_KEY } from "@/lib/ui/appearance";

const OUTPUT_DIR = "../docs/assets/pwa-scenes";
const VIEWPORTS = { desktop: [1440, 900], mobile: [390, 844] } as const;

export type SceneLayout = keyof typeof VIEWPORTS;
export type SceneGroup = "onboarding" | "settings" | "devices" | "session" | "readers";

export async function prepareScene(layout: SceneLayout, options: { appearance?: "light" | "dark"; language?: LanguagePreference } = {}) {
  const [width, height] = VIEWPORTS[layout];
  await page.viewport(width, height);
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.localStorage.setItem(APPEARANCE_STORAGE_KEY, options.appearance ?? "light");
  setLanguagePreference(options.language ?? "zh");
}

export function renderScene(content: ReactNode, props: Pick<Parameters<typeof PwaAppShell>[0], "runtimeNotice"> = { runtimeNotice: null }) {
  return render(<PwaUiProvider><PwaAppShell {...props}>{content}</PwaAppShell></PwaUiProvider>);
}

/** 调用方先验证该场景独有的可见标记，再等待字体和绘制完成。 */
export async function captureScene(group: SceneGroup, layout: SceneLayout, name: string) {
  await document.fonts.ready;
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  const png = await page.screenshot({ save: false, animations: "disabled" });
  await commands.writeFile(`${OUTPUT_DIR}/${group}/${layout}-${name}.png`, png, "base64");
}
