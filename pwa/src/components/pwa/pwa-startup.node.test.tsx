import { afterEach, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { describeStartupFailure, StartupErrorView, StartupLoading, type StartupError } from "./pwa-startup";
import { PwaUiProvider } from "./pwa-ui-provider";

function renderStartupError(error: StartupError) {
  return renderToStaticMarkup(<PwaUiProvider><StartupErrorView error={error} onRetry={() => {}} /></PwaUiProvider>);
}

test("renders the startup error with a Mantine reload action", () => {
  const html = renderStartupError({ title: "Local workspace is busy", message: "Close the other tab.", action: "Reload the app" });
  const reloadButton = html.match(/<button\b[^>]*>(?:(?!<\/button>).)*Reload(?:(?!<\/button>).)*<\/button>/)?.[0] ?? "";

  expect(html).toMatch(/Local workspace is busy/);
  expect(html).toMatch(/Close the other tab\./);
  expect(html).toMatch(/Reload the app/);
  expect(reloadButton).toMatch(/pwa-button/);
  expect(reloadButton).toMatch(/data-variant="filled"/);
  expect(reloadButton).toMatch(/type="button"/);
  expect(reloadButton).toMatch(/data-position="left"/);
});

test("startup loading keeps only the background until it is due, then shows the mark and status", () => {
  const render = (visible: boolean) => renderToStaticMarkup(<PwaUiProvider><StartupLoading visible={visible} /></PwaUiProvider>);
  // 启动图之后先接一片同色底，快速打开时不闪出标识与文字。
  const pending = render(false);
  expect(pending).toContain('class="pwa-loading"');
  expect(pending).not.toContain("pwa-loading-mark");
  expect(pending).not.toContain("Opening local workspace");
  const due = render(true);
  expect(due).toContain("pwa-loading-mark");
  expect(due).toContain('role="status"');
  expect(due).toContain('<span class="pwa-sr-only">Opening local workspace…</span>');
  expect(due).not.toContain("<p>");
});

afterEach(() => { vi.unstubAllGlobals(); });

function stubStartupEnvironment() {
  // 除用例显式传入的错误外，环境检查均应通过。
  vi.stubGlobal("window", { isSecureContext: true });
  vi.stubGlobal("crypto", { getRandomValues: vi.fn() });
  vi.stubGlobal("indexedDB", {});
}

test.each([
  {
    code: "secure_context_required", error: new Error("secure_context_required"), title: "Secure connection required",
    message: "Safari blocks the browser cryptography and camera APIs on a plain LAN HTTP address. Open this app over HTTPS, or use localhost on the same device.",
    action: "Use an HTTPS address",
  },
  {
    code: "web_crypto_unavailable", error: new Error("web_crypto_unavailable"), title: "Browser cryptography unavailable",
    message: "This browser does not expose a secure random source. Open the PWA in a current Safari, Chrome, or Firefox session over HTTPS.",
  },
  {
    code: "indexeddb_unavailable", error: new Error("indexeddb_unavailable"), title: "Local storage unavailable",
    message: "IndexedDB is disabled in this browser mode. Allow site data for Pi Air and reload the page.",
  },
  {
    code: "blocked", error: { code: "blocked" }, title: "Local workspace is busy",
    message: "Another Pi Air tab is using an older local workspace. Close that tab and reload this app.",
  },
  {
    code: "versionchange", error: { code: "versionchange" }, title: "Local workspace changed",
    message: "Another Pi Air tab changed the local workspace schema. Reload this app to reopen it.",
  },
  {
    code: "open_failed", error: { code: "open_failed" }, title: "Could not open local workspace",
    message: "Pi Air could not open the saved browser workspace. Allow site data and reload the app.",
  },
  {
    code: "startup_timeout", error: new Error("startup_timeout"), title: "Local workspace timed out",
    message: "The browser did not finish opening local storage. Close other Pi Air tabs, allow site data, and try again.",
  },
])("renders the title, explanation and reload action for $code", ({ error, title, message, action }) => {
  stubStartupEnvironment();
  const failure = describeStartupFailure(error);
  expect(failure).toStrictEqual({ title, message, ...(action ? { action } : {}) });
  const html = renderStartupError(failure);
  expect(html).toContain(`<h1>${title}</h1>`);
  expect(html).toContain(`<p>${message}</p>`);
  if (action) expect(html).toContain(`<p class="pwa-startup-action-note">${action}</p>`);
  else expect(html).not.toContain("pwa-startup-action-note");
  expect(html.match(/<button\b[^>]*>(?:(?!<\/button>).)*>Reload<(?:(?!<\/button>).)*<\/button>/)?.[0]).toContain('type="button"');
});

test("unrecognized startup failures show the generic explanation instead of the raw exception", () => {
  stubStartupEnvironment();
  const failure = describeStartupFailure(new Error("QuotaExceededError: internal path /private/var/db"));
  expect(failure.title).toBe("Could not open local workspace");
  expect(failure.message).toBe("The browser could not initialize the local PWA database.");
  expect(JSON.stringify(failure)).not.toContain("/private/var/db");
  expect(failure.action).toBe("Reload the app");
});
