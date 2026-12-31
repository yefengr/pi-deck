import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const sdkHttp = new URL('../dist/worker/sdk-http.js', import.meta.url).href;
const workerEntry = new URL('../dist/worker/main.js', import.meta.url).href;

async function runIsolated(t, source, env = {}) {
  const home = mkdtempSync(join(tmpdir(), 'air-sdk-http-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  await exec(process.execPath, ['--input-type=module', '-e', source], {
    cwd: home, env: { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', PI_OFFLINE: '1', ...env },
    timeout: 10_000,
  });
}

test('SDK 原生代理补缺保留已导出的设置，仍校验 Pi 全局代理', async (t) => {
  await runIsolated(t, `
    import assert from 'node:assert/strict';
    import { configureSdkHttp } from ${JSON.stringify(sdkHttp)};
    await assert.rejects(configureSdkHttp('socks5://127.0.0.1:9', 0), { message: 'invalid Pi httpProxy' });
    assert.equal(process.env.HTTPS_PROXY, undefined);
    await configureSdkHttp('  http://127.0.0.1:3000  ', 0);
    assert.equal(process.env.HTTP_PROXY, 'http://127.0.0.1:3001');
    assert.equal(process.env.HTTPS_PROXY, 'http://127.0.0.1:3000');
    assert.equal(process.env.http_proxy, 'http://127.0.0.1:3002');
    assert.equal(process.env.NO_PROXY, '127.0.0.1:3003');
  `, { HTTP_PROXY: 'http://127.0.0.1:3001', http_proxy: 'http://127.0.0.1:3002', NO_PROXY: '127.0.0.1:3003' });
});

test('Worker 入口在收到初始化请求前不解析 SDK', async (t) => {
  await runIsolated(t, `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('@earendil-works/pi-') || specifier.startsWith('@yefengr/pi-provider-manager/')) {
        throw new Error('early SDK loading: ' + specifier);
      }
      return nextResolve(specifier, context);
    } });
    // 进入等候 init 的分支，不模拟任何 SDK 或会话行为。
    process.connected = true;
    process.send = () => true;
    await import(${JSON.stringify(workerEntry)});
  `);
});
