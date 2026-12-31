import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, open, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import { ATTACHMENT_PREVIEW_MAX_BYTES, MAX_ID_CHARS, decodeServerFrameV2, publishedFileFromEvent } from '@pi-air/protocol/session';
import { TimelineHistoryPager } from '../dist/worker/timeline/history.js';
import { TimelineRuntime } from '../dist/worker/timeline/runtime.js';
import { sessionToolDetails } from '../dist/worker/timeline/tool_detail_source.js';
import { createPublishFileTool } from '../dist/worker/files/publish-tool.js';
import { SERVICE_PATH } from '../dist/daemon/environment.js';
import { discoverPosterTools } from '../dist/worker/files/poster-tools.js';
import { inspectFile } from '../dist/worker/files/content-type.js';
import { FileReaderRuntime } from '../dist/worker/files/reader.js';
import { extractVideoPoster } from '../dist/worker/files/video-poster.js';

const JPEG = '/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAxAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEwAAQEAAAAAAAAAAAAAAAAAAAAHAQEBAAAAAAAAAAAAAAAAAAAFBxABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAgAEAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AI4Av4p//9k=';
const EMIT_JPEG = `process.stdout.write(Buffer.from(${JSON.stringify(JPEG)}, 'base64'));`;
const COVER_NOTICE = '未找到可用的 ffmpeg，已省略封面';
const DURATION_NOTICE = '未找到可用的 ffprobe，已省略时长';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'air-video-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dirs = { tools: join(root, 'tools'), project: join(root, 'project'), agentDir: join(root, 'agent'), dataRoot: join(root, 'data') };
  await Promise.all(Object.values(dirs).map(dir => mkdir(dir)));
  return { root, ...dirs };
}

async function tool(dir, name, script) {
  const path = join(dir, name);
  await writeFile(path, `#!${process.execPath}\n${script}\n`, { mode: 0o700 });
  return path;
}

function ffmpeg(path, root, args) {
  execFileSync(path, ['-nostdin', '-v', 'error', ...args], { env: { LC_ALL: 'C', HOME: root }, cwd: root, timeout: 5_000 });
}

function sample(path, root, video, width, height, faststart) {
  ffmpeg(path, root, ['-f', 'lavfi', '-i', `testsrc2=s=${width}x${height}:r=10:d=0.6`, '-threads', '1', '-c:v', 'mpeg4',
    ...(faststart ? ['-movflags', '+faststart'] : []), video]);
}

function paddedPoster(extra = 0) {
  const original = Buffer.from(JPEG, 'base64');
  // 合法 JPEG COM 段将真实样本补至边界。
  const padding = Buffer.alloc(ATTACHMENT_PREVIEW_MAX_BYTES + extra - original.length);
  padding.writeUInt16BE(0xfffe);
  padding.writeUInt16BE(padding.length - 2, 2);
  const jpeg = Buffer.concat([original.subarray(0, 2), padding, original.subarray(2)]);
  return { mime_type: 'image/jpeg', width: 16, height: 8, byte_length: jpeg.length, data: jpeg.toString('base64') };
}

test('maximum JPEG survives confirmed native publication and history; oversized preview drops only the poster', async t => {
  const { project, agentDir } = await fixture(t);
  const fileName = 'portrait.mp4';
  const path = join(project, fileName);
  for (const extra of [0, 1]) {
    const manager = SessionManager.create(project, agentDir);
    const call = 'video-call';
    manager.appendMessage({ role: 'assistant', content: [{ type: 'toolCall', name: 'publish_file', id: call, arguments: { path } }],
      stopReason: 'toolUse', api: 'probe', provider: 'demo', model: 'demo', timestamp: 100 });
    const poster = { ...paddedPoster(extra), duration_ms: 123 };
    const publish = createPublishFileTool({ getManager: () => manager, isCurrent: () => true, getGeneration: () => 1, getGroupId: () => 'demo',
      inspect: async () => ({ sourcePath: path, fileName, mimeType: 'video/mp4', byteLength: 200000, poster }) });
    const result = await publish.execute(call, { path }, undefined, undefined, { cwd: project, sessionManager: manager });
    assert.ok(!JSON.stringify(result).includes(poster.data));
    const id = result.details.publication_id;
    assert.ok(!new TimelineRuntime(parseSessionEntries).recover(manager).some(event => event.event_id === id));
    manager.appendMessage({ role: 'toolResult', toolCallId: call, toolName: 'publish_file', ...result, isError: false, timestamp: 101 });
    const reopened = SessionManager.open(manager.getSessionFile());
    const pager = new TimelineHistoryPager(reopened, session => new TimelineRuntime(parseSessionEntries).recover(session));
    const chunks = pager.sync({ requestId: 'sync', targetChannelId: 'device', leafId: reopened.getLeafId(), before: null });
    const events = chunks.flatMap(chunk => decodeServerFrameV2(chunk).events);
    const file = publishedFileFromEvent(events.find(event => event.event_id === id));
    assert.equal(file.file_name, fileName);
    assert.deepEqual(file.poster, extra ? undefined : poster);
    assert.ok(!JSON.stringify(events).includes(project));
  }
});

