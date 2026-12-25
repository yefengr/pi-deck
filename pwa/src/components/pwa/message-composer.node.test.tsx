import { expect, test } from "vitest";
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { zh } from "@/lib/i18n/messages/zh";
import { MessageComposer, ReadOnlyComposer } from "./message-composer";
import { PwaUiProvider } from "./pwa-ui-provider";

const commonProps = {
  attachments: [], canAttach: true, sendingAttachments: false, isOnline: true, stopping: false,
  onDraftChange: () => {}, onSend: () => {}, onStop: () => {}, onAddFiles: () => {},
  onRemoveAttachment: () => {}, onRetryAttachment: () => {}, commandModels: [], commandCurrentModel: null,
  commandCurrentModelFallback: null, commandThinking: "off" as const, commandPendingAction: null,
  onCompactSession: () => {}, onSetModel: () => {}, onSetThinking: () => {}, onCommandsOpen: () => {},
};
function renderComposer(overrides: Partial<ComponentProps<typeof MessageComposer>> = {}) {
  return renderToStaticMarkup(<PwaUiProvider><MessageComposer {...commonProps} draft="" isWorking={false} {...overrides} /></PwaUiProvider>);
}
function button(html: string, label: string) {
  return html.match(new RegExp(`<button\\b(?=[^>]*\\baria-label="${label}")[^>]*>(?:(?!<\\/button>)[\\s\\S])*?<\\/button>`))?.[0] ?? "";
}
const attachment = { id: "file", fileName: "notes.txt", byteLength: 1024, status: "draft" as const };

test("renders Mantine textarea, a native multi-file input and a disabled empty Send", () => {
  const html = renderComposer();
  expect(html).toContain('rows="1"');
  expect(html).toContain('placeholder="Message your agent…"');
  expect(button(html, "Add attachments")).toMatch(/pwa-composer-icon/);
  expect(button(html, "Pi commands")).toMatch(/aria-expanded="false"/);
  expect(button(html, "Send message")).toMatch(/disabled=""/);
  expect(button(html, "Send message")).toMatch(/lucide-arrow-up/);
  expect(html).not.toContain("pwa-composer-menu-panel");
  // 提示插槽常驻以过渡高度，没有提示时不渲染提示行本身。
  expect(html).not.toContain("pwa-composer-hint-line");
  const fileInputs = html.match(/<input\b[^>]*type="file"[^>]*>/g);
  expect(fileInputs).toHaveLength(1);
  expect(fileInputs?.[0]).toContain('multiple=""');
  expect(fileInputs?.[0]).not.toMatch(/\b(?:accept|capture)=/);
});

test("history recovery disables Send without locking the draft or Stop", () => {
  const html = renderComposer({ draft: "Keep this draft", sendReady: false });
  expect(button(html, "Send message")).toContain('disabled=""');
  expect(html).toContain("Keep this draft</textarea>");
  expect(html.match(/<textarea[^>]*>/)?.[0]).not.toMatch(/disabled|readOnly/);
  expect(button(renderComposer({ isWorking: true, sendReady: false }), "Stop current task")).not.toContain('disabled=""');
  expect(button(renderComposer({ draft: "Ready" }), "Send message")).not.toContain('disabled=""');
});

test("new-session mode keeps the card structure, stable first-message locators and an optional top tray", () => {
  const html = renderComposer({ newSession: true, topTray: <aside>Target tray</aside>, draft: "First" });
  expect(html).toContain('data-testid="chat-first-input"');
  expect(html).toContain('data-testid="chat-first-send"');
  expect(html).toContain('placeholder="Send your first message…"');
  expect(html.indexOf("Target tray")).toBeLessThan(html.indexOf('class="pwa-composer-card"'));
  expect(button(html, "Add attachments")).not.toContain('disabled=""');
});

test.each([false, true])("new-session model placeholders do not imply a confirmed thinking level (enabled=%s)", modelSettingsEnabled => {
  const html = renderComposer({ newSession: true, modelSettingsEnabled, commandCurrentModelFallback: "—" });
  expect(html).not.toContain("pwa-composer-model-thinking");
  expect(html).not.toContain("thinking level off");
  const label = "Model and thinking settings, current —";
  expect(button(html, label)).toContain(`title="${label}"`);
  const ready = renderComposer({ newSession: true, commandCurrentModel: { id: "model", name: "Confirmed", provider: "test", reasoning: true, context_window: 1, vision: false }, commandAvailableThinkingLevels: ["off"] });
  expect(ready).not.toContain("pwa-composer-model-thinking");
  expect(button(ready, "Model and thinking settings, current Confirmed, thinking level off")).toContain(">Confirmed</span>");
});

