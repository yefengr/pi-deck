import { parseCatalog } from "@pi-air/protocol/release";
import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { setLanguagePreference } from "@/lib/i18n";
import { renderPwa } from "@/test/browser/render";
import { releaseFixture } from "@/test/screenshots/release-fixture";
import { ReleasePanel } from "./release-panel";
import { RELEASE_REPO } from "./repository";

function previewFixture() {
  const { catalog, selection, ...actions } = releaseFixture();
  const next = { ...catalog.channels.preview[0], host: 4, version: "1.0.0-rc.10" };
  catalog.channels.preview.unshift(next);
  catalog.builds.host.push({ ...catalog.builds.host[0], id: next.host });
  catalog.downloads.push({ ...catalog.downloads[0], host: next.host, version: next.version });
  return { ...actions, catalog: parseCatalog(catalog), selection: { ...selection, ...next, channel: "preview" as const } };
}

test("320px: current and previous Mac links use their own ZIP names and support keyboard focus", async () => {
  await page.viewport(320, 740);
  setLanguagePreference("en");
  try {
    const screen = await renderPwa(<ReleasePanel runtime={previewFixture()} />);
    const panel = screen.getByTestId("air-release");
    const other = panel.getByRole("button", { name: "Other versions" });
    await expect.element(panel.getByText(/double-click install.command.*tasks, queues, and transfers/)).toBeVisible();
    await other.click();
    await expect.element(other).toHaveAttribute("aria-expanded", "true");
    const links = panel.getByRole("link").elements();
    expect(links).toHaveLength(4);
    panel.getByRole("button", { name: /Switch to Stable/ }).element().focus();
    for (const [index, version, slug] of [[0, "1.0.0-rc.10", "1.0.0-rc.10"], [2, "1.0.0-rc.5", "3-preview"]] as const) {
      if (index === 2) panel.getByRole("button", { name: "Roll back to 1.0.0-rc.5" }).element().focus();
      const group = panel.element().querySelector(`[data-release-download-version="${version}"]`)!;
      const labels = [`Apple Silicon · pi-air-host-${slug}-darwin-arm64.zip`, `Intel · pi-air-host-${slug}-darwin-x64.zip`];
      expect(group.textContent).toBe(labels.join(""));
      for (const [i, label] of labels.entries()) {
        const link = links[index + i];
        await userEvent.tab();
        expect(link.matches(":focus-visible")).toBe(true);
        expect(getComputedStyle(link).outlineStyle).toBe("solid");
        expect(link.textContent).toBe(label);
        expect(link.getAttribute("href")).toBe(`https://github.com/${RELEASE_REPO}/releases/download/air-v${version}/${label.split(" · ")[1]}`);
        expect(link.getAttribute("referrerpolicy")).toBe("no-referrer");
        expect(link.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
        expect(link.scrollWidth).toBeLessThanOrEqual(link.clientWidth);
        expect(link.getBoundingClientRect().right).toBeLessThanOrEqual(innerWidth);
      }
    }
    await other.click();
    expect(panel.getByRole("link").elements()).toHaveLength(2);
  } finally { await page.viewport(1280, 900); }
});

test("a retired selection cannot borrow a newer download even when the Host build number matches", async () => {
  const runtime = previewFixture();
  runtime.selection.version = "1.0.0-rc.9";
  const screen = await renderPwa(<ReleasePanel runtime={runtime} />);
  await expect.element(screen.getByText("This download is no longer available.")).toBeVisible();
  expect(screen.getByRole("link").elements()).toHaveLength(0);
  await expect.element(screen.getByRole("button", { name: "Update to 1.0.0-rc.10" })).toBeEnabled();
});
