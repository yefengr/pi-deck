import { useState } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { WorktreeCreate, WorktreePage, WorktreeSummary } from "@pi-air/protocol/control";
import { ControlClientError, ControlResponseError, type ControlClient } from "@/lib/control/control-client";
import { messagesFor, setLanguagePreference } from "@/lib/i18n";
import { renderPwa } from "@/test/browser/render";
import { ComposerOverlayProvider } from "./composer-overlay";
import { WorktreeManagement } from "./worktree-management";
import { WorktreePicker } from "./worktree-picker";
import "./chat-workspace.css";

const projectId = crypto.randomUUID();
const project = { project_id: projectId, name: "pi-air" };
const idle: WorktreeSummary = { worktree_id: "a".repeat(64), name: "pwa-type", branch: "feat/type", head: "a".repeat(40), status: "idle", session_count: 1, locked: false };
const busy: WorktreeSummary = { ...idle, worktree_id: "b".repeat(64), name: "pwa-queue", status: "busy" };
const hook = "c".repeat(40);
const gitHelp = "请确认项目是 Git 仓库，并检查 Git 和工作树路径。";
const unavailableError = () => new ControlResponseError("worktree_unavailable", "/secret/path");
const devices = [{ id: "mac", name: "Mac" }, { id: "mini", name: "Mini" }];
const button = (name: string) => page.getByRole("button", { name, exact: true });
const dialog = () => page.getByRole("dialog");
const confirm = (name: string) => dialog().getByRole("button", { name, exact: true });
const create = () => confirm("创建并选中");

beforeEach(() => setLanguagePreference("zh"));

function control(handlers: Partial<ControlClient> = {}): ControlClient {
  return {
    channelId: crypto.randomUUID(),
    listProjects: async () => ({ items: [project] }),
    listWorktrees: async () => ({ items: [idle] }),
    listSlots: async () => ({ items: [] }),
    ...handlers,
  } as ControlClient;
}

function renderPicker(client: ControlClient, change = vi.fn(), submit = vi.fn()) {
  return renderPwa(<ComposerOverlayProvider><form style={{ marginTop: "60vh" }} onSubmit={(event) => { event.preventDefault(); submit(); }}>
    <WorktreePicker projectId={projectId} client={client} onChange={change} />
  </form></ComposerOverlayProvider>);
}

async function openCreate() {
  await button("主工作区").click();
  await page.getByRole("menuitem", { name: "新建工作树" }).click();
  await expect.element(dialog()).toBeVisible();
  expect(document.querySelector(".pwa-root .mantine-Modal-content")).toBeTruthy();
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  await page.getByRole("textbox", { name: "工作树名称" }).fill("pwa-search");
}

test("第三选择器分页、允许选中使用中的工作树，不提交首条消息", async () => {
  const unavailable = { ...idle, status: "unavailable" as const };
  const listWorktrees = vi.fn(async (_id: string, cursor?: string) => cursor ? { items: [unavailable] } : { items: [busy], next_cursor: "next" });
  const change = vi.fn();
  const submit = vi.fn();
  await renderPicker(control({ listWorktrees }), change, submit);
  await button("主工作区").click();
  await expect.element(page.getByRole("menuitem", { name: /pwa-type.*不可用/ })).toBeDisabled();
  await page.getByRole("menuitem", { name: /pwa-queue.*使用中/ }).click();
  expect(listWorktrees).toHaveBeenLastCalledWith(projectId, "next");
  expect(change).toHaveBeenCalledExactlyOnceWith(busy);
  expect(submit).not.toHaveBeenCalled();
});

