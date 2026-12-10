import { expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { WireCommand } from "@pi-deck/protocol/session";
import type { WireModel } from "@/lib/pi-deck/types";
import {
  ComposerCommandMenuPanel,
  ComposerModelSettingsMenuPanel,
  type ComposerCommandMenuPanelProps,
  type ComposerModelSettingsMenuPanelProps,
} from "./composer-command-menu";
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
  onNewSession: () => {},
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
  onOpenThinking: () => {},
};

function renderSession(overrides: Partial<ComposerCommandMenuPanelProps> = {}): string {
  return renderToStaticMarkup(<PwaUiProvider><ComposerCommandMenuPanel {...sessionProps} {...overrides} /></PwaUiProvider>);
}

function renderSettings(view: ComposerModelSettingsMenuPanelProps["view"], overrides: Partial<ComposerModelSettingsMenuPanelProps> = {}): string {
  return renderToStaticMarkup(<PwaUiProvider><ComposerModelSettingsMenuPanel {...settingsProps} {...overrides} view={view} /></PwaUiProvider>);
}

test("keeps new and compact as the default Pi commands in shared slash menu fixtures", () => {
  const html = renderSession();

  expect(html.match(/data-composer-panel-item="true"/g)).toHaveLength(2);
  expect(html).not.toMatch(/mantine-Menu-item|role="menuitem"/);
  expect(html).toMatch(/\/new/);
  expect(html).toMatch(/New session/);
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

test("disables both slash commands while working, offline or when another action is pending", () => {
  for (const override of [{ isWorking: true }, { isOnline: false }, { pendingAction: "model_set" as const }]) {
    const html = renderSession(override);
    expect((html.match(/disabled=""/g) ?? []).length).toBe(2);
  }
});

test("renders the settings root with only the model and thinking entries", () => {
  const html = renderSettings("settings");

  expect(html).toMatch(/role="group" aria-label="Model and thinking"/);
  expect(html.match(/data-composer-panel-item="true"/g)).toHaveLength(2);
  expect(html).toContain("<span>Change model</span><small>anthropic / Claude Sonnet 4</small>");
  expect(html).toMatch(/>Thinking level</);
  expect(html).not.toMatch(/\/new/);
  expect(html).not.toMatch(/\/compact/);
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
    expect((html.match(/disabled=""/g) ?? []).length).toBe(2);
  }
});

test("renders the model name above its provider and ID, marking only the current model", () => {
  const html = renderSettings("models", { models: [model, { ...model, provider: "local", id: "local-sonnet" }, { ...model, name: " ", id: "untitled" }] });

  expect(html).toMatch(/role="group" aria-label="Change model"/);
  expect(html).toMatch(/data-composer-panel-item="true"/);
  expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
  expect(html).toMatch(/Back/);
  expect(html).toContain("<span>Claude Sonnet 4</span><small>anthropic · claude-sonnet-4</small>");
  expect(html).toContain("<span>Claude Sonnet 4</span><small>local · local-sonnet</small>");
  expect(html).toContain("<span>untitled</span><small>anthropic · untitled</small>");
  expect(html).toMatch(/aria-label="Current model"/);
});

test("renders every thinking level and marks the active level", () => {
  const html = renderSettings("thinking");

  expect(html).toMatch(/role="group" aria-label="Thinking level"/);
  for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) expect(html).toMatch(new RegExp(`>${level}<`));
  expect(html).toMatch(/aria-label="Current thinking level"/);
});

test("uses only the reported thinking choices in host order without assuming which is active", () => {
  const html = renderSettings("thinking", { availableThinkingLevels: ["xhigh", "off", "low"] });

  expect([...html.matchAll(/<span>(xhigh|off|low)<\/span>/g)].map((match) => match[1])).toEqual(["xhigh", "off", "low"]);
  expect(html.match(/data-composer-panel-item="true"/g)).toHaveLength(4);
  expect(html).not.toContain("Current thinking level");
});

test.each([
  { availableThinkingLevels: null, message: "Available thinking levels not confirmed." },
  { availableThinkingLevels: [], message: "No thinking levels available." },
])("does not fall back to legacy choices for %j", ({ availableThinkingLevels, message }) => {
  const html = renderSettings("thinking", { availableThinkingLevels });

  expect(html).toContain(message);
  expect(html.match(/data-composer-panel-item="true"/g)).toHaveLength(1);
  expect(html).toContain("Back");
});

test("keeps Back enabled when model and thinking choices are pending", () => {
  for (const view of ["models", "thinking"] as const) {
    const html = renderSettings(view, { pendingAction: "model_set" });
    expect(html).toMatch(/pwa-command-menu-heading/);
    expect((html.match(/disabled=""/g) ?? []).length).toBe(view === "models" ? 1 : 7);
    const back = html.match(/<button\b[^>]*>[\s\S]*?Back[\s\S]*?<\/button>/)?.[0];
    expect(back).toBeDefined();
    expect(back).not.toMatch(/disabled=""/);
  }
});

test("keeps an empty model catalog readable with a Back action", () => {
  const html = renderSettings("models", { models: [] });
  expect(html).toContain("No models available.");
  expect(html.match(/data-composer-panel-item="true"/g)).toHaveLength(1);
  expect(html).toContain("Back");
});
