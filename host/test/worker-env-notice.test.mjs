import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { verifyLegacyNotice } from '../../scripts/test/worker-env-notice-cases.mjs';

const notice = new URL('../dist/daemon/worker-env-notice.js', import.meta.url).href;
verifyLegacyNotice(({ home, root }) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '--eval',
    `import { warnLegacyWorkerEnvironment } from ${JSON.stringify(notice)}; warnLegacyWorkerEnvironment(process.argv[1]);`, root],
  { encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } });
  assert.equal(status, 0, stderr);
  assert.equal(stdout, '', '本机提示不污染 stdout');
  return stderr.trim();
});
