import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { setLanguagePreference } from "@/lib/i18n";
import { renderPwa } from "@/test/browser/render";
import { PwaUiProvider } from "./pwa-ui-provider";
import { MinimalSessionControls } from "./minimal-session-controls";

beforeEach(() => setLanguagePreference("zh"));
afterEach(() => setLanguagePreference("system"));

const defaults = { online: true, currentModel: null, modelPending: null, modelFeedback: null, pingState: "idle" as const, onSetModel: () => true, onPing: () => undefined };

test("submits explicit identifiers without inventing a model catalog or success", async () => {
  const onSetModel = vi.fn(() => true);
  const screen = await renderPwa(<MinimalSessionControls {...defaults} onSetModel={onSetModel} />);
  await screen.getByLabelText("Provider", { exact: true }).fill(" local ");
  await screen.getByLabelText("Model ID", { exact: true }).fill(" test-model ");
  await screen.getByRole("button", { name: "设置模型", exact: true }).click();
  expect(onSetModel).toHaveBeenCalledWith("local", "test-model");
  await expect.element(screen.getByText("尚未确认当前模型。", { exact: true })).toBeVisible();
  await screen.unmount();
});

test("keeps native tab order and keyboard submission for model and ping", async () => {
  const onSetModel = vi.fn(() => true);
  const onPing = vi.fn();
  const screen = await renderPwa(<MinimalSessionControls {...defaults} onSetModel={onSetModel} onPing={onPing} />);
  const provider = screen.getByLabelText("Provider", { exact: true });
  const model = screen.getByLabelText("Model ID", { exact: true });
  const submit = screen.getByRole("button", { name: "设置模型", exact: true });
  const ping = screen.getByRole("button", { name: "检查连接", exact: true });
  try {
    await provider.fill("local");
    await userEvent.tab();
    await expect.element(model).toHaveFocus();
    await userEvent.keyboard("test-model{Enter}");
    expect(onSetModel).toHaveBeenCalledExactlyOnceWith("local", "test-model");
    await userEvent.tab();
    await expect.element(submit).toHaveFocus();
    await userEvent.tab();
    await expect.element(ping).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(onPing).toHaveBeenCalledOnce();
    expect(onSetModel).toHaveBeenCalledOnce();
  } finally { await screen.unmount(); }
});

test("shows transport failure and keeps submitted model unconfirmed", async () => {
  const screen = await renderPwa(<MinimalSessionControls {...defaults} onSetModel={() => false} />);
  await screen.getByLabelText("Provider", { exact: true }).fill("local");
  await screen.getByLabelText("Model ID", { exact: true }).fill("missing");
  await screen.getByRole("button", { name: "设置模型", exact: true }).click();
  await expect.element(screen.getByText("模型请求未发送，请检查连接后重试。", { exact: true })).toBeVisible();
  await screen.unmount();
});

test("renders authoritative success, failure, unknown and ping state", async () => {
  const screen = await renderPwa(<MinimalSessionControls {...defaults} modelFeedback="已更新模型：local / actual" pingState="success" />);
  await expect.element(screen.getByText("已更新模型：local / actual", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("已收到当前会话 Pong。", { exact: true })).toBeVisible();
  await screen.rerender(<PwaUiProvider><MinimalSessionControls {...defaults} modelFeedback="模型设置失败，请检查 provider 与 model_id。" pingState="error" /></PwaUiProvider>);
  await expect.element(screen.getByText("模型设置失败，请检查 provider 与 model_id。", { exact: true })).toBeVisible();
  await screen.rerender(<PwaUiProvider><MinimalSessionControls {...defaults} modelPending="unknown" pingState="pending" /></PwaUiProvider>);
  await expect.element(screen.getByText("模型设置结果尚未确认，请勿当作成功。", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "检查连接", exact: true })).toBeDisabled();
  await screen.unmount();
});

test("offline controls cannot submit and ping is an explicit action", async () => {
  const onPing = vi.fn();
  const screen = await renderPwa(<MinimalSessionControls {...defaults} online={false} onPing={onPing} />);
  await expect.element(screen.getByLabelText("Provider", { exact: true })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "检查连接", exact: true })).toBeDisabled();
  await screen.rerender(<PwaUiProvider><MinimalSessionControls {...defaults} onPing={onPing} /></PwaUiProvider>);
  await screen.getByRole("button", { name: "检查连接", exact: true }).click();
  expect(onPing).toHaveBeenCalledOnce();
  await screen.unmount();
});
