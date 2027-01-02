const pwa = (script, env) => ({ command: 'pnpm', args: ['--filter', 'pwa', script], env });
export const macLanes = {
  app: [pwa('test:component:workspace:app')],
  layout: [pwa('test:component:workspace:layout')],
  remaining: [
    pwa('test:component:workspace:remaining'),
    pwa('test:component:production'),
    pwa('test:e2e:preview', { PLAYWRIGHT_E2E_PREBUILT: '1' }),
  ],
  core: [
    // 与三个独立的浏览器实例共享本机 CPU，不让 Node 单测占满所有核心。
    pwa('test:unit', { VITEST_MAX_WORKERS: '2' }),
    pwa('test:scripts'),
    { command: 'node', args: ['--test', 'scripts/test/*.test.mjs'] },
    pwa('test:e2e:host'),
  ],
};