test('encoded publication budget drops the cover and its missing duration notice together', async t => {
  const { project } = await fixture(t);
  const path = join(project, 'session.jsonl');
  await writeFile(path, '{}\n');
  // 用符合协议 schema 的转义字符把投影事件推过 wire 预算，封面本身仍符合大小限制。
  const longId = '\0'.repeat(MAX_ID_CHARS);
  let data;
  const manager = { getSessionId: () => longId, getSessionFile: () => path, isPersisted: () => true,
    getLeafId: () => longId, appendCustomEntry: (_type, entry) => { data = entry; return 'pub'; } };
  const poster = paddedPoster();
  let fileName = 'clip.mp4';
  const publish = createPublishFileTool({ getManager: () => manager, isCurrent: () => true, getGeneration: () => 1, getGroupId: () => longId,
    inspect: async () => ({ sourcePath: path, fileName, mimeType: 'video/mp4', byteLength: 200000, poster, missingPosterTool: 'ffprobe' }) });
  const deliver = () => publish.execute(longId, { path }, undefined, undefined, { cwd: project, sessionManager: manager });
  assert.ok((await deliver()).content[0].text.endsWith(DURATION_NOTICE));
  assert.deepEqual(data.poster, poster);
  fileName = '\ud800'.repeat(255);
  const result = await deliver();
  assert.equal(data.poster, undefined);
  assert.equal(result.content[0].text, `已发布文件引用：${fileName} · video/mp4 · 200000 B`);
});

async function waitForPid(marker) {
  const end = performance.now() + 2_500;
  while (performance.now() < end) {
    const pid = Number(await readFile(marker, 'utf8').catch(() => ''));
    if (pid > 1) return pid;
    await delay(10);
  }
  assert.fail('poster test process did not start');
}

