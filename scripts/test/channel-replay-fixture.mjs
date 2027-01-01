import { hashBytes, ROOT_ICONS, SHELL_FILES } from '../lib/channel-docker-files.mjs';

const digest = value => hashBytes(Buffer.from(value));
const payload = { bytes: 1, sha256: digest('fixture') };
const peer = id => ({ id, input: digest(`input-${id}`), outer: 4, control: 2, session: 2 });
const previewProduct = (id, version) => ({ version, sha: digest(version).slice(0, 40), pwa: id, host: 1, relay: 1 });

export function catalogFor(indices) {
  const source = previewProduct(1, '1.0.0-rc.9');
  const latest = previewProduct(indices.size, '1.0.0-rc.10');
  const stable = { ...source, version: '1.0.0' };
  const attachment = (channel, { version, sha, host }) => ({ channel, version, sha, host, arm64: payload, x64: payload });
  return {
    schema: 1, generation: 9, channels: { stable: [stable], preview: [latest, source] },
    builds: {
      pwa: [...indices].map(([id, indexSha256]) => ({ ...peer(id), cache: 1, indexSha256 })),
      host: [{ ...peer(1), data: 1, payloads: { arm64: payload, x64: payload } }],
      relay: [{ id: 1, input: digest('relay'), outer: 4, imageSha256: digest('image') }],
    },
    downloads: [attachment('stable', stable), attachment('preview', source)],
  };
}

export const describeBytes = body => ({ bytes: body.length, sha256: hashBytes(body) });
export const shellSummary = (files, push = false) => [...SHELL_FILES, ...(push ? ['air-push.js'] : [])].map(name => [
  name, describeBytes(files.get(name === 'index.html' ? '/app' : `/${name}`)),
]);

export function exampleFiles() {
  const files = new Map([['/app', Buffer.from('<!doctype html>')], ['/sw.js', Buffer.from('/* shell */')],
    ['/manifest.webmanifest', Buffer.from('{}')], ...ROOT_ICONS.map(name => [`/${name}`, Buffer.from(name)])]);
  const pwa = '/versions/1/';
  const product = { 'index.html': Buffer.from('<!doctype html>'), 'assets/entry.js': Buffer.from('/* product */') };
  const index = { schema: 1, build: 1, files: Object.entries(product).map(([path, body]) => ({ path, ...describeBytes(body) })) };
  const indexBytes = Buffer.from(JSON.stringify(index));
  files.set(`${pwa}index.json`, indexBytes);
  for (const [name, body] of Object.entries(product)) files.set(`${pwa}${name}`, body);
  return { files, shell: shellSummary(files), catalog: catalogFor(new Map([[1, hashBytes(indexBytes)]])) };
}