test.each([
  ["Host 回包", unavailableError(), true],
  ["传输错误", new ControlClientError("worktree_unavailable", "/secret/path"), false],
  ["其他控制错误", new ControlResponseError("unauthorized", "/secret/path"), false],
] as const)("选择器读取失败（%s）仅按已确认的错误分类提示，重新打开清除错误", async (_kind, error, showGitHelp) => {
  const listWorktrees = vi.fn().mockRejectedValueOnce(error).mockResolvedValue({ items: [idle] });
  await renderPicker(control({ listWorktrees }));
  const trigger = button("主工作区");
  await trigger.click();
  const menu = page.getByRole("menu");
  const status = menu.getByRole("status");
  await expect.element(status).toHaveTextContent(`工作树读取失败，请重新打开以刷新。${showGitHelp ? gitHelp : ""}`);
  if (!showGitHelp) await expect.element(status).not.toHaveTextContent(gitHelp);
  await expect.element(menu.getByRole("menuitem", { name: "新建工作树" })).toBeDisabled();
  expect(document.body.textContent).not.toContain("/secret/path");
  await userEvent.keyboard("{Escape}");
  await expect.element(menu).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
  await trigger.click();
  await expect.element(menu.getByRole("menuitem", { name: /pwa-type/ })).toBeEnabled();
  await expect.element(status).not.toBeInTheDocument();
});

test("脚本按内容单次批准，Escape 后重新打开须再审查；双提交只创建一次，焦点交回选择器", async () => {
  const created = { ...idle, name: "pwa-search", session_count: 0 };
  const createWorktree = vi.fn(async () => created);
  const listWorktrees = vi.fn(async () => ({ items: [], setup_hook_blob_id: hook }));
  const change = vi.fn();
  const submit = vi.fn();
  await renderPicker(control({ listWorktrees, createWorktree }), change, submit);
  await openCreate();
  await expect.element(page.getByText(hook)).toBeVisible();
  await expect.element(create()).toBeDisabled();
  await page.getByRole("checkbox").click();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog()).not.toBeInTheDocument();
  await expect.element(button("主工作区")).toHaveFocus();
  await openCreate();
  await expect.element(page.getByRole("checkbox")).not.toBeChecked();
  await page.getByRole("checkbox").click();
  await expect.element(create()).toBeEnabled();
  const form = create().element().closest("form")!;
  form.requestSubmit();
  form.requestSubmit();
  await expect.element(dialog()).not.toBeInTheDocument();
  await expect.element(button("主工作区")).toHaveFocus();
  expect(createWorktree).toHaveBeenCalledExactlyOnceWith(projectId, { name: "pwa-search", mode: "new-branch", branch: "pwa-search", base_ref: "main", setup_hook_blob_id: hook });
  expect(change).toHaveBeenCalledExactlyOnceWith(created);
  expect(listWorktrees).toHaveBeenCalledTimes(3);
  expect(submit).not.toHaveBeenCalled();
});

const modes: [WorktreeCreate["mode"], string, string, Partial<WorktreeCreate>][] = [
  ["new-branch", "新分支名称", "feat/search", { branch: "feat/search", base_ref: "main" }],
  ["existing-branch", "已有本地分支", "fix/search", { branch: "fix/search" }],
  ["detached", "起始提交", "abc0123", { base_ref: "abc0123" }],
];
test.each(modes)("高级创建 %s 只提交该方式的字段", async (mode, field, input, fields) => {
  const createWorktree = vi.fn(async () => idle);
  await renderPicker(control({ createWorktree }));
  await openCreate();
  await page.getByText("高级选项").click();
  await page.getByRole("combobox", { name: "创建方式" }).selectOptions(mode);
  await page.getByRole("textbox", { name: field }).fill(input);
  await create().click();
  await expect.element(dialog()).not.toBeInTheDocument();
  expect(createWorktree).toHaveBeenCalledExactlyOnceWith(projectId, { name: "pwa-search", mode, ...fields });
});

test.each(["busy", "unavailable"] as const)("创建回执为 %s 时只拒绝不可用工作树", async (status) => {
  const created = { ...idle, name: "pwa-search", status };
  const change = vi.fn();
  await renderPicker(control({ createWorktree: async () => created }), change);
  await openCreate();
  await create().click();
  if (status === "unavailable") {
    await expect.element(dialog().getByRole("alert")).toHaveTextContent(/当前无法选中/);
    expect(change).not.toHaveBeenCalled();
    return;
  }
  await expect.element(dialog()).not.toBeInTheDocument();
  expect(change).toHaveBeenCalledExactlyOnceWith(created);
});

