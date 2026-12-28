import { isAbsolute } from 'node:path';
import { releaseTag } from '../../packages/protocol/dist/release/index.js';
import { isId, isRepo, requireThat } from './channel-gate-ci.mjs';
import { run } from './release-pr.mjs';

const HOST = 'github.com';
const PAGE_SIZE = 100;
const MAX_PAGES = 100;
const API_TIMEOUT = 30_000;
const UPLOAD_TIMEOUT = 15 * 60_000;
const RELEASE_ID_ERROR = 'GitHub Release ID 无效';
const LIST_ERROR = 'GitHub 列表或分页记录不完整';
const UPLOAD_NAME = /^pi-air-host-[1-9][0-9]*-(preview|stable)-darwin-(arm64|x64)\.zip$/u;

export function checkGitHubRepository(repo, channel) {
  requireThat(repo === 'yefengr/pi-air' || repo === 'yefengr/pi-deck', 'GitHub 发布仓库不受信任');
  requireThat(channel === undefined || channel === 'preview' || channel === 'stable' && repo === 'yefengr/pi-air',
    '此 GitHub 仓库不允许发布该渠道');
}

function ghEnv() {
  // 登录仅交给本机 gh；禁用调试、交互与更新检查，不把响应或凭据传出。
  const env = { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1' };
  for (const key of ['GH_HOST', 'GH_REPO', 'GH_DEBUG', 'DEBUG', 'GH_FORCE_TTY', 'GH_PAGER', 'PAGER']) delete env[key];
  return env;
}

function readPage(text) {
  const end = /\r?\n\r?\n/u.exec(text);
  requireThat(end && /^HTTP\/\S+ 200(?:\s|$)/u.test(text), LIST_ERROR);
  const links = text.slice(0, end.index).split(/\r?\n/u).filter(line => /^link:/iu.test(line));
  const relations = new Set();
  for (const part of links.flatMap(line => line.slice(5).split(/,\s*(?=<)/u))) {
    const match = /^\s*<[^<>]+>\s*;\s*rel="(next|prev|first|last)"\s*$/u.exec(part);
    requireThat(match && !relations.has(match[1]), LIST_ERROR);
    relations.add(match[1]);
  }
  const entries = JSON.parse(text.slice(end.index + end[0].length));
  requireThat(Array.isArray(entries), LIST_ERROR);
  return { entries, next: relations.has('next') };
}

export function githubApi(repo, { run: execute = run } = {}) {
  checkGitHubRepository(repo);
  const root = `repos/${repo}`;
  const request = async (stage, method, endpoint, flags = [], { page = false, upload = false } = {}) => {
    try {
      const text = await execute('gh', ['api', '--hostname', HOST, '--method', method, endpoint,
        '-H', 'Accept: application/vnd.github+json', '-H', 'X-GitHub-Api-Version: 2022-11-28', ...flags], {
        env: ghEnv(), timeout: upload ? UPLOAD_TIMEOUT : API_TIMEOUT, killSignal: 'SIGKILL',
      });
      return page ? readPage(text) : JSON.parse(text);
    } catch {
      const next = method === 'GET' ? '' : '，可能已写入，请先对账并显式续办';
      throw new Error(`GitHub ${stage}未确认${next}`);
    }
  };
  async function list(stage, endpoint) {
    const all = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      // Link 仅表示还有下一页，绝不把 API 返回的 URL 当作请求目标。
      const { entries, next } = await request(stage, 'GET', `${endpoint}?per_page=${PAGE_SIZE}&page=${page}`,
        ['--include'], { page: true });
      for (const entry of entries) all.push(entry);
      if (!next) return all;
      requireThat(entries.length > 0, LIST_ERROR);
    }
    throw new Error(LIST_ERROR);
  }
  const idPath = id => {
    requireThat(isId(id), RELEASE_ID_ERROR);
    return `${root}/releases/${id}`;
  };
  return {
    async checkRepository() {
      const row = await request('仓库权限读取', 'GET', root);
      requireThat(isRepo(row, repo) && row.private === false && row.visibility === 'public' &&
        row.archived === false && row.disabled === false && row.permissions?.push === true,
      'GitHub 仓库不是可写的指定公开原仓，无法确认草稿可见性');
    },
    refs: version => list('Tag 列表读取', `${root}/git/matching-refs/tags/${releaseTag(version)}`),
    releases: () => list('Release 列表读取', `${root}/releases`),
    assets: id => list('附件列表读取', `${idPath(id)}/assets`),
    create: ({ tag, sha, body, prerelease }) => request('草稿创建', 'POST', `${root}/releases`, [
      '-f', `tag_name=${tag}`, '-f', `name=${tag}`, '-f', `target_commitish=${sha}`, '-f', `body=${body}`,
      '-F', 'draft=true', '-F', `prerelease=${prerelease}`, '-f', 'make_latest=false',
    ]),
    publish: id => request('Release 公开', 'PATCH', idPath(id), ['-F', 'draft=false', '-f', 'make_latest=false']),
    upload(id, name, path, bytes) {
      requireThat(isId(id) && typeof name === 'string' && UPLOAD_NAME.test(name) && name.endsWith('.zip') &&
        typeof path === 'string' && isAbsolute(path) && !path.includes('\0') && isId(bytes), 'GitHub 附件上传参数无效');
      return request('附件上传', 'POST', `https://uploads.github.com/${idPath(id)}/assets?name=${encodeURIComponent(name)}`, [
        '-H', 'Content-Type: application/zip', '-H', `Content-Length: ${bytes}`, '--input', path,
      ], { upload: true });
    },
  };
}
