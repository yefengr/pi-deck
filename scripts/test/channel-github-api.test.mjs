import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubApi } from '../lib/channel-github-api.mjs';

const repo = 'yefengr/pi-deck';
const root = `repos/${repo}`;
const repository = { id: 7, full_name: repo, private: false, visibility: 'public', fork: false, archived: false,
  disabled: false, permissions: { push: true } };

function response(rows, link = '') {
  return `HTTP/2.0 200 OK\r\n${link ? `Link: ${link}\r\n` : ''}Content-Type: application/json\r\n\r\n${JSON.stringify(rows)}`;
}

function client(reply) {
  const calls = [];
  const api = githubApi(repo, { run: async (command, args, options) => {
    assert.equal(command, 'gh');
    assert.deepEqual(args.slice(0, 4), ['api', '--hostname', 'github.com', '--method']);
    assert.equal(options.env.GH_PROMPT_DISABLED, '1');
    assert.equal(options.env.GH_DEBUG, undefined);
    assert.equal(options.env.GH_FORCE_TTY, undefined);
    assert.equal(options.killSignal, 'SIGKILL');
    assert.ok(options.timeout > 0);
    calls.push({ method: args[4], path: args[5], flags: args.slice(6), timeout: options.timeout });
    return reply(calls.at(-1));
  } });
  return { api, calls };
}

test('GitHub API 只接受精确、可写、公开且非 fork/归档的仓库', async () => {
  await client(() => JSON.stringify(repository)).api.checkRepository();
  for (const overwrite of [{ id: 0 }, { full_name: 'yefengr/pi-air' }, { private: true }, { visibility: 'internal' },
    { fork: true }, { archived: true }, { disabled: true }, { permissions: { push: false } }, { permissions: undefined }]) {
    await assert.rejects(client(() => JSON.stringify({ ...repository, ...overwrite })).api.checkRepository(), /可写/u);
  }
  assert.throws(() => githubApi(`${repo}/issues`), /不受信任/u);
});

test('分页枚举含草稿的 Release，只用 Link 判断还有下页而不访问返回网址', async () => {
  const { api, calls } = client(call => call.path.endsWith('&page=1') ?
    response([{ id: 2 }], '<https://different.invalid/?token=fake-secret>; rel="next", <https://different.invalid/>; rel="last"') :
    response([{ id: 3, draft: true }], '<https://different.invalid/>; rel="prev"'));
  assert.deepEqual(await api.releases(), [{ id: 2 }, { id: 3, draft: true }]);
  assert.deepEqual(calls.map(call => call.path), [1, 2].map(page => `${root}/releases?per_page=100&page=${page}`));
  assert.ok(calls.every(call => call.method === 'GET' && call.flags.includes('--include')));
});

test('无法确认分页时停止，且错误不会包含原始 API、命令或带签名地址', async () => {
  for (const result of [response([], '<https://different.invalid/?sig=fake-secret>; rel="next"'),
    response([{ id: 1 }], '<https://different.invalid/?sig=fake-secret>; rel=next'),
    'HTTP/2.0 200 OK\n\n{"secret":"fake-secret"}', 'not JSON fake-secret']) {
    await assert.rejects(client(() => result).api.releases(), error => /GitHub/u.test(error.message) && !/fake-secret/u.test(error.message));
  }
  const { api, calls } = client(() => { throw Object.assign(new Error('https://example.invalid?sig=fake-secret'), { stderr: 'fake-key' }); });
  await assert.rejects(api.publish(4), error => /公开未确认.*可能已写入/u.test(error.message) && !/fake-|example/u.test(String(error)));
  assert.equal(calls.length, 1);
});

test('草稿与公开均使用字符串 make_latest=false，ZIP 由 gh 直接读本地文件', async () => {
  const { api, calls } = client(() => '{}');
  await api.create({ tag: 'air-v1.0.0-rc.3', sha: 'a'.repeat(40), body: '固定正文', prerelease: true });
  await api.publish(12);
  const entry = { host: 8, channel: 'preview', version: '1.0.0-rc.10' };
  const name = 'pi-air-host-1.0.0-rc.10-darwin-arm64.zip';
  const file = '/local/test fixture/arm.zip';
  await api.upload(12, entry, 'arm64', file, 113);
  assert.deepEqual(calls.map(({ method, path }) => [method, path]), [
    ['POST', `${root}/releases`], ['PATCH', `${root}/releases/12`],
    ['POST', `https://uploads.github.com/${root}/releases/12/assets?name=${name}`],
  ]);
  for (const call of calls.slice(0, 2)) assert.equal(call.flags[call.flags.indexOf('make_latest=false') - 1], '-f');
  assert.ok(calls[0].flags.includes('draft=true') && calls[0].flags.includes('prerelease=true'));
  assert.ok(calls[1].flags.includes('draft=false'));
  assert.deepEqual(calls[2].flags.slice(-6), ['-H', 'Content-Type: application/zip', '-H', 'Content-Length: 113', '--input', file]);
  assert.ok(calls[2].timeout > calls[0].timeout);
  assert.throws(() => api.upload(12, '../asset.zip', 'arm64', file, 113), /Invalid release/u);
  assert.throws(() => api.upload(12, entry, '../arm64', file, 113), /Invalid release/u);
  assert.throws(() => api.upload(12, { ...entry, version: '1.0.0' }, 'arm64', file, 113), /Invalid release/u);
  assert.throws(() => api.upload(12, entry, 'arm64', 'relative', 113), /参数无效/u);
});
