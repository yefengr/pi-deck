import { expect } from "playwright/test";
import { DEMO_COMPUTER, DEMO_PROJECT, DEMO_TITLE } from "../shared/demo-data.ts";
import { DEMO_LAUNCH_ALTERNATIVE, DEMO_LAUNCH_MODEL, DEMO_LAUNCH_PROMPT, DEMO_LAUNCH_SKILL } from "../shared/launch-catalog-fixture.ts";
import { COMPANION_COMPUTER, COMPANION_PROJECT_NAME, COMPANION_REPLY } from "../shared/recording-scenario.ts";

const sessionSelect = ".pwa-chat-session-select";
const renamedComputer = "开发工作站";

function expectNoWorkerRequests({ control: { requests } }) {
  for (const type of ["start_slot", "resume_slot", "stop_slot"]) expect(requests[type] ?? 0).toBe(0);
}

async function checkSessionPinning({ page, navigation, action, step }) {
  const menu = page.getByRole("menu");
  const pinned = navigation.getByRole("region", { name: "置顶", exact: true });
  const row = (computer) => navigation.getByTestId("chat-session-row")
    .filter({ has: page.locator(`${sessionSelect}[aria-description^="${computer}"]`) });
  const audit = () => page.evaluate(() => window.__pwaRecording.snapshot());
  const openActions = async (computer) => {
    await action(row(computer).getByTestId("chat-session-menu"));
    await expect(menu).toBeVisible();
  };
  const initial = await audit();
  const writesBefore = initial.control.requests.set_session_pin ?? 0;
  const repliesBefore = initial.control.responses.set_session_pin_result ?? 0;
  const draft = page.getByRole("main").getByTestId("chat-first-input");
  const draftBefore = await draft.inputValue();

  await step("打开会话菜单，置顶请求将与原位退场并行", async () => {
    await page.evaluate(() => window.__pwaRecording.holdNextPin());
    await openActions(DEMO_COMPUTER);
    await expect(menu.getByRole("menuitem", { name: "置顶会话", exact: true })).toBeEnabled();
  });
  await step("慢回包：菜单收起后先换位，其他会话平滑补位", async () => {
    await action(menu.getByRole("menuitem", { name: "置顶会话", exact: true }));
    await expect(menu).toHaveCount(0);
    await expect(pinned.locator(`${sessionSelect}[aria-description^="${DEMO_COMPUTER}"]`)).toBeVisible();
    const protocol = await audit();
    expect(protocol.control.requests.set_session_pin).toBe(writesBefore + 1);
    expect(protocol.control.responses.set_session_pin_result ?? 0).toBe(repliesBefore);
  });
  await step("请求在途仅禁止同条置顶，菜单重命名仍可用", async () => {
    await openActions(DEMO_COMPUTER);
    await expect(menu.getByRole("menuitem", { name: "取消置顶", exact: true })).toHaveAttribute("aria-disabled", "true");
    await expect(menu.getByRole("menuitem", { name: "重命名会话", exact: true })).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  });
  await step("释放正式回包，确认结果接管而不重复跳动", async () => {
    await page.evaluate(() => window.__pwaRecording.releasePin());
    await expect.poll(async () => (await audit()).control.responses.set_session_pin_result ?? 0).toBe(repliesBefore + 1);
    await expect(pinned.getByTestId("chat-session-row")).toHaveCount(1);
    await expect(draft).toHaveValue(draftBefore);
  });
  await step("快回包：另一台电脑置顶，两组之间连贯交接", async () => {
    await openActions(COMPANION_COMPUTER);
    await action(menu.getByRole("menuitem", { name: "置顶会话", exact: true }));
    await expect(menu).toHaveCount(0);
    await expect(pinned.getByTestId("chat-session-row")).toHaveCount(2);
    await expect(navigation.getByRole("region", { name: "会话", exact: true })).toHaveCount(0);
  });
  for (const [index, computer] of [DEMO_COMPUTER, COMPANION_COMPUTER].entries()) {
    await step(index === 0 ? "取消置顶，普通组标题进入并平滑补位" : "取消最后一条置顶，组标题退出且列表保持稳定", async () => {
      await openActions(computer);
      await action(menu.getByRole("menuitem", { name: "取消置顶", exact: true }));
      await expect(menu).toHaveCount(0);
      await expect(navigation.getByRole("region", { name: "会话", exact: true })
        .locator(`${sessionSelect}[aria-description^="${computer}"]`)).toBeVisible();
      if (index === 1) await expect(pinned).toHaveCount(0);
      await expect(draft).toHaveValue(draftBefore);
    });
  }
  const protocol = await audit();
  expect(protocol.control.requests.set_session_pin).toBe(writesBefore + 4);
  expect(protocol.control.responses.set_session_pin_result).toBe(repliesBefore + 4);
}

