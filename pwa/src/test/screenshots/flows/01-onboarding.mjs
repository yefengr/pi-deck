import { expect } from "playwright/test";
import { DEMO_COMPUTER, DEMO_PROJECT } from "../shared/demo-data.ts";
import { DEMO_LAUNCH_MODEL } from "../shared/launch-catalog-fixture.ts";
import { RECORDING_BAD_PAIR_CODE, RECORDING_PAIR_CODE } from "../shared/recording-scenario.ts";

const IPHONE_USER_AGENT = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

export async function runOnboarding({ page, url, layout, step }) {
  const mobile = layout === "mobile";
  const action = (locator) => mobile ? locator.tap() : locator.click();
  const main = page.locator(".pwa-main");
  const loading = page.getByText("正在打开本地工作区…", { exact: true });
  const installName = mobile ? "添加到主屏幕" : "安装 Pi Deck";
  const installButton = main.getByRole("button", { name: "安装应用", exact: true });
  const pairHeading = main.getByRole("heading", { name: "配对电脑", exact: true });
  const pairDialog = page.getByRole("dialog", { name: "配对电脑", exact: true });
  const pairInput = pairDialog.getByRole("textbox", { name: "配对码", exact: true });
  const expired = pairDialog.getByText(/配对码已过期/);
  const toast = page.locator(".pwa-operation-notifications .pwa-operation-notification").getByText(`已与 ${DEMO_COMPUTER} 配对`, { exact: true });
  const audit = () => page.evaluate(() => window.__pwaRecording.snapshot());

  await page.addInitScript(({ mobile, iphoneUserAgent }) => {
    if (mobile) Object.defineProperty(navigator, "userAgent", { value: iphoneUserAgent });
    // 保留真实扫码失败后的回退，但浏览器不会请求权限或碰设备摄像头。
    Object.defineProperty(MediaDevices.prototype, "getUserMedia", {
      value: () => Promise.reject(new DOMException("Recording camera permission denied", "NotAllowedError")),
    });
  }, { mobile, iphoneUserAgent: IPHONE_USER_AGENT });

  await step("打开全新工作区并显示启动加载", async () => {
    await page.goto(url);
    await expect(loading).toBeVisible();
    expect(await page.evaluate(async () => (await indexedDB.databases()).some(({ name }) => name === "pi-deck"))).toBe(false);
    if (!mobile) {
      const prevented = await page.evaluate(() => {
        const event = Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
          prompt: () => { throw new Error("Recording must not start an installation"); },
          userChoice: Promise.resolve({ outcome: "dismissed" }),
        });
        return !window.dispatchEvent(event) && event.defaultPrevented;
      });
      expect(prevented).toBe(true);
    }
  });
  await step("完成真实启动并显示安装引导", async () => {
    await page.evaluate(() => window.__pwaRecording.releaseStartup());
    await expect(main.getByRole("heading", { name: installName, exact: true })).toBeVisible();
    await expect(main.getByText("第 1 步，共 2 步", { exact: true })).toBeVisible();
    await expect(loading).toHaveCount(0);
    if (mobile) {
      await expect(main.getByText("打开浏览器的分享菜单", { exact: true })).toBeVisible();
      await expect(main.getByText("选择「添加到主屏幕」", { exact: true })).toBeVisible();
      await expect(installButton).toHaveCount(0);
    } else {
      await expect(installButton).toBeVisible();
    }
    await expect.poll(async () => (await audit()).control.responses.relay_info ?? 0).toBeGreaterThan(0);
  });
  const goToPairing = async () => {
    await action(main.getByRole("button", { name: "先在浏览器中使用", exact: true }));
    await expect(main.getByText("第 2 步，共 2 步", { exact: true })).toBeVisible();
    await expect(pairHeading).toBeVisible();
    await expect(pairHeading).toBeFocused();
  };
  await step("先在浏览器中使用，切换到配对步骤", goToPairing);
  await step("返回安装步骤，标题接管焦点", async () => {
    await action(main.getByRole("button", { name: "返回安装步骤", exact: true }));
    await expect(main.getByText("第 1 步，共 2 步", { exact: true })).toBeVisible();
    await expect(main.getByRole("heading", { name: installName, exact: true })).toBeFocused();
  });
  await step("再次切到配对，不改变首次使用进度的位置", goToPairing);
  await step("打开配对弹窗并进入配对码输入", async () => {
    await action(main.getByRole("button", { name: "开始配对", exact: true }));
    await expect(pairDialog).toBeVisible();
    if (mobile) await expect(pairDialog.getByText("无法使用摄像头，请改为输入配对码。", { exact: true })).toBeVisible();
    await expect(pairInput).toBeEditable();
  });
  await step("输入错误配对码，显示过期提示", async () => {
    // 真实表单输满八位即提交，不再点击第二次。
    await pairInput.fill(RECORDING_BAD_PAIR_CODE);
    await expect(expired).toBeVisible();
    await expect(pairInput).toHaveValue(RECORDING_BAD_PAIR_CODE);
    await expect(pairInput).toBeFocused();
    const { control } = await audit();
    expect(control).toMatchObject({ requests: { resolve_pairing_code: 1 }, responses: { pairing_target: 1 } });
    expect(control.requests.pair_request).toBeUndefined();
  });
  await step("改用正确配对码，显示配对 Toast 并进入新会话", async () => {
    await expect(toast).toHaveCount(0);
    await pairInput.fill(RECORDING_PAIR_CODE);
    await expect(toast).toBeVisible();
    await expect(page.locator(".pwa-pairing-dialog")).toHaveCount(0);
    await expect.poll(() => toast.evaluate((element) => getComputedStyle(element.closest(".pwa-operation-notification")).opacity)).toBe("1");
    await expect(main.getByRole("heading", { name: "开始新会话", exact: true })).toBeVisible();
    await expect(main.getByTestId("chat-target-computer")).toHaveText(DEMO_COMPUTER);
    await expect(main.getByTestId("chat-target-project")).toHaveText(DEMO_PROJECT.name);
    await expect(main.getByTestId("chat-first-input")).toBeEditable();
    await expect(main.getByTestId("chat-first-send")).toBeDisabled();
    const { name, thinking_level } = DEMO_LAUNCH_MODEL;
    const modelChip = main.getByRole("button", { name: `模型与思考设置，当前 ${name}，思考级别 ${thinking_level}`, exact: true });
    await expect(modelChip.getByText(name, { exact: true })).toBeVisible();
    const thinking = modelChip.getByText(`· ${thinking_level}`, { exact: true });
    if (mobile) await expect(thinking).toBeHidden();
    else await expect(thinking).toBeVisible();
    await expect(page).toHaveURL(url);
    const protocol = await audit();
    expect(protocol.control).toMatchObject({ requests: { resolve_pairing_code: 2, pair_request: 1 }, responses: { pairing_target: 2, pair_ok: 1 } });
    expect(protocol.control.requests.list_projects).toBeGreaterThan(0);
    expect(protocol.control.responses.device_state).toBeGreaterThan(0);
    expect(protocol.control.responses.list_projects_result).toBeGreaterThan(0);
    expect(protocol.control.requests.inspect_project_launch).toBeGreaterThan(0);
    expect(protocol.control.responses.inspect_project_launch_result).toBeGreaterThan(0);
    expect(protocol.control.requests.start_slot).toBeUndefined();
    expect(protocol.control.requests.resume_slot).toBeUndefined();
    expect(protocol.session.requests).toEqual({});
    expect(protocol.errors).toEqual([]);
  });
  return await page.evaluate(() => window.__pwaRecording.snapshot());
}