test("launch pending locks editing, sending, attachment mutations and command/model entrances", () => {
  const html = renderComposer({ launchPending: true, draft: "First", attachments: [{ ...attachment, status: "failed" }] });
  expect(html.match(/<textarea[^>]*>/)?.[0]).toContain('readOnly=""');
  const send = button(html, "Starting session and sending message…");
  expect(send).toMatch(/aria-busy="true"/);
  expect(send).toContain("lucide-arrow-up");
  expect(send).not.toContain("pwa-spin");
  expect(html).not.toContain("pwa-composer-hint-line");
  for (const label of ["Starting session and sending message…", "Add attachments", "Remove notes.txt", "Retry notes.txt", "Pi commands", "Model and thinking settings, current Current model unavailable, thinking level off"]) {
    expect(button(html, label), label).toContain('disabled=""');
  }
});

test("command and model settings can be disabled independently of draft and send", () => {
  const html = renderComposer({ commandsEnabled: false, modelSettingsEnabled: false, draft: "Ready" });
  expect(button(html, "Pi commands")).toContain('disabled=""');
  expect(button(html, "Model and thinking settings, current Current model unavailable, thinking level off")).toContain('disabled=""');
  expect(button(html, "Send message")).not.toContain('disabled=""');
  expect(html.match(/<textarea[^>]*>/)?.[0]).not.toContain('readOnly=""');
});

