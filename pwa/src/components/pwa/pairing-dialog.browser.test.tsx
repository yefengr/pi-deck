import { useRef, useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { renderPwa } from "@/test/browser/render";
import { getMessages, setLanguagePreference } from "@/lib/i18n";
import { getLanguageState } from "@/lib/i18n/locale";
import { PairingDialog } from "./pairing-dialog";

const desktopUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36";

let getUserMedia: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  getUserMedia = vi.spyOn(navigator.mediaDevices, "getUserMedia").mockImplementation(() => new Promise<MediaStream>(() => {}));
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(desktopUserAgent);
  vi.spyOn(navigator, "maxTouchPoints", "get").mockReturnValue(0);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function PairingFocusHarness({ onClose, connecting = false, withinPortal = false }: { onClose: () => void; connecting?: boolean; withinPortal?: boolean }) {
  const [opened, setOpened] = useState(false);
  const [focusOrigin, setFocusOrigin] = useState<HTMLElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  return <>
    <button ref={triggerRef} type="button" onClick={(event) => { setFocusOrigin(event.currentTarget); setOpened(true); }}>Open pairing</button>
    <PairingDialog opened={opened} connecting={connecting} error={null} onSubmit={() => {}} onClearError={() => {}} onClose={() => { onClose(); setOpened(false); }} focusOrigin={focusOrigin} withinPortal={withinPortal} />
  </>;
}

test("desktop pairing submits the code from a standard form dialog without starting the camera", async () => {
  const onSubmit = vi.fn();
  const screen = await renderPwa(<PairingDialog opened connecting={false} error={null} onSubmit={onSubmit} onClearError={vi.fn()} onClose={vi.fn()} withinPortal={false} />);
  const input = screen.getByRole("textbox", { name: "Pairing code" });

  const dialog = screen.getByRole("dialog", { name: "Pair a computer" });
  await expect.element(dialog).toBeVisible();
  expect(dialog.element().getBoundingClientRect().width).toBeLessThanOrEqual(480);
  expect(getComputedStyle(dialog.element()).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  expect(document.querySelector('.pwa-pairing-dialog input[type="file"]')).toBeNull();
  await expect.element(screen.getByRole("button", { name: "Pair", exact: true })).toBeDisabled();
  await expect.element(input).toHaveFocus();
  expect(getUserMedia).not.toHaveBeenCalled();

  await input.fill("K7MP");
  await screen.getByRole("button", { name: "Pair", exact: true }).click();
  expect(onSubmit).toHaveBeenCalledWith("K7MP");
  expect(getUserMedia).not.toHaveBeenCalled();
});

test.each([
  ["en", "Update the Host or switch to a compatible app version."],
  ["zh", "请更新 Host，或切换到与它兼容的应用版本。"],
] as const)("explains the Host protocol mismatch in %s", async (preference, text) => {
  const previous = getLanguageState().preference;
  setLanguagePreference(preference);
  const screen = await renderPwa(<PairingDialog opened connecting={false} error="protocol_mismatch" onSubmit={vi.fn()} onClearError={vi.fn()} onClose={vi.fn()} withinPortal={false} />);
  try { await expect.element(screen.getByText(text, { exact: false })).toBeVisible(); }
  finally { await screen.unmount(); setLanguagePreference(previous); }
});

async function expectMethodAligned(method: Element, description: Element) {
  const icon = method.querySelector("svg")!;
  const left = description.getBoundingClientRect().left;
  expect(method.closest(".pwa-pairing-methods")!.getBoundingClientRect().left).toBeCloseTo(left);
  expect(method.getBoundingClientRect().left).toBeCloseTo(left);
  await expect.poll(() => Math.abs(icon.getBoundingClientRect().left - left)).toBeLessThan(0.5);
  const targetHeight = parseFloat(getComputedStyle(method).getPropertyValue("--pwa-hit-target"));
  await expect.poll(() => Math.round(method.getBoundingClientRect().height)).toBeGreaterThanOrEqual(targetHeight);
}

test.each([
  { preference: "en", width: 1280, codeDescription: "Run this command in your computer terminal, then enter the pairing code.", scanDescription: "Run this command in your computer terminal, then scan the QR code shown there." },
  { preference: "zh", width: 390, codeDescription: "在电脑终端运行下面的命令，然后输入配对码。", scanDescription: "在电脑终端运行下面的命令，然后扫描终端显示的二维码。" },
] as const)("switches pairing instructions and keeps the method aligned in $preference at $width px", async ({ preference, width, codeDescription, scanDescription }) => {
  await page.viewport(width, 844);
  const previousPreference = getLanguageState().preference;
  setLanguagePreference(preference);
  const labels = getMessages().pairing;
  const screen = await renderPwa(<PairingDialog opened connecting={false} error={null} onSubmit={vi.fn()} onClearError={vi.fn()} onClose={vi.fn()} withinPortal={false} />);
  try {
    const dialog = screen.getByRole("dialog", { name: labels.dialogTitle });
    await expect.element(dialog).toBeVisible();
    const description = dialog.element().querySelector(".pwa-pairing-description")!;
    expect(getComputedStyle(description).textWrapStyle).toBe("balance");
    const scan = screen.getByRole("button", { name: labels.scanQr });
    expect(description.textContent).toBe(codeDescription);
    await expectMethodAligned(scan.element(), description);
    expect(getUserMedia).not.toHaveBeenCalled();

    await scan.click();
    await expect.element(screen.getByRole("region", { name: labels.scanLabel })).toBeVisible();
    expect(description.textContent).toBe(scanDescription);
    const enterCode = screen.getByRole("button", { name: labels.enterCode });
    await expectMethodAligned(enterCode.element(), description);
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    await enterCode.click();
    await expect.element(screen.getByRole("textbox", { name: labels.codeLabel })).toBeVisible();
    expect(description.textContent).toBe(codeDescription);
    await expect.element(screen.getByRole("region", { name: labels.scanLabel })).not.toBeInTheDocument();
  } finally {
    await screen.unmount();
    setLanguagePreference(previousPreference);
    await page.viewport(1280, 900);
  }
});

const pairingViewports = [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
  { width: 390, height: 500 },
  { width: 756, height: 413 },
];

test.each(pairingViewports.flatMap((viewport) => ["light", "dark"].map((scheme) => ({ ...viewport, scheme }))))(
  "keeps the connecting indicator visible and animating under reduced motion at $width x $height in $scheme",
  async ({ width, height, scheme }) => {
    await page.viewport(width, height);
    await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
    const originalScheme = document.documentElement.getAttribute("data-mantine-color-scheme");
    const onClose = vi.fn();
    const screen = await renderPwa(<PairingFocusHarness onClose={onClose} connecting withinPortal />);
    try {
      document.documentElement.setAttribute("data-mantine-color-scheme", scheme);
      const trigger = screen.getByRole("button", { name: "Open pairing" });
      trigger.element().focus();
      await trigger.click();
      const dialog = screen.getByRole("dialog", { name: "Pair a computer" });
      await expect.element(dialog).toBeVisible();
      await expect.element(screen.getByText("Connecting to your computer…")).toBeVisible();
      const card = dialog.element() as HTMLElement;
      const status = card.querySelector<HTMLElement>(".pwa-pairing-status")!;
      const loader = status.querySelector<HTMLElement>(".mantine-Loader-root")!;
      const font = Math.round(parseFloat(getComputedStyle(status).fontSize));
      await expect.poll(() => Math.round(loader.getBoundingClientRect().width)).toBe(font);
      await expect.poll(() => Math.round(loader.getBoundingClientRect().height)).toBe(font);
      expect(loader.getAttribute("aria-hidden")).toBe("true");
      // 配对中的图标与状态文字按状态行取 6px。
      expect(getComputedStyle(status).gap).toBe("6px");
      expect(getComputedStyle(loader).animationName).toBe("none");
      expect(getComputedStyle(loader, "::after").animationName).not.toBe("none");
      expect(getComputedStyle(loader, "::after").borderTopColor).toBe(scheme === "dark" ? "rgb(223, 186, 119)" : "rgb(144, 97, 31)");
      expect(dialog.element().closest(".pwa-root")).not.toBeNull();
      expect(card.getBoundingClientRect().left).toBeGreaterThanOrEqual(0);
      expect(card.getBoundingClientRect().right).toBeLessThanOrEqual(width);
      expect(card.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
      expect(card.getBoundingClientRect().bottom).toBeLessThanOrEqual(height);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      // 连接中保留表单但暂不可用，不启动摄像头。
      expect(dialog.element().querySelector("video")).toBeNull();
      const input = screen.getByRole("textbox", { name: "Pairing code" });
      const submit = screen.getByRole("button", { name: "Pair", exact: true });
      const method = screen.getByRole("button", { name: "Scan QR code" });
      for (const control of [input, submit, method]) await expect.element(control).toBeDisabled();
      const description = card.querySelector(".pwa-pairing-description")!;
      const secondary = getComputedStyle(description).color;
      const transparent = "rgba(0, 0, 0, 0)";
      const colorProbe = document.createElement("span");
      colorProbe.style.color = getComputedStyle(card).getPropertyValue("--pwa-disabled-bg").trim();
      for (const control of [input, submit, method]) {
        const style = getComputedStyle(control.element());
        expect(style.color).toBe(secondary);
        expect(style.backgroundColor).toBe(control === method ? transparent : colorProbe.style.color);
        expect(style.borderTopWidth === "0px" || style.borderTopColor === transparent).toBe(true);
      }
      expect(getComputedStyle(status).color).toBe(secondary);
      const inputRect = input.element().getBoundingClientRect();
      const submitRect = submit.element().getBoundingClientRect();
      expect(submitRect.left).toBeCloseTo(inputRect.left);
      expect(submitRect.width).toBeCloseTo(inputRect.width);
      await expectMethodAligned(method.element(), description);
      expect(getUserMedia).not.toHaveBeenCalled();

      await cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      // 加载指示器表达状态，减少动态效果时照常运行。
      await expect.poll(() => getComputedStyle(loader, "::after").animationName).not.toBe("none");
      await expect.element(screen.getByText("Connecting to your computer…")).toBeVisible();
      await page.screenshot({ path: `../../../.vitest/screenshots/pairing-loader-${width}x${height}-${scheme}.png` });
      await userEvent.keyboard("{Escape}");
      await expect.poll(() => document.querySelector(".pwa-pairing-dialog")).toBeNull();
      expect(onClose).toHaveBeenCalledTimes(1);
      await expect.element(trigger).toHaveFocus();
    } finally {
      await screen.unmount();
      await cdp().send("Emulation.setEmulatedMedia", { features: [] });
      if (originalScheme === null) document.documentElement.removeAttribute("data-mantine-color-scheme");
      else document.documentElement.setAttribute("data-mantine-color-scheme", originalScheme);
      await page.viewport(1280, 900);
    }
  },
);

test.each([390, 1280])("keeps pairing dialog margins and grouping at %ipx", async (width) => {
  await page.viewport(width, 844);
  await renderPwa(<PairingDialog opened connecting={false} error={null} onSubmit={vi.fn()} onClearError={vi.fn()} onClose={vi.fn()} withinPortal={false} />);
  const content = document.querySelector<HTMLElement>(".pwa-pairing-dialog")!;
  if (width < 768) await expect.poll(() => Math.round(content.getBoundingClientRect().left)).toBe(16);
  else await expect.poll(() => Math.round(content.getBoundingClientRect().width)).toBe(480);
  await Promise.allSettled(document.getAnimations().map((animation) => animation.finished));
  const title = document.querySelector(".pwa-pairing-title")!.getBoundingClientRect();
  const description = document.querySelector(".pwa-pairing-description")!.getBoundingClientRect();
  const command = document.querySelector(".pwa-pairing-dialog .pwa-command-block")!.getBoundingClientRect();
  const label = document.querySelector(".pwa-pairing-form label")!.getBoundingClientRect();
  const input = document.querySelector(".pwa-pairing-form input")!.getBoundingClientRect();
  // 标题与关闭按钮同一行居中，标题到说明约 19px；说明、命令块与表单之间各 16，标签紧贴输入框。
  for (const gap of [description.top - title.bottom, command.top - description.bottom, label.top - command.bottom].map(Math.round)) {
    expect(gap).toBeGreaterThanOrEqual(16);
    expect(gap).toBeLessThanOrEqual(20);
  }
  expect(Math.round(input.top - label.bottom)).toBeLessThanOrEqual(8);
  expect(content.scrollWidth).toBeLessThanOrEqual(content.clientWidth);
});

test("Escape closes pairing and returns focus to its trigger", async () => {
  const onClose = vi.fn();
  const screen = await renderPwa(<PairingFocusHarness onClose={onClose} />);
  const trigger = screen.getByRole("button", { name: "Open pairing" });
  trigger.element().focus();
  await trigger.click();
  await expect.element(screen.getByRole("dialog", { name: "Pair a computer" })).toBeVisible();

  await userEvent.keyboard("{Escape}");

  await expect.poll(() => document.querySelector(".pwa-pairing-dialog")).toBeNull();
  expect(onClose).toHaveBeenCalledTimes(1);
  await expect.element(trigger).toHaveFocus();
});

test("the pairing form separates the code field from its primary action by 16px", async () => {
  await renderPwa(<PairingDialog opened connecting={false} error={null} onSubmit={vi.fn()} onClearError={vi.fn()} onClose={vi.fn()} withinPortal={false} />);
  await expect.poll(() => document.querySelector(".pwa-pairing-form button[type=submit]")).not.toBeNull();
  const field = document.querySelector(".pwa-pairing-form .pwa-pairing-input")!.getBoundingClientRect();
  const submit = document.querySelector(".pwa-pairing-form button[type=submit]")!.getBoundingClientRect();
  expect(Math.round(submit.top - field.bottom)).toBe(16);
});
