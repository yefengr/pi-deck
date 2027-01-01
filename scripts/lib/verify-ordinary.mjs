// 只登记已核实的普通模块和直接测试。新增条目须走 Full；覆盖是否削弱、职责是否越界仍由维护者核对。
const ordinaryPaths = new Set([
  'app/globals.css',
  'app/keyboard-shortcuts.css',
  'app/pwa-controls.css',
  'app/pwa-theme.css',
  'app/queued-messages.css',
  'app/session-status.css',
  'app/workspace-navigation.css',
  'app/workspace-shell.css',
  'app/workspace-viewport.css',
  'components/pwa/activity-motion.css',
  'components/pwa/brand-mark.tsx',
  'components/pwa/chat-workspace.css',
  'components/pwa/copy-button.browser.test.tsx',
  'components/pwa/copy-button.css',
  'components/pwa/copy-button.tsx',
  'components/pwa/inline-icon-size.browser.test.tsx',
  'components/pwa/markdown-table.browser.test.tsx',
  'components/pwa/markdown-table.tsx',
  'components/pwa/media-cards.css',
  'components/pwa/media-reader.browser.test.tsx',
  'components/pwa/media-reader.css',
  'components/pwa/media-reader.tsx',
  'components/pwa/reader-document.css',
  'components/pwa/sidebar-width.browser.test.tsx',
  'components/pwa/swipe-drag.browser.test.tsx',
  'components/pwa/timeline-content.css',
  'components/pwa/video.css',
  'lib/i18n/messages.node.test.ts',
  'lib/i18n/messages/en.ts',
  'lib/i18n/messages/zh.ts',
  'lib/pwa/media-layout.node.test.ts',
  'lib/pwa/media-layout.ts',
  'lib/ui/icon-metrics.ts',
  'lib/ui/motion-duration.ts',
  'lib/ui/motion.ts',
  'lib/ui/reader-width.node.test.ts',
  'lib/ui/reader-width.ts',
  'lib/ui/sidebar-width.node.test.ts',
  'lib/ui/sidebar-width.ts',
].map(path => `pwa/src/${path}`));

export const sceneIndexPath = 'docs/assets/pwa-scenes/README.md';
const sceneDirectory = 'docs/assets/pwa-scenes/';

export function registeredScenes(sceneIndex) {
  // 只认索引中的精确相对链接，不读取或执行候选树的场景清单。
  const pngLink = /\[[^\]\r\n]+\]\(((?:[a-z0-9-]+\/)*[a-z0-9-]+\.png)\)/g;
  return new Set(Array.from(sceneIndex.matchAll(pngLink), ([, path]) => `${sceneDirectory}${path}`));
}

export function isOrdinaryPath(path) {
  return ordinaryPaths.has(path);
}

export function isQuickCompanionDocument(path) {
  // 这些文件仍可单独作 docs 合并，但随普通业务改动时不能省略对应验证。
  return !path.startsWith('.github/') && !path.startsWith('pwa/public/') &&
    path !== 'host/README.md' && !path.startsWith('host/docs/') &&
    path !== 'scripts/channel-install.md' && path !== 'scripts/air-mac-install.md';
}
