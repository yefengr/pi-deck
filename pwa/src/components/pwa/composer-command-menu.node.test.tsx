import { expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { WireCommand } from "@pi-deck/protocol/session";
import type { WireModel } from "@/lib/pi-deck/types";
import { ComposerCommandMenuPanel, type ComposerCommandMenuPanelProps } from "./composer-command-menu";
import { ComposerModelSettingsMenuPanel, type ComposerModelSettingsMenuPanelProps } from "./composer-model-settings";
import { PwaUiProvider } from "./pwa-ui-provider";

const model: WireModel = {
  id: "claude-sonnet-4",
  name: "Claude Sonnet 4",
  provider: "anthropic",
  reasoning: true,
  context_window: 200000,
  vision: true,
};

const sessionProps: ComposerCommandMenuPanelProps = {
  isOnline: true,
  isWorking: false,
  pendingAction: null,
  onCompactSession: () => {},
};

const settingsProps: Omit<ComposerModelSettingsMenuPanelProps, "view"> = {
  isOnline: true,
  pendingAction: null,
  models: [model],
  currentModel: model,
  currentModelFallback: null,
  thinking: "medium",
  onSetModel: () => {},
  onSetThinking: () => {},
  onBack: () => {},
  onOpenModels: () => {},
  availableThinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
};

function renderSession(overrides: Partial<ComposerCommandMenuPanelProps> = {}): string {
  return renderToStaticMarkup(<PwaUiProvider><ComposerCommandMenuPanel {...sessionProps} {...overrides} /></PwaUiProvider>);
}

function renderSettings(view: ComposerModelSettingsMenuPanelProps["view"], overrides: Partial<ComposerModelSettingsMenuPanelProps> = {}): string {
  return renderToStaticMarkup(<PwaUiProvider><ComposerModelSettingsMenuPanel {...settingsProps} {...overrides} view={view} /></PwaUiProvider>);
}

test("keeps compact as the default Pi command and omits /new in shared slash menu fixtures", () => {
  const html = renderSession();

  expect(html.match(/data-composer-panel-item="true"/g)).toHaveLength(1);
  expect(html).not.toMatch(/mantine-Menu-item|role="menuitem"/);
  expect(html).not.toMatch(/\/new|New session/);
  expect(html).toMatch(/\/compact/);
  expect(html).toMatch(/Compact context/);
  expect(html).not.toMatch(/\/name/);
  expect(html).not.toMatch(/\/model/);
  expect(html).not.toMatch(/\/thinking/);
  expect(html).not.toMatch(/Change model/);
  expect(html).not.toMatch(/Thinking level/);
});

test("reserves /name for the live built-in instead of presenting a duplicate discovered command", () => {
  const commands: WireCommand[] = [{ name: "name", source: "extension" }];
  expect(renderSession({ commands, prefix: "na" })).toContain("No matching commands.");
  const options = { commands, prefix: "nAm", showSessionNameCommand: true, canInsert: true, onSelect: () => {} };
  const html = renderSession(options);
  expect(html.match(/<code>\/name<\/code>/g)).toHaveLength(1);
  expect(html).toContain('aria-label="Built-in commands"');
  expect(html).toContain("Rename session");
  expect(html).not.toContain('disabled=""');
  expect(renderSession({ ...options, isOnline: false })).toContain('disabled=""');
});

test("shows /reload only as an online managed built-in and disables it while busy", () => {
  const commands: WireCommand[] = [{ name: "reload", source: "extension" }, { name: "reload-other", source: "extension" }];
  const options = { commands, prefix: "ReL", canInsert: true, onSelect: () => {}, onReloadSession: () => {} };
  const html = renderSession(options);
  expect(html.match(/<code>\/reload<\/code>/g)).toHaveLength(1);
  expect(html).toContain("Reload session resources");
  expect(html).not.toContain('disabled=""');
  for (const override of [{ hideBuiltins: true }, { isOnline: false }, { onReloadSession: undefined }]) {
    expect(renderSession({ ...options, ...override })).not.toContain("Reload session resources");
  }
  for (const override of [{ isWorking: true }, { pendingAction: "session_reload" as const }]) {
    expect(renderSession({ ...options, ...override })).toContain('disabled=""');
  }
});

test("withdraw is only an operation gate, not a slash command", () => {
  const html = renderSession({ pendingAction: "session_message_withdraw", showSessionNameCommand: true, canInsert: true, onSelect: () => {}, onReloadSession: () => {} });
  const buttons = html.match(/<button\b[^>]*>/g) ?? [];
  expect(buttons).toHaveLength(3);
  expect(buttons.every((button) => button.includes('disabled=""'))).toBe(true);
  expect(html).not.toMatch(/\/withdraw|\/session_message_withdraw/i);
});

test("groups discovered commands by source, preserves spelling and reports truncation", () => {
  const commands: WireCommand[] = [
    { name: "skill:Review", source: "skill" }, { name: "Daily", source: "prompt" }, { name: "ReviewNow", source: "extension" },
  ];
  const list = renderSession({ commands, truncated: true });
  expect(list).toContain('role="group" aria-label="Built-in commands"');
  expect(list).toContain('role="group" aria-label="Skills"');
  expect(list).toContain('role="group" aria-label="Prompt templates"');
  expect(list).toContain('role="group" aria-label="Extension commands"');
  expect(list).toContain("/ReviewNow");
  expect(list).toContain("Only part of the command list is shown.");
  const filtered = renderSession({ commands, prefix: "sKILL:r" });
  expect(filtered).toContain("/skill:Review");
  expect(filtered).not.toContain("/Daily");
  expect(filtered).not.toContain("/ReviewNow");
  expect(filtered).not.toContain("/compact");
  expect(renderSession({ commands, prefix: "eview" })).toContain("No matching commands.");
});

test("cold command catalogs hide builtins and distinguish loading, error, empty and filtered misses", () => {
  const cold = { hideBuiltins: true };
  const empty = renderSession(cold);
  expect(empty).not.toMatch(/\/new|\/compact/);
  expect(empty).toContain("No commands available.");
  expect(renderSession({ ...cold, commandsStatus: "loading" })).toContain("Loading commands…");
  const error = renderSession({ ...cold, commandsStatus: "error", onRetryCommands: () => {} });
  expect(error).toContain("Could not load commands.");
  expect(error).toContain("Retry");
  expect(error).not.toContain("No commands available.");
  expect(renderSession({ ...cold, commands: [{ name: "Daily", source: "prompt" }], prefix: "other" })).toContain("No matching commands.");
});

test("model pagination adds a non-closing action and retains loaded items during retry", () => {
  const html = renderSettings("models", { modelsHasMore: true, onMoreModels: () => {}, modelsStatus: "error", onRetryModels: () => {} });
  expect(html).toContain("Load more models");
  expect(html).toContain("Retry");
  expect(html).toContain("Claude Sonnet 4");
});

test("disables compact while working, offline or when another action is pending", () => {
  for (const override of [{ isWorking: true }, { isOnline: false }, { pendingAction: "model_set" as const }]) {
    const html = renderSession(override);
    expect((html.match(/disabled=""/g) ?? []).length).toBe(1);
  }
});

test("renders the compact model and thinking control without a separate thinking entry", () => {
  const html = renderSettings("settings");
  expect(html).toMatch(/role="group" aria-label="Model and thinking"/);
  expect(html).toContain('aria-label="Change model · Claude Sonnet 4"');
  expect(html).toMatch(/aria-label="Change model"[^>]*inert=""/);
  expect(html).toContain('type="range" aria-label="Thinking level" aria-valuetext="medium"');
  expect(html).not.toMatch(/\/new|\/compact/);
});

test("shows the endpoint fallback and the explicit unavailable state in the settings root", () => {
  const fallback = renderSettings("settings", { currentModel: null, currentModelFallback: "GPT-5.4" });
  expect(fallback).toMatch(/GPT-5.4/);
  expect(fallback).not.toMatch(/Current model unavailable/);

  const unavailable = renderSettings("settings", { currentModel: null, currentModelFallback: null });
  expect(unavailable).toMatch(/Current model unavailable/);
});

test("disables every settings entry offline or when another action is pending", () => {
  for (const override of [{ pendingAction: "model_set" as const }, { isOnline: false }]) {
    const html = renderSettings("settings", override);
    expect(html.match(/<button[^>]*aria-label="Change model · Claude Sonnet 4"[^>]*>/)?.[0]).toContain('disabled=""');
    const slider = html.match(/<input[^>]*type="range"[^>]*>/)?.[0];
    if (override.isOnline === false) expect(slider).toContain('disabled=""');
    else expect(slider).toBeUndefined();
  }
});

test("renders the model name above its provider and ID, marking only the current model", () => {
  const html = renderSettings("models", { models: [model, { ...model, provider: "local", id: "local-sonnet" }, { ...model, name: " ", id: "untitled" }] });

  expect(html).toMatch(/role="group" aria-label="Change model"/);
  expect(html).toMatch(/data-composer-panel-item="true"/);
  expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
  expect(html).toMatch(/Collapse model list/);
  expect(html).toContain("<span>Claude Sonnet 4</span><small>anthropic · claude-sonnet-4</small>");
  expect(html).toContain("<span>Claude Sonnet 4</span><small>local · local-sonnet</small>");
  expect(html).toContain("<span>untitled</span><small>anthropic · untitled</small>");
  expect(html).toMatch(/aria-label="Current model"/);
});

test("shows reported thinking levels in host order and marks the active tick", () => {
  const full = renderSettings("settings");
  for (const level of ["Off", "Minimal", "Low", "Medium", "High", "XHigh", "Max"]) expect(full).toMatch(new RegExp(`>${level}<`));
  expect(full).toContain('data-current="true">Medium');
  const html = renderSettings("models", { availableThinkingLevels: ["xhigh", "off", "low"], thinking: "low" });
  expect([...html.matchAll(/<span[^>]*>(XHigh|Off|Low)<\/span>/g)].map((match) => match[1])).toEqual(["XHigh", "Off", "Low"]);
  expect(html).toContain('aria-valuetext="low"');
});

test.each([undefined, null, [], ["off"], ["high", "xhigh"]] as const)("hides the slider when no adjustable confirmed level is available (%j)", availableThinkingLevels => {
  const html = renderSettings("settings", { availableThinkingLevels });
  expect(html).not.toContain('type="range"');
  expect(html).not.toMatch(/>Off</);
  expect(html).toContain('aria-label="Change model · Claude Sonnet 4"');
});

test("keeps collapse enabled while model options are pending and hides the previous model's dial", () => {
  const html = renderSettings("models", { pendingAction: "model_set" });
  expect(html).not.toContain('type="range"');
  const collapse = html.match(/<button[^>]*aria-label="Collapse model list"[^>]*>/)?.[0];
  expect(collapse).toBeDefined();
  expect(collapse).not.toContain('disabled=""');
});

test("keeps an empty model catalog readable with a collapse action", () => {
  const html = renderSettings("models", { models: [] });
  expect(html).toContain("No models available.");
  expect(html.match(/data-composer-panel-item="true"/g)).toHaveLength(1);
  expect(html).toContain("Collapse model list");
});