test.each([
  ["未知", new ControlClientError("timeout", "/secret/path"), "操作结果待确认，请先核对工作树列表和电脑上的实际状态，避免重复操作。"],
  ["工作树不可用", unavailableError(), `无法确认操作完成，请核对工作树状态。${gitHelp}`],
] as const)("创建回执为%s时表单不重发、不选择、不泄露宿主错误", async (_kind, error, notice) => {
  const change = vi.fn();
  const createWorktree = vi.fn(async () => { throw error; });
  await renderPicker(control({ createWorktree }), change);
  await openCreate();
  await create().click();
  await expect.element(page.getByRole("alert")).toHaveTextContent(notice);
  if (error.code === "timeout") await expect.element(page.getByRole("alert")).not.toHaveTextContent(gitHelp);
  await expect.element(create()).toBeDisabled();
  expect(document.body.textContent).not.toContain("/secret/path");
  await userEvent.keyboard("{Enter}");
  expect(createWorktree).toHaveBeenCalledTimes(1);
  expect(change).not.toHaveBeenCalled();
});

test("控制客户端换代后，即使通道 ID 复用也不接管原创建回执", async () => {
  const old = Promise.withResolvers<WorktreeSummary>();
  const createWorktree = vi.fn(() => old.promise);
  const first = control({ createWorktree });
  const next = control({ channelId: first.channelId });
  const change = vi.fn();
  let replace!: () => void;
  function Harness() {
    const [client, setClient] = useState(first);
    replace = () => setClient(next);
    return <ComposerOverlayProvider><div style={{ marginTop: "60vh" }}><WorktreePicker projectId={projectId} client={client} onChange={change} /></div></ComposerOverlayProvider>;
  }
  await renderPwa(<Harness />);
  await openCreate();
  await create().click();
  expect(createWorktree).toHaveBeenCalledTimes(1);
  replace();
  await expect.element(dialog()).not.toBeInTheDocument();
  old.resolve(idle);
  await new Promise(requestAnimationFrame);
  expect(change).not.toHaveBeenCalled();
});

test("分页期间初始化脚本变化时不提供创建授权", async () => {
  const listWorktrees = vi.fn(async (_id: string, cursor?: string) => cursor ? { items: [], setup_hook_blob_id: hook } : { items: [], next_cursor: "next" });
  await renderPicker(control({ listWorktrees }));
  await button("主工作区").click();
  await expect.element(page.getByText(/工作树读取失败/)).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: "新建工作树" })).toBeDisabled();
  expect(listWorktrees).toHaveBeenCalledTimes(2);
});

function renderManagement(client: ControlClient, onRemoved = vi.fn()) {
  return renderPwa(<WorktreeManagement devices={devices} deviceId="mac" onDeviceChange={vi.fn()} client={client} onBack={vi.fn()} onRemoved={onRemoved} />);
}

async function openRemove() {
  await page.getByRole("button", { name: /pwa-type/ }).click();
  await button("删除工作树").click();
  await expect.element(dialog()).toBeVisible();
}

test("管理页逐项目区分不可用、普通错误和空列表，成功刷新后清除提示", async () => {
  const generic = { project_id: crypto.randomUUID(), name: "other" };
  const empty = { project_id: crypto.randomUUID(), name: "empty" };
  const available = { project_id: crypto.randomUUID(), name: "available" };
  const listProjects = async () => ({ items: [project, generic, empty, available] });
  let recovered = false;
  const listWorktrees = vi.fn(async (id: string) => {
    if (id === generic.project_id) throw new ControlClientError("offline", "/secret/path");
    if (id === projectId && !recovered) throw unavailableError();
    return { items: id === empty.project_id || id === projectId ? [] : [idle] };
  });
  await renderManagement(control({ listProjects, listWorktrees }));
  const unavailable = page.getByRole("heading", { name: project.name, exact: true });
  await expect.element(page.getByText(`无法核验该项目的工作树，请刷新后查看。${gitHelp}`, { exact: true })).toBeVisible();
  await expect.element(page.getByText("无法核验该项目的工作树，请刷新后查看。", { exact: true })).toBeVisible();
  expect(unavailable.element().parentElement?.textContent).toContain(gitHelp);
  expect(document.body.textContent).not.toContain("/secret/path");
  await expect.element(page.getByRole("heading", { name: empty.name })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: /pwa-type/ })).toBeVisible();
  recovered = true;
  await button("刷新工作树").click();
  await expect.element(unavailable).not.toBeInTheDocument();
  await expect.element(page.getByText("无法核验该项目的工作树，请刷新后查看。", { exact: true })).toBeVisible();
});

