import { expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { PwaUiProvider } from "./pwa-ui-provider";
import { TimelineWorkspace } from "./workspace-content";

test("forwards the saved display channel to the default read-only footer even without transcript events", () => {
  const html = renderToStaticMarkup(<PwaUiProvider><TimelineWorkspace sourceKey="history" items={[]} savedEvents={[]}
    hasEarlier={false} loadingEarlier={false} loadEarlierFailed={false} onLoadEarlier={() => {}} loading={false}
    viewport={{ messageListRef: { current: null }, bottomSentinelRef: { current: null }, handleScroll: () => {}, followingOutput: true, latestEntryVisible: false, showLatest: () => {} }}
    modelName="Saved model" thinking={null} displayChannel="Saved route" />
  </PwaUiProvider>);
  const label = "Model and thinking settings, current Saved model, channel Saved route";
  expect(html).toContain(`aria-label="${label}"`);
  expect(html).toContain(`title="${label}"`);
});