test("model label shows an icon only while configuration is pending", () => {
  const label = "Model and thinking settings, current Current model unavailable, thinking level off";
  expect(button(renderComposer(), label)).not.toContain("<svg");
  expect(button(renderComposer({ commandPendingAction: "model_set" }), label)).toMatch(/lucide-loader-circle[^"\n]* pwa-spin pwa-operation-model-pending/);
});

const reconnectingHint = { text: "Reconnecting…", tone: "neutral" as const, busy: true };

test("keeps offline text editable and places the hint above the card but keeps attachments inside", () => {
  // 断线 3 秒内的抖动不提示：只有应用层给出连接提示时才出现提示行（ADR-20261105）。
  expect(renderComposer({ isOnline: false, canAttach: false })).not.toContain("pwa-composer-hint-line");
  const html = renderComposer({ isOnline: false, canAttach: false, attachments: [attachment], connectionHint: reconnectingHint });
  expect(html.match(/<textarea[^>]*>/)?.[0]).not.toContain('disabled=""');
  expect(button(html, "Pi commands")).toContain('disabled=""');
  expect(button(html, "Send message")).toContain('disabled=""');
  const card = html.indexOf('class="pwa-composer-card"');
  expect(card).toBeGreaterThan(-1);
  expect(html.indexOf("pwa-composer-hint-line")).toBeGreaterThan(-1);
  expect(html.indexOf("pwa-composer-hint-line")).toBeLessThan(card);
  expect(card).toBeLessThan(html.indexOf("pwa-attachment-tiles"));
  expect(html.indexOf("pwa-attachment-tiles")).toBeLessThan(html.indexOf("<textarea"));
  // 附件提示优先于连接提示，同一时刻只有一行。
  const explicit = renderComposer({ isOnline: false, attachmentNotice: { text: "Uploads paused", tone: "error", busy: false }, connectionHint: reconnectingHint });
  expect(explicit).toContain("Uploads paused");
  expect(explicit).not.toContain("Reconnecting…");
});

test("a command conflict takes precedence over current feedback without moving the draft or tray", () => {
  const props = {
    draft: "/review notes", attachments: [attachment], commands: [{ name: "review", source: "prompt" as const }],
    operationHint: { text: "Checking operation", tone: "running" as const, busy: true },
    attachmentNotice: { text: "Upload failed", tone: "error" as const, busy: false },
    connectionHint: reconnectingHint, topTray: <aside>Target tray</aside>,
  };
  const conflict = renderComposer(props);
  expect(conflict).toContain("Prompts and extensions cannot include files");
  expect(conflict).not.toMatch(/Checking operation|Upload failed|Reconnecting…/);
  expect(conflict.indexOf("pwa-composer-hint-line")).toBeLessThan(conflict.indexOf("Target tray"));
  expect(conflict).toContain("/review notes</textarea>");
  expect(conflict).toContain("Remove notes.txt");
  expect(button(conflict, "Send message")).toContain('disabled=""');
  const skill = renderComposer({ ...props, commands: [{ name: "review", source: "skill" }] });
  expect(skill).toContain("Checking operation");
  expect(skill).not.toMatch(/cannot include files|Upload failed|Reconnecting…/);
  expect(button(skill, "Send message")).not.toContain('disabled=""');
});

test("allows the next draft but locks adding and sending during the previous upload", () => {
  const html = renderComposer({ draft: "Review these files", attachments: [], sendingAttachments: true });
  expect(html).not.toContain("Cancel notes.txt");
  expect(button(html, "Add attachments")).toContain('disabled=""');
  expect(button(html, "Send message")).toContain('disabled=""');
  expect(html.match(/<textarea[^>]*>/)?.[0]).not.toContain('readOnly=""');
  expect(html.match(/<textarea[^>]*>/)?.[0]).not.toContain('disabled=""');
  expect(html).toContain("Review these files</textarea>");
});

test.each(["", "   "])("shows only Stop while working with an empty draft %j", draft => {
  const html = renderComposer({ isWorking: true, draft });
  expect(button(html, "Stop current task")).toMatch(/pwa-composer-stop/);
  expect(button(html, "Stop current task")).toMatch(/data-variant="filled"/);
  expect(html).not.toContain('aria-label="Send message"');
  expect(html.match(/<textarea[^>]*>/)?.[0]).not.toContain('disabled=""');
});

test.each([
  { draft: "Continue this task", attachments: [] },
  { draft: "", attachments: [attachment] },
])("shows only an enabled Send while working with content to queue", overrides => {
  const html = renderComposer({ isWorking: true, ...overrides });
  expect(button(html, "Send message")).toMatch(/pwa-composer-send/);
  expect(button(html, "Send message")).not.toContain('disabled=""');
  expect(html).not.toContain('aria-label="Stop current task"');
});

test("shows one disabled pending Stop", () => {
  const html = renderComposer({ isWorking: true, stopping: true });
  expect(button(html, "Stopping current task")).toContain('disabled=""');
  expect(button(html, "Stopping current task")).toContain("lucide-square");
  expect(button(html, "Stopping current task")).not.toContain("pwa-spin");
  expect(html).not.toContain('aria-label="Send message"');
});

test("allows an attachment-only message but disables it when capability is unavailable", () => {
  expect(button(renderComposer({ attachments: [attachment] }), "Send message")).not.toContain('disabled=""');
  expect(button(renderComposer({ attachments: [attachment], canAttach: false }), "Send message")).toContain('disabled=""');
});

test("always renders the model and thinking chip, falling back to the settings label without model metadata", () => {
  const html = renderComposer();
  const chip = button(html, "Model and thinking settings, current Current model unavailable, thinking level off");
  expect(chip).toMatch(/pwa-composer-model/);
  expect(chip).toContain("Model and thinking");
  expect(button(renderComposer({ isOnline: false }), "Model and thinking settings, current Current model unavailable, thinking level off")).toContain('disabled=""');

  const known = renderComposer({ commandCurrentModel: { id: "claude-sonnet-4", name: "Claude Sonnet 4", provider: "anthropic", reasoning: true, context_window: 200000, vision: true } });
  expect(button(known, "Model and thinking settings, current Claude Sonnet 4, thinking level off")).toContain("Claude Sonnet 4");
});

test("keeps the live model settings label without claiming an unknown thinking level", () => {
  const label = "Model and thinking settings, current Atlas Pro";
  const chip = button(renderComposer({ commandCurrentModelFallback: "Atlas Pro", commandThinking: null }), label);
  expect(chip).toContain(`title="${label}"`);
  expect(chip).not.toContain("pwa-composer-model-thinking");
});

test("puts the display channel in the recovery chip's exact accessible name and title without changing its content or send gate", () => {
  const html = renderComposer({ draft: "Keep this draft", sendReady: false, commandCurrentModelFallback: "Catalog model", commandButtonPresentation: { modelName: "Saved model", thinking: "high" }, displayChannel: "Confirmed route" });
  const label = "Model and thinking settings, current Saved model, thinking level high, channel Confirmed route";
  const chip = button(html, label);
  expect(chip).toContain(`title="${label}"`);
  expect(chip.split(">").slice(1).join(">")).toBe('<span class="pwa-composer-model-name">Saved model</span></button>');
  expect(button(html, "Send message")).toContain('disabled=""');
  expect(zh.commands.modelChipLabel("已确认模型", "high", "已确认线路")).toBe("模型与思考设置，当前 已确认模型，思考级别 high，渠道 已确认线路");
});

test.each([
  { thinking: "medium", level: ", thinking level medium", visibleLevel: '<span class="pwa-composer-model-thinking" aria-hidden="true"> · medium</span>' },
  { thinking: null, level: "", visibleLevel: "" },
] as const)("keeps the read-only chip disabled and adds channel only to its complete name (thinking=$thinking)", ({ thinking, level, visibleLevel }) => {
  const html = renderToStaticMarkup(<PwaUiProvider><ReadOnlyComposer notice="Offline history" modelName="Saved model" thinking={thinking} displayChannel="Saved route" /></PwaUiProvider>);
  const label = `Model and thinking settings, current Saved model${level}, channel Saved route`;
  const chip = button(html, label);
  expect(chip).toContain(`title="${label}"`);
  expect(chip).toContain('disabled=""');
  expect(chip.split(">").slice(1).join(">")).toBe(`<span class="pwa-composer-model-name">Saved model</span>${visibleLevel}</button>`);
  expect(button(html, "Send message")).toContain('disabled=""');
});
