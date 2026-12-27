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

test("favicon and logo use the shared D1-6 strokes", () => {
  for (const file of ["icon.svg", "logo.svg"]) {
    const svg = asset(file).toString("utf8");
    assert.ok(svg.includes(`viewBox="${brandMark.viewBox}"`), file);
    assert.deepEqual([...svg.matchAll(/<path d="([^"]+)"/g)].map((match) => match[1]), brandMark.paths, file);
    assert.doesNotMatch(svg, /Gradient/);
  }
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
  test(`${file} keeps all three strokes inside the maskable safe zone on a full-bleed background`, () => {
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
    // 在规范的 100 坐标系内分别取三笔、横画下的留白及两竖之间的留白。
    for (const [x, y] of [[50, 32], [36, 58], [61, 58]]) assert.deepEqual(at(x, y), white);
    for (const [x, y] of [[36, 41], [49, 58]]) assert.deepEqual(at(x, y), mistBlue);
  });
}
