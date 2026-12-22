import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';

const required = [
  'DEPLOY_SSH', 'DEPLOY_USER', 'REMOTE_DIR', 'IMAGE_NAMESPACE',
  'RELAY_VERSION', 'PWA_VERSION', 'PI_DECK_DEFAULT_RELAY_URL',
];
const defaults = { RELAY_URL: '', PWA_URL: '', KEEP_IMAGE_ARCHIVE: '0', KEEP_IMAGE_VERSIONS: '3' };
const keys = [...required, ...Object.keys(defaults)];
const tag = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const imageComponent = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;

function checked(key, condition) {
  if (!condition) throw new Error(`Invalid or missing ${key}.`);
}

function validUrl(value, protocol, rootOnly) {
  const match = /^(wss|https):\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::([0-9]+))?(\/[^\s?#\\<>"']*)?$/.exec(value);
  if (!match || match[1] !== protocol || (rootOnly && match[4] && match[4] !== '/')) return false;
  if (match[3] && (Number(match[3]) < 1 || Number(match[3]) > 65535)) return false;
  if (/%(?![0-9a-f]{2})/i.test(value)) return false;
  const host = match[2];
  if (host.startsWith('[')) {
    if (isIP(host.slice(1, -1)) !== 6) return false;
  } else {
    const bare = host.replace(/\.$/, '');
    const labels = bare.split('.');
    if (bare.length > 253 || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return false;
    if (/^(?:\d+|0x[\da-f]+)$/i.test(labels.at(-1)) && isIP(bare) !== 4) return false;
  }
  return URL.canParse(value);
}

export function readConfig(path) {
  const config = Object.create(null);
  let contents;
  try {
    contents = readFileSync(path, 'utf8');
  } catch {
    throw new Error('Cannot read the local deployment config.');
  }
  for (const line of contents.split(/\r?\n/)) {
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const match = /^([A-Z_]+)=([!-~]*)$/.exec(line);
    if (!match || !keys.includes(match[1]) || Object.hasOwn(config, match[1])) {
      throw new Error('Invalid deployment config line (use known, unique KEY=value entries).');
    }
    config[match[1]] = match[2];
  }
  for (const [key, value] of Object.entries(defaults)) config[key] ??= value;
  for (const key of required) checked(key, config[key]);
  checked('DEPLOY_SSH', /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(config.DEPLOY_SSH));
  checked('DEPLOY_USER', /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(config.DEPLOY_USER));
  checked('REMOTE_DIR', /^(\/[A-Za-z0-9_.-]+)+$/.test(config.REMOTE_DIR) &&
    !config.REMOTE_DIR.split('/').some((part) => part === '.' || part === '..'));
  checked('IMAGE_NAMESPACE', config.IMAGE_NAMESPACE.length <= 225 &&
    config.IMAGE_NAMESPACE.split('/').every((part) => imageComponent.test(part)));
  for (const key of ['RELAY_VERSION', 'PWA_VERSION']) checked(key, tag.test(config[key]));
  checked('PI_DECK_DEFAULT_RELAY_URL', validUrl(config.PI_DECK_DEFAULT_RELAY_URL, 'wss', true));
  checked('RELAY_URL', !config.RELAY_URL || validUrl(config.RELAY_URL, 'https', true));
  checked('PWA_URL', !config.PWA_URL || validUrl(config.PWA_URL, 'https', false));
  checked('KEEP_IMAGE_ARCHIVE', /^[01]$/.test(config.KEEP_IMAGE_ARCHIVE));
  checked('KEEP_IMAGE_VERSIONS', /^[1-9][0-9]*$/.test(config.KEEP_IMAGE_VERSIONS) &&
    Number(config.KEEP_IMAGE_VERSIONS) <= 2147483647);
  return config;
}

function verifyHtml(path, expected) {
  const html = readFileSync(path, 'utf8');
  // 运行时 entrypoint 生成固定格式的标签；先拒绝缺失、重复或歧义的 metadata。
  const entries = [...html.matchAll(/<meta\b[^>]*\bname\s*=\s*(['"])pi-deck-default-relay-url\1[^>]*>/gi)];
  return entries.length === 1 && /^<meta name="pi-deck-default-relay-url" content="([^"]*)"\s*\/?>$/.exec(entries[0][0])?.[1] === expected;
}

if (import.meta.main) {
  const [, , command, path, expected] = process.argv;
  if (command === 'config') {
    try {
      const config = readConfig(path);
      process.stdout.write(keys.map((key) => config[key]).join('\n') + '\n');
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  } else if (command === 'check-html') {
    process.exitCode = verifyHtml(path, expected) ? 0 : 1;
  } else {
    process.exitCode = 1;
  }
}
