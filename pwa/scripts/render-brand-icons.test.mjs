import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { inflateSync } from "node:zlib";
import brandMark from "../src/lib/ui/brand-mark.json" with { type: "json" };

const asset = (file) => readFileSync(new URL(`../public/${file}`, import.meta.url));
const mistBlue = [0x44, 0x63, 0x96];
const white = [255, 255, 255];

function paeth(left, up, diagonal) {
  const prediction = left + up - diagonal;
  const [a, b, c] = [left, up, diagonal].map((value) => Math.abs(prediction - value));
  return a <= b && a <= c ? left : b <= c ? up : diagonal;
}

/** 只解码生成器输出的 8 位不透明 RGB PNG，不依赖测试机安装浏览器。 */
function rgbPixels(file, size) {
  const png = asset(file);
  assert.equal(png.toString("hex", 0, 8), "89504e470d0a1a0a");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [size, size]);
  assert.deepEqual([...png.subarray(24, 29)], [8, 2, 0, 0, 0]);
  const chunks = [];
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset);
    if (png.toString("ascii", offset + 4, offset + 8) === "IDAT") {
      chunks.push(png.subarray(offset + 8, offset + 8 + length));
    }
    offset += 12 + length;
  }
  const rowLength = size * 3;
  const filtered = inflateSync(Buffer.concat(chunks));
  assert.equal(filtered.length, (rowLength + 1) * size);
  const pixels = Buffer.alloc(rowLength * size);
  for (let y = 0; y < size; y += 1) {
    const start = y * (rowLength + 1);
    const filter = filtered[start];
    assert.ok(filter <= 4);
    for (let x = 0; x < rowLength; x += 1) {
      const i = y * rowLength + x;
      const left = x >= 3 ? pixels[i - 3] : 0;
      const up = y > 0 ? pixels[i - rowLength] : 0;
      const diagonal = x >= 3 && y > 0 ? pixels[i - rowLength - 3] : 0;
      const correction = [0, left, up, (left + up) >> 1][filter] ?? paeth(left, up, diagonal);
      pixels[i] = (filtered[start + 1 + x] + correction) & 255;
    }
  }
  return (x, y) => pixels.subarray((y * size + x) * 3, (y * size + x) * 3 + 3);
}

function checkSvg(file, paths, transforms) {
  const svg = asset(file).toString("utf8");
  assert.ok(svg.includes('viewBox="0 0 100 100"'));
  assert.deepEqual([...svg.matchAll(/<path [^>]*\bd="([^"]+)"/g)].map((match) => match[1]), paths);
  assert.deepEqual([...svg.matchAll(/transform="([^"]+)"/g)].map((match) => match[1]), transforms);
  assert.doesNotMatch(svg, /Gradient|stroke|filter|<text/);
  return svg;
}

test("transparent logo keeps the full Air dot and both counters", () => {
  const { p, i, air } = brandMark;
  const svg = checkSvg("logo.svg", [p.d, i.d, air.a, air.r], [
    "translate(-12 -10) scale(1.27)", "translate(-1 0)", "translate(1 0)",
    "translate(62.6625 28.49048913043481) scale(0.16711956521739)", "translate(7 0)",
  ]);
  assert.deepEqual(svg.match(/\bfill="[^"]+"/g), ['fill="currentColor"']);
  assert.equal(svg.match(/fill-rule="evenodd"/g)?.length, 2);
  assert.ok(svg.includes('<circle cx="48.2" cy="1" r="5.45"/>'));
  assert.ok(svg.includes('<rect x="43" y="10.8" width="10.4" height="35" rx="5.2"/>'));
});

test("only the favicon enlarges unshifted Pi and replaces Air with a round dot", () => {
  const svg = checkSvg("icon.svg", [brandMark.p.d, brandMark.i.d], ["translate(-12 -13) scale(1.25)"]);
  assert.ok(svg.includes('<rect width="100" height="100" rx="14" fill="#446396"/>'));
  assert.ok(svg.includes('<g fill="#FFFFFF"'));
  assert.ok(svg.includes('fill-rule="evenodd"'));
  assert.deepEqual(svg.match(/<circle[^>]+>/g), ['<circle cx="69.35" cy="32.45" r="6.2"/>']);
});

test("HTML and manifest reference the generated install assets", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const manifest = JSON.parse(asset("manifest.webmanifest"));
  for (const [rel, file] of [["manifest", "manifest.webmanifest"], ["icon", "icon.svg"], ["apple-touch-icon", "apple-touch-icon.png"]]) {
    assert.match(html, new RegExp(`<link rel="${rel}"[^>]* href="/${file.replaceAll(".", "\\.")}"`));
  }
  for (const size of [192, 512]) {
    const icons = manifest.icons.filter(({ src }) => src === `/app-icon-${size}.png`);
    const purposes = new Set(icons.flatMap(({ purpose, sizes, type }) => {
      assert.equal(sizes, `${size}x${size}`);
      assert.equal(type, "image/png");
      return purpose.split(" ");
    }));
    assert.deepEqual(purposes, new Set(["any", "maskable"]));
  }
});

for (const [file, size] of [["app-icon-192.png", 192], ["app-icon-512.png", 512], ["apple-touch-icon.png", 180]]) {
  test(`${file} keeps the complete Pi Air mark inside the maskable safe zone on a full-bleed background`, () => {
    const pixel = rgbPixels(file, size);
    const isMistBlue = (color) => mistBlue.every((channel, index) => color[index] === channel);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const radius = Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2);
        if (radius <= size * 0.4 || isMistBlue(pixel(x, y))) continue;
        assert.fail(`non-background pixel outside safe zone at ${x},${y}`);
      }
    }
    const at = (x, y) => [...pixel(Math.floor(size * x / 100), Math.floor(size * y / 100))];
    // Pi、Air 的 A 横画与小 i 两部分；反向核对 P/A 字腔、字符间隙和 Air 下方留白。
    for (const [x, y] of [[27, 70], [48, 57], [71, 55], [64, 34], [66.45, 33.6], [71.9, 28.65], [71.9, 33.8]]) {
      assert.deepEqual(at(x, y), white, `missing foreground at ${x},${y}`);
    }
    for (const [x, y] of [[40, 44], [66.45, 32], [61, 44], [70, 39]]) {
      assert.deepEqual(at(x, y), mistBlue, `missing space at ${x},${y}`);
    }
  });
}
