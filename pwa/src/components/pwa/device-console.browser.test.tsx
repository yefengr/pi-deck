import { expect, test, vi } from "vitest";
import { renderPwa } from "@/test/browser/render";
import { getMessages } from "@/lib/i18n";
import { DeviceConsole, type DeviceConsoleProps } from "./device-console";
import { WorkspaceConsoleEntry } from "./workspace-view";
import type { SlotSummary } from "@pi-deck/protocol/control";

const project = { project_id: "123e4567-e89b-42d3-a456-426614174001", name: "项目 Alpha" };
const slot: SlotSummary = { slot_id: "123e4567-e89b-42d3-a456-426614174002", project_id: project.project_id, session_id: "123e4567-e89b-42d3-a456-426614174003", runtime_instance_id: "123e4567-e89b-42d3-a456-426614174004", state: "ready" };
function props(overrides: Partial<DeviceConsoleProps> = {}): DeviceConsoleProps {
  return { deviceName: "电脑 Alpha", online: true, projects: [project], slots: [], onlineSlotIds: new Set(), loading: false, error: null, pending: [],
    onRefresh: vi.fn(), onMoreProjects: vi.fn(), onMoreSlots: vi.fn(), onStart: vi.fn(), onResume: vi.fn(), onStop: vi.fn(), onEnter: vi.fn(), onQuery: vi.fn(), ...overrides };
}
test("zero workers has an authorized project start entry, not a dead session empty state", async () => {
  const p = props(); const view = await renderPwa(<DeviceConsole {...p} />); const copy = getMessages().console;
  await expect.element(view.getByText(copy.controlOnline)).toBeVisible();
  await view.getByRole("button", { name: copy.startLabel(project.name), exact: true }).click();
  expect(p.onStart).toHaveBeenCalledWith(project.project_id); expect(p.onEnter).not.toHaveBeenCalled(); await view.unmount();
});
test("offline cache is not permission to start, stop, enter or resume", async () => {
  const p = props({ online: false, slots: [slot], onlineSlotIds: new Set([slot.slot_id]) }); const view = await renderPwa(<DeviceConsole {...p} />);
  const copy = getMessages().console;
  await expect.element(view.getByRole("button", { name: copy.startLabel(project.name), exact: true })).toBeDisabled();
  await expect.element(view.getByRole("button", { name: copy.enterLabel(`${project.name} ${slot.slot_id.slice(0, 8)}`), exact: true })).toBeDisabled();
  await expect.element(view.getByRole("button", { name: copy.stopLabel(`${project.name} ${slot.slot_id.slice(0, 8)}`), exact: true })).toBeDisabled(); await view.unmount();
});
test("unknown shows a specific prohibition and never exposes resume", async () => {
  const unknown = { slot_id: slot.slot_id, project_id: slot.project_id, session_id: slot.session_id };
  const p = props({ slots: [{ ...unknown, state: "unknown" }] }); const view = await renderPwa(<DeviceConsole {...p} />); const copy = getMessages().console;
  await expect.element(view.getByText(copy.unknownReason)).toBeVisible();
  await expect.element(view.getByRole("button", { name: copy.unknownLabel(`${project.name} ${slot.slot_id.slice(0, 8)}`) })).toBeDisabled();
  expect(p.onResume).not.toHaveBeenCalled(); await view.unmount();
});
test("pending uses read-only result query while live resumed slot still supports enter and stop", async () => {
  const p = props({ slots: [slot], onlineSlotIds: new Set([slot.slot_id]), pending: [{ operation: "start_slot", projectId: project.project_id, requestId: "start" }, { operation: "resume_slot", slotId: slot.slot_id, requestId: "resume" }] });
  const view = await renderPwa(<DeviceConsole {...p} />); const copy = getMessages().console;
  await view.getByRole("button", { name: copy.checkResultLabel(project.name), exact: true }).click();
  expect(p.onQuery).toHaveBeenCalledWith("start"); expect(p.onStart).not.toHaveBeenCalled();
  await view.getByRole("button", { name: copy.enterLabel(`${project.name} ${slot.slot_id.slice(0, 8)}`), exact: true }).click();
  expect(p.onEnter).toHaveBeenCalledWith(slot.slot_id); await view.unmount();
});
test("offline disables refresh and the retry that performs the same refresh", async () => {
  const p = props({ online: false, error: "not_found" }); const view = await renderPwa(<DeviceConsole {...p} />); const copy = getMessages().console;
  await expect.element(view.getByRole("button", { name: copy.refresh, exact: true })).toBeDisabled();
  await expect.element(view.getByRole("button", { name: getMessages().common.retry, exact: true })).toBeDisabled();
  await expect.element(view.getByText(copy.errors.not_found)).toBeVisible();
  await view.unmount();
});
test("loading guards refresh and retry while online, and retry reuses the refresh action", async () => {
  const busy = props({ loading: true, error: "transport" }); const busyView = await renderPwa(<DeviceConsole {...busy} />);
  const copy = getMessages();
  await expect.element(busyView.getByRole("button", { name: copy.console.refresh, exact: true })).toBeDisabled();
  await expect.element(busyView.getByRole("button", { name: copy.common.retry, exact: true })).toBeDisabled();
  await busyView.unmount();

  const ready = props({ error: "transport" }); const readyView = await renderPwa(<DeviceConsole {...ready} />);
  const retry = readyView.getByRole("button", { name: copy.common.retry, exact: true });
  await expect.element(retry).toBeEnabled();
  await retry.click();
  expect(ready.onRefresh).toHaveBeenCalledOnce();
  await readyView.unmount();
});
test.each([
  { online: false, loading: false, enabled: false },
  { online: true, loading: true, enabled: false },
  { online: true, loading: false, enabled: true },
])("pagination is gated when online=$online and loading=$loading", async ({ enabled, online, loading }) => {
  const p = props({ online, loading, projectCursor: "next-projects", slotCursor: "next-slots" });
  const view = await renderPwa(<DeviceConsole {...p} />);
  const copy = getMessages().console;
  for (const [name, handler] of [[copy.moreProjects, p.onMoreProjects], [copy.moreSlots, p.onMoreSlots]] as const) {
    const button = view.getByRole("button", { name, exact: true });
    if (enabled) {
      await expect.element(button).toBeEnabled();
      await button.click();
      expect(handler).toHaveBeenCalledOnce();
    } else {
      await expect.element(button).toBeDisabled();
      expect(handler).not.toHaveBeenCalled();
    }
  }
  await view.unmount();
});