test.each([false, true])("管理页按身份展示关联会话，删除本地分支=%s，分别报告结果并刷新", async (drop) => {
  const slot = { project_id: projectId, slot_id: crypto.randomUUID(), session_id: crypto.randomUUID(), session_name: "排版任务", state: "stopped" as const, workspace: { name: idle.name, kind: "worktree" as const, available: true, worktree_id: idle.worktree_id } };
  const listWorktrees = vi.fn().mockResolvedValueOnce({ items: [idle] }).mockResolvedValue({ items: [] });
  const listSlots = vi.fn(async (cursor?: string) => cursor ? { items: [slot] } : { items: [{ ...slot, session_name: "同名旧工作树", workspace: { ...slot.workspace, worktree_id: busy.worktree_id } }], next_cursor: "next" });
  const removeWorktree = vi.fn(async () => ({ worktree_id: idle.worktree_id, branch_status: drop ? "failed" as const : "preserved" as const }));
  const onRemoved = vi.fn();
  await renderManagement(control({ listWorktrees, listSlots, removeWorktree }), onRemoved);
  await page.getByRole("button", { name: /pwa-type/ }).click();
  await expect.element(page.getByText("排版任务")).toBeVisible();
  expect(document.body.textContent).not.toContain("同名旧工作树");
  await button("删除工作树").click();
  const checkbox = dialog().getByRole("checkbox");
  await expect.element(checkbox).not.toBeChecked();
  if (drop) await checkbox.click();
  await confirm("删除工作树").click();
  await expect.element(page.getByText(drop ? /本地分支删除失败/ : /本地分支已保留/)).toBeVisible();
  await expect.element(page.getByText("这台电脑上没有工作树。")).toBeVisible();
  await expect.element(dialog()).not.toBeInTheDocument();
  expect(removeWorktree).toHaveBeenCalledExactlyOnceWith(projectId, idle, drop);
  expect(onRemoved).toHaveBeenCalledTimes(1);
  expect(listWorktrees).toHaveBeenCalledTimes(2);
});

test("有改动、不可用及 Git 锁定禁删；分离 HEAD 不提供分支开关", async () => {
  const blocked = [{ ...busy, locked: true }, { ...idle, status: "dirty" as const }, { ...idle, status: "unavailable" as const }, { ...idle, locked: true }].map((tree, i) => ({ ...tree, name: `blocked-${i}`, worktree_id: `${i}`.repeat(64) }));
  const tree = { ...idle, branch: undefined };
  await renderManagement(control({ listWorktrees: async () => ({ items: [...blocked, tree] }) }));
  for (const item of blocked) {
    await page.getByRole("button", { name: new RegExp(item.name) }).click();
    await expect.element(button("删除工作树")).toBeDisabled();
  }
  await openRemove();
  await expect.element(dialog().getByRole("checkbox")).not.toBeInTheDocument();
  await expect.element(dialog().getByText(/没有关联分支/)).toBeVisible();
});

test("使用中的干净工作树可明确确认删除，只提交一次并显示 Host 的占用结论", async () => {
  const tree = { ...busy, name: idle.name };
  const listWorktrees = vi.fn(async () => ({ items: [tree] }));
  const removeWorktree = vi.fn(async () => { throw new ControlResponseError("slot_active", "/secret/path"); });
  const onRemoved = vi.fn();
  await renderManagement(control({ listWorktrees, removeWorktree }), onRemoved);
  await openRemove();
  expect(removeWorktree).not.toHaveBeenCalled();
  await confirm("删除工作树").click();
  await expect.element(dialog()).not.toBeInTheDocument();
  await expect.element(page.getByRole("alert")).toHaveTextContent("工作树正在使用中。");
  expect(document.body.textContent).not.toContain("/secret/path");
  expect(removeWorktree).toHaveBeenCalledExactlyOnceWith(projectId, tree, false);
  expect(onRemoved).not.toHaveBeenCalled();
  expect(listWorktrees).toHaveBeenCalledTimes(2);
});