async function checkComputerManagement({ page, mobile, navigation, openNavigation, action, step }) {
  const entry = navigation.getByRole("button").filter({ hasText: "全部电脑" });
  const panel = page.getByRole("dialog", { name: mobile ? "按电脑筛选" : /全部电脑/, exact: mobile });
  const menu = page.getByRole("menu");
  const renameDialog = page.getByRole("dialog", { name: "重命名电脑", exact: true });
  const removal = page.getByRole("dialog", { name: `删除 ${renamedComputer} 的配对？`, exact: true });
  const deviceActions = (computer) => panel.getByRole("button", { name: `${computer} 的电脑操作`, exact: true });
  const demoRow = navigation.getByTestId("chat-session-row").filter({ hasText: DEMO_TITLE });
  const expectRenamedRow = async () => {
    await expect(demoRow).toHaveAttribute("data-liveness", "online");
    await expect(demoRow.locator(".pwa-chat-session-copy > span")).toContainText(renamedComputer);
  };
  const openManagement = async (computer) => {
    await expect(entry).toContainText("2/2 台在线");
    await action(entry);
    await expect(panel.getByText(computer, { exact: true })).toBeVisible();
    await expect(panel.getByText(COMPANION_COMPUTER, { exact: true })).toBeVisible();
  };

  await step("打开电脑管理，确认两台电脑在线", () => openManagement(DEMO_COMPUTER));
  await step("打开工作电脑的操作菜单", async () => {
    await action(deviceActions(DEMO_COMPUTER));
    await expect(menu.getByRole("menuitem", { name: `重命名 ${DEMO_COMPUTER}`, exact: true })).toBeVisible();
  });
  const name = renameDialog.getByRole("textbox", { name: "电脑名称", exact: true });
  await step("选择重命名，查看当前名称", async () => {
    await action(menu.getByRole("menuitem", { name: `重命名 ${DEMO_COMPUTER}`, exact: true }));
    await expect(panel).toHaveCount(0);
    await expect(name).toHaveValue(DEMO_COMPUTER);
  });
  await step("输入并保存工作电脑的新名称", async () => {
    await name.fill(renamedComputer);
    await action(renameDialog.getByRole("button", { name: "保存", exact: true }));
    await expect(renameDialog).toHaveCount(0);
    if (!mobile) await expectRenamedRow();
  });
  if (mobile) await step("重新打开移动导航，核对电脑新名称", async () => {
    await openNavigation();
    await expectRenamedRow();
  });
  await step("重新打开电脑管理，核对新旧名称", async () => {
    await openManagement(renamedComputer);
    await expect(panel.getByText(DEMO_COMPUTER, { exact: true })).toHaveCount(0);
  });
  await step("打开已重命名电脑的操作菜单", async () => {
    await action(deviceActions(renamedComputer));
    await expect(menu.getByRole("menuitem", { name: `删除 ${renamedComputer}`, exact: true })).toBeVisible();
  });
  await step("查看删除配对的确认对话框", async () => {
    await action(menu.getByRole("menuitem", { name: `删除 ${renamedComputer}`, exact: true }));
    await expect(panel).toHaveCount(0);
    await expect(removal).toBeVisible();
    await expect(removal.getByRole("button", { name: "删除配对", exact: true })).toBeEnabled();
  });
  await step("取消删除，确认电脑仍然配对", async () => {
    await action(removal.getByRole("button", { name: "取消", exact: true }));
    await expect(removal).toHaveCount(0);
    await expect(entry).toContainText("2/2 台在线");
    await expectRenamedRow();
  });
}