test("pending result actions share the compact console sizing", async () => {
  const p = props({ slots: [slot], pending: [{ operation: "resume_slot", slotId: slot.slot_id, requestId: "resume" }] });
  const view = await renderPwa(<DeviceConsole {...p} />); const copy = getMessages().console;
  const name = `${project.name} ${slot.slot_id.slice(0, 8)}`;
  const check = view.getByRole("button", { name: copy.checkResultLabel(name), exact: true });
  const refresh = view.getByRole("button", { name: copy.refresh, exact: true });
  expect(Math.round(check.element().getBoundingClientRect().height)).toBe(Math.round(refresh.element().getBoundingClientRect().height));
  await view.unmount();
});
test("side console entry marks the status node online and keeps active state on the entry button", async () => {
  const onOpenConsole = vi.fn();
  const view = await renderPwa(<WorkspaceConsoleEntry onOpenConsole={onOpenConsole} consoleActive controlOnline />);
  const copy = getMessages().console;
  const status = view.getByText(copy.controlOnline);
  await expect.element(status).toHaveAttribute("data-online", "true");
  expect(status.element().className).toContain("pwa-console-entry-status");
  expect(status.element().getAttribute("data-active")).toBeNull();
  const button = view.getByRole("button", { name: new RegExp(copy.entry) });
  expect(button.element().getAttribute("data-active")).toBe("true");
  expect(button.element().getAttribute("aria-current")).toBe("page");
  await button.click();
  expect(onOpenConsole).toHaveBeenCalledOnce();
  await view.unmount();
});
