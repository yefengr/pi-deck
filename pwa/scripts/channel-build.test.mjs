import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "vite";
import { ROOT_ICONS } from "../src/release/resource-paths.ts";
import { createPwaConfig } from "../vite.config.ts";
import { buildIife } from "./build-push-worker.mjs";
import { buildChannel } from "./channel-build.mjs";
import { renderProductHtml, renderShellHtml } from "./channel-html.mjs";
import { startupImages } from "./startup-images.mjs";

const id = 42;
const base = `/versions/${id}/`;
const template = await readFile(new URL("../index.html", import.meta.url), "utf8");
const publicFolder = new URL("../public/", import.meta.url);
const versionedTemplate = template.replace(/href="\/(manifest\.webmanifest|icon\.svg|apple-touch-icon\.png)"/g,
  (_, file) => `href="${base}${file}"`);
const selector = "(() => { window.sawLegacy = window.__PI_AIR_LEGACY_HTML__; })();";
const worker = "(() => { self.fakeWorker = true; })();";
const push = "(() => { self.fakePushWorker = true; })();";
const legacy = '<!doctype html><!--<script>--><script>window.test="过渡\u2028\u2029";</sCRipt>';
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function temporary(t) {
  const path = await mkdtemp(join(tmpdir(), "pi-air-channel-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

function productEntry(modulePath = `${base}assets/main.js`) {
  return renderProductHtml(versionedTemplate.replace("/src/main.tsx", modulePath), id);
}

async function mockProduct(buildId, output) {
  assert.equal(buildId, id);
  await mkdir(join(output, "assets", "nested"), { recursive: true });
  await writeFile(join(output, "assets", "nested", "mock.woff2"), "font");
  await writeFile(join(output, "assets", "main.js"), "// main");
  await writeFile(join(output, "index.html"), productEntry());
}

const mockScript = async (name) => ({ selector, "shell-worker": worker, "air-push": push })[name];

async function allFiles(dir, prefix = "") {
  const paths = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = `${prefix}${entry.name}`;
    if (entry.isDirectory()) paths.push(...await allFiles(join(dir, entry.name), `${path}/`));
    else paths.push(path);
  }
  return paths.sort();
}

test("packages deterministic, byte-exact version files and a self-contained root shell", async (t) => {
  const dir = await temporary(t);
  const out = join(dir, "new output");
  const legacyPath = join(dir, "rc 2.html");
  await writeFile(legacyPath, legacy);
  const options = { product: mockProduct, script: mockScript };
  const result = await buildChannel([String(id), out, legacyPath], options);
  const versionDir = join(out, "versions", String(id));
  const shellDir = join(out, "shell");
  const rawIndex = await readFile(join(versionDir, "index.json"));
  const index = JSON.parse(rawIndex);
  assert.deepEqual(result, { id, cache: 1, indexSha256: digest(rawIndex) });
  assert.deepEqual(Object.keys(index), ["schema", "build", "files"]);
  assert.equal(index.schema, 1);
  assert.equal(index.build, id);
  assert.deepEqual(index.files.map(({ path }) => path), (await allFiles(versionDir)).filter((file) => file !== "index.json"));
  for (const { path, bytes, sha256 } of index.files) {
    const file = await readFile(join(versionDir, path));
    assert.equal(bytes, file.length);
    assert.equal(sha256, digest(file));
  }
  assert.deepEqual(await allFiles(shellDir), ["air-push.js", "index.html", "manifest.webmanifest", "sw.js", ...ROOT_ICONS].sort());
  assert.equal(await readFile(join(shellDir, "air-push.js"), "utf8"), push);
  assert.ok(!index.files.some(({ path }) => path.includes("air-push")));
  assert.deepEqual(await readFile(join(shellDir, "manifest.webmanifest")), await readFile(new URL("manifest.webmanifest", publicFolder)));
  for (const icon of ROOT_ICONS) assert.deepEqual(await readFile(join(shellDir, icon)), await readFile(join(versionDir, icon)));
  assert.equal(await readFile(join(shellDir, "sw.js"), "utf8"), worker);
  const shell = await readFile(join(shellDir, "index.html"), "utf8");
  assert.match(shell, /id="root"/);
  assert.match(shell, /PI_AIR_RELEASE_SHELL/);
  assert.match(shell, /data-mantine-color-scheme/);
  assert.match(shell, /href="\/manifest\.webmanifest"/);
  assert.match(shell, /href="\/icon\.svg"/);
  assert.doesNotMatch(shell, /<(?:script[^>]*\bsrc=|link[^>]*\/versions\/)|<\/sCRipt>/);
  const inline = [...shell.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].at(-1)[1];
  assert.doesNotMatch(inline, /</);
  const scope = { window: {} };
  runInNewContext(inline, scope);
  assert.equal(scope.window.sawLegacy, legacy);
  const next = await buildChannel([String(id), join(dir, "second")], options);
  assert.deepEqual(next, result);
  assert.doesNotMatch(await readFile(join(dir, "second/shell/index.html"), "utf8"), /window\.__PI_AIR_LEGACY_HTML__=/);
});

test("rejects existing output and invalid CLI inputs before touching artifacts", async (t) => {
  const dir = await temporary(t);
  const marker = join(dir, "keep");
  await writeFile(marker, "kept");
  const options = { product: async () => assert.fail("invalid CLI started a build") };
  for (const rawId of ["0", "-5", "1e3", "0042", "9007199254740992", "42\n"]) {
    await assert.rejects(buildChannel([rawId, join(dir, "new")], options), /用法/);
  }
  for (const args of [[String(id), "relative"], [String(id), join(dir, "new"), "relative.html"], [String(id)]]) {
    await assert.rejects(buildChannel(args, options), /用法/);
  }
  await assert.rejects(buildChannel([String(id), dir], options), { code: "EEXIST" });
  assert.deepEqual(await readdir(dir), ["keep"]);
  assert.equal(await readFile(marker, "utf8"), "kept");
});

test("refuses maps, unexpected resources, links and unindexed entry paths and removes partial output", async (t) => {
  const dir = await temporary(t);
  const out = join(dir, "new");
  for (const corrupt of [
    (product) => writeFile(join(product, "assets/main.js.map"), "{}"),
    (product) => writeFile(join(product, "install.sh"), "no"),
    (product) => writeFile(join(product, "air-push.js"), push),
    (product) => symlink("main.js", join(product, "assets/linked.js")),
    (product) => symlink("assets", join(product, "alternate")),
    (product) => link(join(product, "assets/main.js"), join(product, "assets/linked.js")),
    (product) => writeFile(join(product, "index.html"), productEntry("/assets/main.js")),
    (product) => writeFile(join(product, "index.html"), productEntry(`${base}assets/missing.js`)),
  ]) {
    await assert.rejects(buildChannel([String(id), out], {
      product: async (buildId, product) => { await mockProduct(buildId, product); await corrupt(product); },
      script: mockScript,
    }), /不允许发布|未受索引保护/);
    await assert.rejects(stat(out), { code: "ENOENT" });
  }
  assert.throws(() => renderShellHtml(template, `(()=>{ const data = "</ScRiPt\t>"; console.log(data); })()`), /安全/);
});

test("Vite preserves ordinary entry and scopes product URLs in an isolated mock app", async (t) => {
  const root = await temporary(t);
  const config = createPwaConfig("build", id);
  assert.equal(createPwaConfig("serve").base, "/");
  assert.equal(createPwaConfig("build").build.copyPublicDir, undefined);
  assert.equal(config.build.copyPublicDir, false);
  assert.match(renderProductHtml(template), /href="\/startup\//);
  const src = join(root, "src");
  await mkdir(src);
  await writeFile(join(root, "index.html"), template);
  await writeFile(join(src, "main.tsx"), 'import "./base.css"; void import("./lazy.ts").then((m) => window.value = m.value);');
  await writeFile(join(src, "lazy.ts"), 'export const value = "dynamic";');
  await writeFile(join(src, "base.css"), '@font-face { font-family: mock; src: url("./mock.woff2"); }');
  await writeFile(join(src, "mock.woff2"), "mock-font-bytes");
  const out = join(root, "out");
  await build({
    ...config, root, configFile: false, envDir: false, logLevel: "silent", publicDir: fileURLToPath(publicFolder),
    build: { ...config.build, outDir: out, assetsInlineLimit: 0 },
  });
  const files = await allFiles(out);
  assert.equal(files.includes("sw.js"), false);
  assert.equal(files.includes("install.sh"), false);
  const html = await readFile(join(out, "index.html"), "utf8");
  assert.match(html, /content="wss:\/\/air-relay\.yefengr\.cn"/);
  assert.match(html, /href="\/manifest\.webmanifest"/);
  assert.ok(html.includes(`href="${base}icon.svg"`));
  assert.ok(html.includes(`href="${base}apple-touch-icon.png"`));
  for (const image of startupImages()) assert.ok(html.includes(`href="${base}${image.path}"`));
  const css = files.find((file) => file.endsWith(".css"));
  const font = files.find((file) => file.endsWith(".woff2"));
  const lazy = files.find((file) => /^assets\/lazy-/.test(file));
  const main = files.find((file) => /^assets\/index-.*\.js$/.test(file));
  assert.ok(css && font && lazy && main);
  assert.ok(html.includes(`src="${base}${main}"`));
  assert.ok(html.includes(`href="${base}${css}"`));
  assert.ok((await readFile(join(out, css), "utf8")).includes(`${base}${font}`));
  assert.ok((await readFile(join(out, main), "utf8")).includes(`./${lazy.split("/").pop()}`));
});

test("bundles a mock standalone script into a single runnable IIFE with dynamic imports inlined", async (t) => {
  const root = await temporary(t);
  const entry = join(root, "main.ts");
  await writeFile(entry, 'void import("./operation.ts").then(({ value }) => setValue(value));');
  await writeFile(join(root, "operation.ts"), 'export const value = "bundled";');
  const script = await buildIife(entry);
  const result = await new Promise((setValue) => runInNewContext(script, { setValue }));
  assert.equal(result, "bundled");
});
