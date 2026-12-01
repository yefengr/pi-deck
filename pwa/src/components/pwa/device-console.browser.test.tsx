import { expect, test, vi } from "vitest";
import { renderPwa } from "@/test/browser/render";
import { getMessages } from "@/lib/i18n";
import { DeviceConsole, type DeviceConsoleProps } from "./device-console";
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