export async function runWorkspace({ page, url, layout, step }) {
  const mobile = layout === "mobile";
  const action = (locator) => mobile ? locator.tap() : locator.click();
  const main = page.getByRole("main");
  const navigation = mobile ? page.getByRole("dialog", { name: /Pi Deck.*工作区/ })
    : page.getByRole("complementary", { name: "工作区导航", exact: true });
  const navigationToggle = main.getByRole("button", { name: "打开导航", exact: true });
  const sheet = page.locator(".pwa-session-sheet");
  const online = navigation.getByRole("region", { name: "会话", exact: true }).locator('[data-liveness="online"]');
  // 每台电脑在此场景各有一条在线会话；主标题变化不影响按电脑定位。
  const companionRow = online.filter({ has: page.locator(`${sessionSelect}[aria-description^="${COMPANION_COMPUTER}"]`) });
  const target = main.getByTestId("chat-target-computer");
  const projectTarget = main.getByTestId("chat-target-project");
  const send = main.getByTestId("chat-first-send");
  const modelChip = ({ name, thinking_level }) => main.getByRole("button", { name: `模型与思考设置，当前 ${name}，思考级别 ${thinking_level}`, exact: true });
  const menu = page.getByRole("menu");
  const audit = () => page.evaluate(() => window.__pwaRecording.snapshot());
  const inspectionCount = async () => (await audit()).control.responses.inspect_project_launch_result ?? 0;
  const readyCount = async () => (await audit()).session.responses.session_ready ?? 0;
  const demoSession = online.locator(`${sessionSelect}[aria-description^="${DEMO_COMPUTER}"]`);
  const assertLive = async (title) => {
    if (mobile) await expect(main.locator(".pwa-session-trigger-title")).toHaveText(title);
    else await expect(main.getByRole("heading", { name: title, exact: true })).toBeVisible();
    await expect(main.locator(".pwa-composer-input")).toBeEditable();
    await expect(main.getByRole("button", { name: /^(停止实例|恢复会话)$/ })).toHaveCount(0);
  };
  const openNavigation = async () => {
    await action(navigationToggle);
    await expect(navigation).toBeVisible();
    await expect(navigationToggle).toHaveAttribute("aria-expanded", "true");
  };

  await step("打开工作区，连接工作电脑的在线会话", async () => {
    await page.goto(url);
    await assertLive(DEMO_TITLE);
    await expect.poll(readyCount).toBeGreaterThan(0);
    if (!mobile) await expect(demoSession).toHaveAttribute("aria-current", "true");
  });
  if (mobile) await step("打开移动导航，找到当前会话和新会话入口", async () => {
    await openNavigation();
    await expect(demoSession).toHaveAttribute("aria-current", "true");
    await expect(navigation.getByTestId("chat-new")).toBeVisible();
  });
  await step("打开新会话，不发送消息", async () => {
    await action(navigation.getByTestId("chat-new"));
    if (mobile) await expect(sheet).toHaveCount(0);
    await expect(main.getByRole("heading", { name: "开始新会话", exact: true })).toBeVisible();
    await expect(send).toBeDisabled();
    const chip = modelChip(DEMO_LAUNCH_MODEL);
    await expect(chip).toHaveText(DEMO_LAUNCH_MODEL.name);
    expectNoWorkerRequests(await audit());
  });
  await step("打开顶托盘电脑菜单，查看两台在线电脑", async () => {
    await action(target);
    for (const label of [DEMO_COMPUTER, COMPANION_COMPUTER]) {
      await expect(menu.getByTestId("chat-computer").filter({ hasText: label })).toBeEnabled();
    }
    await expect.poll(async () => [DEMO_COMPUTER, COMPANION_COMPUTER].includes(await target.getAttribute("title"))).toBe(true);
  });
  await step("选择另一台电脑并查看其项目，不启动 Worker", async () => {
    const previous = await target.getAttribute("title");
    expect([DEMO_COMPUTER, COMPANION_COMPUTER]).toContain(previous);
    const next = previous === DEMO_COMPUTER ? COMPANION_COMPUTER : DEMO_COMPUTER;
    const nextProject = next === DEMO_COMPUTER ? DEMO_PROJECT.name : COMPANION_PROJECT_NAME;
    const before = await inspectionCount();
    await action(menu.getByTestId("chat-computer").filter({ hasText: next }));
    await expect(menu).toHaveCount(0);
    await expect(target).toHaveText(next);
    await action(projectTarget);
    await action(menu.getByTestId("chat-project").filter({ hasText: nextProject }));
    await expect(menu).toHaveCount(0);
    await expect(projectTarget).toHaveText(nextProject);
    await expect.poll(inspectionCount).toBeGreaterThan(before);
    await expect(modelChip(DEMO_LAUNCH_MODEL)).toBeEnabled();
    await expect(send).toBeDisabled();
    expectNoWorkerRequests(await audit());
  });
  await step("预选目录中的模型，核对该模型支持的思考级别", async () => {
    const settings = page.getByRole("region", { name: "模型与思考", exact: true });
    await action(modelChip(DEMO_LAUNCH_MODEL));
    const range = settings.getByRole("slider", { name: "思考级别", exact: true });
    await expect(range).toHaveAttribute("aria-valuetext", DEMO_LAUNCH_MODEL.thinking_level);
    await action(settings.getByRole("button", { name: /^切换模型/ }));
    const models = settings.getByRole("group", { name: "切换模型", exact: true });
    await expect(models.getByRole("button", { name: /^Atlas Pro/ })).toHaveAttribute("data-selected", "true");
    await action(models.getByRole("button", { name: /^Cedar Code/ }));
    await expect(settings).toBeVisible();
    await expect(models).toHaveCount(0);
    await expect(modelChip(DEMO_LAUNCH_ALTERNATIVE)).toHaveText(DEMO_LAUNCH_ALTERNATIVE.name);
    await expect(range).toHaveCount(0);
    await action(modelChip(DEMO_LAUNCH_ALTERNATIVE));
    await expect(settings).toHaveCount(0);
    expectNoWorkerRequests(await audit());
  });
  await step("切到 Pi 命令面板，插入静态 Skill 作为草稿", async () => {
    const commands = page.getByRole("region", { name: "Pi 命令", exact: true });
    await action(main.getByRole("button", { name: "Pi 命令", exact: true }));
    await expect(commands.getByRole("button", { name: `/${DEMO_LAUNCH_PROMPT}`, exact: true })).toBeEnabled();
    await expect(commands.getByRole("button", { name: /^\/(new|compact)\b/ })).toHaveCount(0);
    await action(commands.getByRole("button", { name: `/${DEMO_LAUNCH_SKILL}`, exact: true }));
    await expect(main.getByTestId("chat-first-input")).toHaveValue(`/${DEMO_LAUNCH_SKILL} `);
    await expect(send).toBeEnabled();
    const protocol = await audit();
    expectNoWorkerRequests(protocol);
    for (const type of ["list_project_models", "list_project_commands"]) {
      expect(protocol.control.requests[type]).toBeGreaterThan(0);
      expect(protocol.control.responses[`${type}_result`]).toBeGreaterThan(0);
    }
    for (const type of ["model_set", "thinking_set", "user_message"]) expect(protocol.session.requests[type]).toBeUndefined();
  });
  if (mobile) {
    await step("展开移动导航抽屉", async () => {
      await openNavigation();
      await expect(companionRow).toBeVisible();
    });
    await step("关闭移动导航抽屉，回到新会话", async () => {
      await action(navigation.getByRole("button", { name: "关闭导航", exact: true }));
      await expect(sheet).toHaveCount(0);
      await expect(navigationToggle).toHaveAttribute("aria-expanded", "false");
      await expect(target).toBeVisible();
    });
    await step("重新打开移动导航，找到电脑管理入口", openNavigation);
  } else {
    const collapse = page.getByRole("button", { name: "收起侧栏", exact: true });
    const expand = page.getByRole("button", { name: "展开侧栏", exact: true });
    await step("收起桌面侧栏，保留新会话和展开入口", async () => {
      await action(collapse);
      await expect(navigation).toHaveCount(0);
      await expect(expand).toBeVisible();
      await expect(page.getByRole("button", { name: "新会话", exact: true })).toBeVisible();
    });
    await step("重新展开桌面侧栏", async () => {
      await action(expand);
      await expect(navigation).toBeVisible();
      await expect(collapse).toBeVisible();
    });
  }
  await checkSessionPinning({ page, navigation, action, step });
  await checkComputerManagement({ page, mobile, navigation, openNavigation, action, step });
  await step("切换到设计电脑的在线会话，等待新握手和正文", async () => {
    await expect(companionRow).toHaveAttribute("data-liveness", "online");
    const before = await readyCount();
    await action(companionRow.locator(sessionSelect));
    if (mobile) await expect(sheet).toHaveCount(0);
    // 未命名会话的顶栏回退到项目名，首条正文不是顶栏标题。
    await assertLive(COMPANION_PROJECT_NAME);
    await expect(main.locator(".pwa-message.assistant").getByText(COMPANION_REPLY, { exact: true })).toBeVisible();
    await expect.poll(readyCount).toBeGreaterThan(before);
  });
  const status = mobile ? page.getByRole("dialog", { name: "会话状态", exact: true }) : page.getByRole("complementary", { name: "会话状态", exact: true });
  await step("查看当前确认的模型、思考与状态时间", async () => {
    if (mobile) await action(main.getByRole("button", { name: "会话状态", exact: true }));
    await expect(status.getByText("Atlas Pro", { exact: true })).toBeVisible();
    await expect(status.getByText("medium", { exact: true })).toBeVisible();
    await expect(status.getByText("12.0%", { exact: true })).toBeVisible();
    await expect(status.locator("time")).toHaveCount(1);
  });
  await step("三组可独立开合：全展开后原位收起用量", async () => {
    const usage = status.getByRole("button", { name: /^用量/ });
    const controls = await usage.getAttribute("aria-controls");
    const detail = page.locator(`[id="${controls}"]`);
    await action(usage);
    await expect(usage).toHaveAttribute("aria-expanded", "true");
    await expect(detail).not.toHaveAttribute("inert");
    await expect(status.getByText("输入", { exact: true })).toBeVisible();
    await action(usage);
    await expect(usage).toHaveAttribute("aria-expanded", "false");
    await expect(detail).toHaveAttribute("inert");
    await expect.poll(() => detail.evaluate(node => node.getBoundingClientRect().height)).toBeLessThan(0.5);
    await expect(status.getByText("medium", { exact: true })).toBeVisible();
  });
  await step("电脑断线：最近确认的信息和动态扩展原位保留", async () => {
    await page.evaluate(() => window.__pwaRecording.disconnectCompanion());
    await expect(status.getByText("电脑已离线。", { exact: true })).toHaveCount(0);
    await expect(status.getByText("Atlas Pro", { exact: true })).toBeVisible();
    await expect(status.getByText("12.0%", { exact: true })).toBeVisible();
    await expect(status.getByText("demo/workspace-layout", { exact: true })).toBeVisible();
    await expect(status.locator("time")).toHaveText(/^\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/);
    await expect(status.getByText("布局验收通过", { exact: true })).toBeVisible();
  });
  if (mobile) await step("收起并重新打开离线状态抽屉，记录保持可读", async () => {
    await page.keyboard.press("Escape");
    await expect(status).toHaveCount(0);
    await expect(main.getByRole("button", { name: "会话状态", exact: true })).toBeFocused();
    await action(main.getByRole("button", { name: "会话状态", exact: true }));
    await expect(status.getByText("布局验收通过", { exact: true })).toBeVisible();
    await expect(status.getByText("Atlas Pro", { exact: true })).toBeVisible();
    await expect(status.locator("time")).toHaveText(/^\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/);
  });
  const protocol = await audit();
  expectNoWorkerRequests(protocol);
  expect(protocol.errors).toEqual([]);
  return protocol;
}