test("管理页跨项目分页；前台重查发现 HEAD 变化时撤回删除确认", async () => {
  const first = { project_id: crypto.randomUUID(), name: "empty" };
  const listProjects = vi.fn(async (cursor?: string) => cursor ? { items: [project] } : { items: [first], next_cursor: first.project_id });
  const removeWorktree = vi.fn();
  let tree = idle;
  const listWorktrees = vi.fn(async (id: string) => ({ items: id === projectId ? [tree] : [] }));
  await renderManagement(control({ listProjects, listWorktrees, removeWorktree }));
  await openRemove();
  expect(listProjects).toHaveBeenLastCalledWith(first.project_id);
  await expect.element(confirm("删除工作树")).toBeEnabled();
  tree = { ...idle, head: "f".repeat(40) };
  document.dispatchEvent(new Event("visibilitychange"));
  await expect.element(dialog().getByRole("alert")).toBeVisible();
  await expect.element(confirm("删除工作树")).toBeDisabled();
  expect(removeWorktree).not.toHaveBeenCalled();
  expect(listWorktrees).toHaveBeenCalledTimes(4);
});

test.each([
  ["未知", new ControlClientError("stale", "/secret/path"), /待确认/],
  ["工作树不可用", unavailableError(), `无法确认操作完成，请核对工作树状态。${gitHelp}`],
] as const)("删除结果为%s时只重读列表，不重发或报告成功", async (_kind, error, notice) => {
  const removeWorktree = vi.fn(async () => { throw error; });
  const listWorktrees = vi.fn(async () => ({ items: [idle] }));
  const onRemoved = vi.fn();
  await renderManagement(control({ removeWorktree, listWorktrees }), onRemoved);
  await openRemove();
  await confirm("删除工作树").click();
  await expect.element(dialog()).not.toBeInTheDocument();
  await expect.element(page.getByRole("alert")).toHaveTextContent(notice);
  if (error.code === "stale") await expect.element(page.getByRole("alert")).not.toHaveTextContent(gitHelp);
  expect(document.body.textContent).not.toContain("/secret/path");
  await button("刷新工作树").click();
  await expect.poll(() => listWorktrees.mock.calls.length).toBe(3);
  expect(removeWorktree).toHaveBeenCalledTimes(1);
  expect(onRemoved).not.toHaveBeenCalled();
});

test("英文选择器与通用控制错误共用 Git 排查方向", async () => {
  setLanguagePreference("en");
  await renderPicker(control({ listWorktrees: async () => { throw unavailableError(); } }));
  await button("Main workspace").click();
  const help = "Make sure the project is a Git repository, and check Git and the worktree path.";
  await expect.element(page.getByRole("menu").getByRole("status")).toHaveTextContent(help);
  expect(messagesFor("en").controlErrors.worktree_unavailable).toContain(help);
  expect(messagesFor("zh-CN").controlErrors.worktree_unavailable).toContain(gitHelp);
});

test.each([false, true])("切换电脑后，旧电脑迟到的读取结果（失败=%s）不能覆盖新项目", async (failed) => {
  const stale = Promise.withResolvers<WorktreePage>();
  const listWorktrees = vi.fn(() => stale.promise);
  const first = control({ listWorktrees });
  const second = control({ listWorktrees: async () => ({ items: [busy] }) });
  function Harness() {
    const [deviceId, change] = useState("mac");
    return <WorktreeManagement devices={devices} deviceId={deviceId} onDeviceChange={change} client={deviceId === "mac" ? first : second} onBack={vi.fn()} onRemoved={vi.fn()} />;
  }
  await renderPwa(<Harness />);
  await expect.poll(() => listWorktrees.mock.calls.length).toBe(1);
  await page.getByRole("combobox").selectOptions("mini");
  await expect.element(page.getByText(busy.name)).toBeVisible();
  if (failed) stale.reject(unavailableError());
  else stale.resolve({ items: [idle] });
  await new Promise(requestAnimationFrame);
  await expect.element(page.getByText(idle.name)).not.toBeInTheDocument();
  await expect.element(page.getByText(gitHelp, { exact: false })).not.toBeInTheDocument();
  await expect.element(page.getByText(busy.name)).toBeVisible();
});