function assertReaped(pid) {
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

function markerScript(path) {
  return `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(path)}, String(process.pid));`;
}

test('discovery ignores blank, relative, project and symlinked project entries, and requires safe executable files', async t => {
  const { root, project, tools } = await fixture(t);
  const projectBin = join(project, 'bin');
  await mkdir(projectBin);
  const executable = await tool(projectBin, 'ffmpeg', 'process.exit(99)');
  await symlink(executable, join(tools, 'ffmpeg'));
  await symlink(projectBin, join(root, 'alias'));
  const missing = await discoverPosterTools(`:bin:${projectBin}:${join(root, 'alias')}:${tools}`, [project], 'linux');
  assert.equal(missing.ffmpeg, undefined);
  assert.equal(missing.ffprobe, undefined);
  assert.equal(missing.missingTool, undefined);
  await rm(join(tools, 'ffmpeg'));
  assert.deepEqual(await discoverPosterTools(tools, [project], 'linux'), { missingTool: 'ffmpeg' });
  await writeFile(join(tools, 'ffmpeg'), 'not executable', { mode: 0o600 });
  assert.deepEqual(await discoverPosterTools(tools, [project], 'linux'), {});
  await rm(join(tools, 'ffmpeg'));
  const configured = await tool(tools, 'ffmpeg', EMIT_JPEG);
  assert.deepEqual(await discoverPosterTools(`${projectBin}:${tools}`, [project], 'linux'), { ffmpeg: configured, missingTool: 'ffprobe' });
  assert.deepEqual(await discoverPosterTools('', [project], 'linux'), { missingTool: 'ffmpeg' });
  for (const roots of [[], ['relative'], [project, join(project, 'missing')], [configured]]) {
    assert.equal((await discoverPosterTools(tools, roots, 'linux')).missingTool, undefined);
  }
  const abort = new AbortController();
  const searching = discoverPosterTools(tools, [project], 'linux', abort.signal);
  abort.abort();
  assert.deepEqual(await searching, {});
  if (process.platform === 'darwin') {
    const defaults = await discoverPosterTools(SERVICE_PATH, [project]);
    if (defaults.ffmpeg) {
      assert.ok(defaults.ffmpeg.startsWith('/opt/homebrew/') || defaults.ffmpeg.startsWith('/usr/local/'));
      assert.equal((await discoverPosterTools(tools, [project])).ffmpeg, configured);
    }
  }
});

test('real FFmpeg uses the same fd from offset zero for horizontal, portrait, rotated and small videos', async t => {
  const { root, project } = await fixture(t);
  const tools = await discoverPosterTools(process.env.PATH, [project]);
  if (!tools.ffmpeg || !tools.ffprobe) return t.skip('installed FFmpeg/FFprobe unavailable');
  const help = (path, topic) => execFileSync(path, ['-hide_banner', '-h', topic], { env: { HOME: root, LC_ALL: 'C' }, cwd: root, encoding: 'utf8', timeout: 3000 });
  if (![tools.ffmpeg, tools.ffprobe].every(path => help(path, 'protocol=fd').includes('-fd '))
    || !help(tools.ffmpeg, 'filter=scale').includes('reset_sar')) return t.skip('installed tools do not support fd input or display scaling');
  const horizontal = join(root, 'horizontal.mp4');
  const portrait = join(root, 'portrait.mp4');
  const tiny = join(root, 'tiny.mp4');
  const rotated = join(root, 'rotated.mp4');
  sample(tools.ffmpeg, root, horizontal, 640, 360, true);
  sample(tools.ffmpeg, root, portrait, 720, 1280, false);
  assert.ok((await readFile(portrait)).indexOf('moov') > 256 * 1024);
  sample(tools.ffmpeg, root, tiny, 96, 64, true);
  ffmpeg(tools.ffmpeg, root, ['-display_rotation', '90', '-i', horizontal, '-c', 'copy', rotated]);
  for (const [video, width, height] of [[horizontal, 320, 180], [portrait, 180, 320], [rotated, 180, 320], [tiny, 96, 64]]) {
    const handle = await open(video, 'r');
    try {
      const size = (await handle.stat()).size;
      assert.deepEqual(await inspectFile(handle, size, 'unknown.bin'), { mimeType: 'video/mp4', preview: { kind: 'video' } });
      await handle.read(Buffer.alloc(101), 0, 101, null); // 模拟前一次消费者移动共享偏移。
      const poster = await extractVideoPoster(handle, size, tools, new AbortController().signal);
      assert.deepEqual([poster?.width, poster?.height, poster?.duration_ms], [width, height, 600]);
      assert.ok(poster.byte_length <= ATTACHMENT_PREVIEW_MAX_BYTES);
      const jpeg = Buffer.from(poster.data, 'base64');
      assert.equal(jpeg.readUInt16BE(0), 0xffd8);
      assert.equal(jpeg.readUInt16BE(jpeg.length - 2), 0xffd9);
    } finally { await handle.close(); }
  }
});

test('poster tools get a fixed fd-only input and bounded optional output, with no inherited credentials or project cwd', async t => {
  const { root, tools } = await fixture(t);
  const file = join(root, 'mock-input');
  await writeFile(file, 'abcdefgh');
  const handle = await open(file, 'r');
  t.after(() => handle.close());
  const signal = new AbortController().signal;
  const extract = entries => extractVideoPoster(handle, 8, entries, signal);
  const good = await tool(tools, 'good', `
    const a = process.argv.slice(2);
    if (process.cwd() !== '/' || process.env.HOME || process.env.NODE_OPTIONS || process.env.PI_CODING_AGENT_DIR ||
      !a.includes('subfile,fd') || !a.includes('subfile,,start,0,end,8,,:fd:') || !a.includes('-enable_drefs') ||
      a.includes(${JSON.stringify(file)}) || require('node:fs').readFileSync(0, 'utf8') !== 'abcdefgh') process.exit(11);
    ${EMIT_JPEG}
  `);
  const emit = await tool(tools, 'emit', EMIT_JPEG);
  const probe = await tool(tools, 'probe', `process.stdout.write('0.123456\\n');`);
  const expected = { mime_type: 'image/jpeg', width: 16, height: 8, byte_length: Buffer.from(JPEG, 'base64').length, data: JPEG };
  assert.deepEqual(await extract({ ffmpeg: good, ffprobe: probe }), { ...expected, duration_ms: 123 });
  assert.deepEqual(await extract({ ffmpeg: emit }), expected);
  assert.equal(await extract({ ffprobe: probe }), undefined);
  assert.equal(await extract({ ffmpeg: join(root, 'missing'), ffprobe: probe }), undefined);

  const invalid = await tool(tools, 'invalid', `process.stdout.write('invalid JPEG');`);
  const trailing = await tool(tools, 'trailing', `${EMIT_JPEG} process.stdout.write('tail');`);
  const wide = await tool(tools, 'wide', `const b = Buffer.from(${JSON.stringify(JPEG)}, 'base64');
    const sof = b.indexOf(Buffer.from([0xff, 0xc0])); b.writeUInt16BE(321, sof + 7); process.stdout.write(b);`);
  const failed = await tool(tools, 'failed', `${EMIT_JPEG} process.exitCode = 1;`);
  const oversize = await tool(tools, 'oversize', `process.stdout.write(Buffer.alloc(${ATTACHMENT_PREVIEW_MAX_BYTES + 1})); setInterval(() => {}, 500);`);
  for (const ffmpegPath of [invalid, trailing, wide, failed, oversize]) assert.equal(await extract({ ffmpeg: ffmpegPath }), undefined);
  for (const ffprobe of [invalid, failed, oversize]) assert.deepEqual(await extract({ ffmpeg: emit, ffprobe }), expected);
});

test('the two processes share a deadline, and timeout or abort waits for the child to exit', async t => {
  const { root, tools } = await fixture(t);
  const file = join(root, 'input');
  await writeFile(file, 'x');
  const handle = await open(file, 'r');
  t.after(() => handle.close());
  const marker = join(root, 'pid');
  const hanging = await tool(tools, 'hang', `${markerScript(marker)} setInterval(() => {}, 500);`);
  const slowFrame = await tool(tools, 'frame', `setTimeout(() => { ${EMIT_JPEG} }, 800);`);
  const slowProbe = await tool(tools, 'probe', `${markerScript(marker)} setTimeout(() => { process.stdout.write('1'); }, 1_700);`);
  const shared = extractVideoPoster(handle, 1, { ffmpeg: slowFrame, ffprobe: slowProbe }, new AbortController().signal, 2_300);
  const probePid = await waitForPid(marker);
  const poster = await shared;
  assert.equal(poster?.data, JPEG);
  assert.equal(poster?.duration_ms, undefined);
  assertReaped(probePid);

  for (const abort of [false, true]) {
    await rm(marker);
    const controller = new AbortController();
    const pending = extractVideoPoster(handle, 1, { ffmpeg: hanging }, controller.signal, abort ? 3_000 : 1_500);
    const pid = await waitForPid(marker);
    if (abort) controller.abort();
    assert.equal(await pending, undefined);
    assertReaped(pid);
  }
});

test('confirmed missing video tools are shown once in native tool details, not in the publication record', async t => {
  // 不受运行测试的 Mac 是否已装 Homebrew 工具影响；命令发现和执行仍走真实文件系统及子进程。
  t.mock.property(process, 'platform', 'linux');
  const { tools, project, agentDir, dataRoot } = await fixture(t);
  const fileName = 'clip.mp4';
  const path = join(project, fileName);
  await copyFile(new URL('../../pwa/src/test/fixtures/320x180.mp4', import.meta.url), path);
  const byteLength = (await readFile(path)).length;
  const poster = { roots: { agentDir, dataRoot }, workerPath: tools, projectDirs: [project] };
  const reader = new FileReaderRuntime({ isCurrent: () => false, resolve: () => null });
  t.after(() => reader.dispose());
  const deliver = async ({ hasCover = false, notice, options = { poster } } = {}) => {
    const manager = SessionManager.create(project, agentDir);
    const call = 'video-call';
    const entry = manager.appendMessage({ role: 'assistant', content: [{ type: 'toolCall', name: 'publish_file', id: call, arguments: { path } }],
      stopReason: 'toolUse', api: 'probe', provider: 'demo', model: 'demo', timestamp: 100 });
    const publish = createPublishFileTool({ getManager: () => manager, isCurrent: () => true, getGeneration: () => 1, getGroupId: () => 'demo',
      inspect: (file, signal) => reader.inspectForPublication(file, { ...options, signal }) });
    const result = await publish.execute(call, { path }, undefined, undefined, { cwd: project, sessionManager: manager });
    const text = `已发布文件引用：${fileName} · video/mp4 · ${byteLength} B${notice ? `\n${notice}` : ''}`;
    assert.deepEqual(result.content, [{ type: 'text', text }]);
    const id = result.details.publication_id;
    assert.deepEqual(result.details, { publication_id: id });
    manager.appendMessage({ role: 'toolResult', toolCallId: call, toolName: 'publish_file', ...result, isError: false, timestamp: 101 });
    const reopened = SessionManager.open(manager.getSessionFile());
    const details = sessionToolDetails(reopened, { call_entry_id: entry, tool_call_id: call }).content;
    assert.deepEqual(details.args, {});
    assert.deepEqual(details.result, result.content);
    const publication = new TimelineRuntime(parseSessionEntries).recover(reopened).find(event => event.event_id === id);
    assert.deepEqual(publication.payload.data, { file_name: fileName, mime_type: 'video/mp4', byte_length: byteLength, tool_call_id: call,
      ...(hasCover && { poster: { mime_type: 'image/jpeg', width: 16, height: 8, byte_length: Buffer.from(JPEG, 'base64').length, data: JPEG } }) });
  };
  await deliver({ notice: COVER_NOTICE });
  await deliver({ options: {} });
  await deliver({ options: { poster: { ...poster, projectDirs: [join(project, 'unknown')] } } });
  const decoder = await tool(tools, 'ffmpeg', EMIT_JPEG);
  await deliver({ hasCover: true, notice: DURATION_NOTICE });
  const probe = join(tools, 'ffprobe');
  await writeFile(probe, 'not executable', { mode: 0o600 });
  await deliver({ hasCover: true });
  await rm(probe);
  await tool(tools, 'ffprobe', 'setInterval(() => {}, 500);');
  await deliver({ hasCover: true });
  await Promise.all([rm(decoder), rm(probe)]);
  await tool(tools, 'ffmpeg', 'process.exit(5);');
  await deliver();
});

test('publication inspection excludes private aliases and rejects changed or cancelled video instead of returning a poster', async t => {
  const { root, tools, project, agentDir, dataRoot } = await fixture(t);
  const input = join(project, 'reference.mp4');
  await copyFile(new URL('../../pwa/src/test/fixtures/320x180.mp4', import.meta.url), input);
  const marker = join(root, 'pid');
  const release = join(root, 'release');
  await tool(tools, 'ffmpeg', `${markerScript(marker)}
    const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(timer); ${EMIT_JPEG} } }, 10);`);
  await tool(tools, 'ffprobe', 'process.exitCode = 1;');
  const reader = new FileReaderRuntime({ isCurrent: () => false, resolve: () => null });
  t.after(() => reader.dispose());
  const poster = { roots: { agentDir, dataRoot }, workerPath: tools, projectDirs: [project] };
  const privateVideo = join(dataRoot, 'identity.json');
  const externalAlias = join(project, 'alias.mp4');
  const privateAlias = join(agentDir, 'auth.json');
  const nonVideo = join(project, 'fake.mp4');
  await copyFile(input, privateVideo);
  await symlink(privateVideo, externalAlias);
  await symlink(input, privateAlias);
  await writeFile(nonVideo, 'not an MP4');
  for (const path of [privateVideo, externalAlias, privateAlias, nonVideo]) {
    const inspected = await reader.inspectForPublication(path, { poster });
    assert.equal(inspected.mimeType, path === nonVideo ? 'text/plain' : 'video/mp4');
    assert.equal(inspected.poster, undefined);
    assert.equal(inspected.missingPosterTool, undefined);
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
  }

  const controller = new AbortController();
  const cancel = reader.inspectForPublication(input, { poster, signal: controller.signal });
  const cancelled = assert.rejects(cancel, { code: 'invalid_transfer' });
  const pid = await waitForPid(marker);
  controller.abort();
  await cancelled;
  assertReaped(pid);
  assert.equal(reader.resourceCount, 0);

  await rm(marker);
  const replace = reader.inspectForPublication(input, { poster });
  const rejected = assert.rejects(replace, { code: 'file_changed' });
  const replacedPid = await waitForPid(marker);
  const old = join(project, 'old.mp4');
  await rename(input, old);
  await copyFile(old, input);
  await writeFile(release, 'go');
  await rejected;
  assertReaped(replacedPid);
  assert.equal(reader.resourceCount, 0);

  const healthy = await reader.inspectForPublication(input, { poster });
  assert.equal(healthy.poster?.data, JPEG);
  assert.equal(healthy.poster?.duration_ms, undefined);
  await Promise.all([rm(release), rm(marker)]);
  const pending = reader.inspectForPublication(input, { poster });
  const stopped = assert.rejects(pending, { code: 'invalid_transfer' });
  const stoppedPid = await waitForPid(marker);
  await reader.dispose();
  await stopped;
  assertReaped(stoppedPid);
  assert.equal(reader.resourceCount, 0);
});
