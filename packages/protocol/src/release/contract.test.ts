import { describe, expect, it } from "vitest";
import {
  RELEASE_WINDOW,
  compareProductVersions,
  decodeCatalog,
  downloadName,
  downloadUrl,
  parseCatalog,
  parseProductVersion,
  releaseTag,
  selectRelay,
  type ReleaseCatalog,
  type ReleaseChannel,
  type ReleaseRepository,
} from "./index.js";

const commit = "a".repeat(40);
const digest = "b".repeat(64);
const archive = { sha256: digest, bytes: 1_024 };
const architectures = { arm64: archive, x64: { ...archive, bytes: 2_048 } };
const legacy = { input: digest, outer: 3, control: 1, session: 2 };
const current = { ...legacy, outer: 4 };

function makeCatalog(): ReleaseCatalog {
  return {
    schema: 1,
    generation: 7,
    channels: {
      preview: [
        { version: "1.0.0-rc.10", sha: commit, pwa: 2, relay: 1, host: 3 },
        { version: "1.0.0-rc.2", sha: commit, pwa: 5, relay: 8, host: 4 },
        { version: "1.0.0-rc.1", sha: commit, pwa: 1, relay: 9, host: 3 },
      ],
      stable: [{ version: "1.0.0", sha: commit, pwa: 2, relay: 1, host: 3 }],
    },
    builds: {
      pwa: [
        { id: 1, ...current, cache: 1, indexSha256: digest },
        { id: 2, ...current, cache: 2, indexSha256: digest },
        { id: 5, ...legacy, cache: 1, indexSha256: digest },
      ],
      relay: [
        { id: 9, input: digest, outer: 4, imageSha256: digest },
        { id: 8, input: digest, outer: 3, imageSha256: digest },
        { id: 1, input: digest, outer: 4, imageSha256: digest },
      ],
      host: [
        { id: 4, ...legacy, data: 1, payloads: architectures },
        { id: 3, ...current, data: 2, payloads: architectures },
      ],
    },
    downloads: [
      { host: 3, channel: "stable", version: "1.0.0", sha: commit, ...architectures },
      { host: 4, channel: "preview", version: "1.0.0-rc.2", sha: commit, ...architectures },
      { host: 3, channel: "preview", version: "1.0.0-rc.1", sha: commit, ...architectures },
    ],
  };
}

const invalidCatalog = new Error("Invalid release catalog");

describe("产品版本", () => {
  it("按数值排序，正式版高于同目标 RC", () => {
    const versions = ["1.0.0", "1.0.0-rc.2", "1.0.0-rc.10", "1.0.2", "1.0.10-rc.1", "1.10.0", "2.0.0"];
    expect(versions.sort(compareProductVersions)).toEqual([
      "1.0.0-rc.2", "1.0.0-rc.10", "1.0.0", "1.0.2", "1.0.10-rc.1", "1.10.0", "2.0.0",
    ]);
    expect(compareProductVersions("1.0.0-rc.10", "1.0.0-rc.10")).toBe(0);
    expect(parseProductVersion("0.10.20")).toEqual({ major: 0, minor: 10, patch: 20 });
    expect(parseProductVersion("9007199254740991.0.0-rc.9007199254740991")).toEqual({
      major: Number.MAX_SAFE_INTEGER, minor: 0, patch: 0, rc: Number.MAX_SAFE_INTEGER,
    });
  });

  it.each([
    "", "v1.0.0", "01.0.0", "1.00.0", "1.0.01", "1.0.0-rc.0", "1.0.0-rc.01", "1.0.0-beta.1",
    "1.0.0+build", "1.0.0\n", "9007199254740992.0.0", "1.0.0-rc.9007199254740992",
  ])("拒绝非规范版本 %j", (value) => {
    expect(() => parseProductVersion(value)).toThrow(new Error("Invalid product version"));
    expect(() => compareProductVersions("1.0.0", value)).toThrow(new Error("Invalid product version"));
  });
});

describe("发布目录", () => {
  it("允许回退到旧构建、强制重建复用输入及跨渠道晋升", () => {
    const catalog = makeCatalog();
    expect(catalog.channels.preview[0].pwa).toBeLessThan(catalog.channels.preview[1].pwa);
    expect(catalog.builds.pwa[0].input).toBe(catalog.builds.pwa[1].input);
    expect(catalog.channels.preview[0].host).toBe(catalog.channels.stable[0].host);
    expect(parseCatalog(catalog)).toEqual(catalog);
    expect(decodeCatalog(JSON.stringify(catalog))).toEqual(catalog);
  });

  it("允许任一渠道暂空，允许恰好五条产品", () => {
    const catalog = makeCatalog();
    const entry = catalog.channels.stable[0];
    const stableDownload = catalog.downloads[0];
    catalog.channels.stable = [];
    catalog.downloads.shift();
    expect(parseCatalog(catalog)).toEqual(catalog);

    catalog.channels.preview = [];
    catalog.channels.stable = Array.from({ length: RELEASE_WINDOW }, (_, i) => ({ ...entry, version: `1.0.${RELEASE_WINDOW - 1 - i}` }));
    catalog.builds.pwa = catalog.builds.pwa.filter(({ id }) => id === entry.pwa);
    catalog.builds.relay = catalog.builds.relay.filter(({ id }) => id === entry.relay);
    catalog.builds.host = catalog.builds.host.filter(({ id }) => id === entry.host);
    catalog.downloads = [stableDownload];
    expect(parseCatalog(catalog)).toEqual(catalog);
    catalog.channels.stable.unshift({ ...entry, version: `1.0.${RELEASE_WINDOW}` });
    expect(() => parseCatalog(catalog)).toThrow(invalidCatalog);

    // 承载版本刚被移出完整窗口，后续产品仍可引用原附件。
    catalog.channels.stable.pop();
    expect(parseCatalog(catalog)).toEqual(catalog);
    catalog.channels.stable.pop();
    expect(() => parseCatalog(catalog)).toThrow(invalidCatalog);
  });

  it("不同 Host 的下载对不能声称由同一窗口外版本承载", () => {
    const catalog = makeCatalog();
    const [current, previous] = catalog.channels.preview;
    catalog.channels.preview = Array.from({ length: RELEASE_WINDOW }, (_, i) => ({
      ...(i === 1 ? previous : current), version: `1.0.0-rc.${10 - i}`,
    }));
    catalog.builds.pwa.shift();
    catalog.builds.relay.shift();
    expect(parseCatalog(catalog)).toEqual(catalog);
    catalog.downloads[2].version = catalog.downloads[1].version;
    expect(() => parseCatalog(catalog)).toThrow(invalidCatalog);
  });

  it("拒绝空目录、未来 schema、无效 JSON，并省略输入内容", () => {
    const empty = { ...makeCatalog(), channels: { preview: [], stable: [] }, builds: { pwa: [], relay: [], host: [] }, downloads: [] };
    expect(() => parseCatalog(empty)).toThrow(invalidCatalog);
    expect(() => parseCatalog({ ...makeCatalog(), schema: 2 })).toThrow(invalidCatalog);
    expect(() => decodeCatalog('{"secret-token":')).toThrow(invalidCatalog);
    expect(() => decodeCatalog("null")).toThrow(invalidCatalog);
    const hostile = Object.defineProperty(makeCatalog(), "generation", {
      get() { throw new Error("secret-token"); },
    });
    expect(() => parseCatalog(hostile)).toThrow(invalidCatalog);
  });

  it("按 UTF-8 字节限制解码，128 KiB 边界可接受", () => {
    const catalog = makeCatalog();
    const json = JSON.stringify(catalog);
    const limit = 128 * 1024;
    const atLimit = json.padEnd(limit);
    expect(decodeCatalog(atLimit)).toEqual(catalog);
    expect(() => decodeCatalog(`${atLimit} `)).toThrow(new Error("Release catalog exceeds size limit"));

    const multibyte = JSON.stringify({ other: "界".repeat(limit / 2) });
    expect(multibyte.length).toBeLessThan(limit);
    expect(() => decodeCatalog(multibyte)).toThrow(new Error("Release catalog exceeds size limit"));
  });

  it("对根及嵌套对象都拒绝额外字段，错误不回显字段或内容", () => {
    const catalog = makeCatalog();
    expect(() => parseCatalog({ ...catalog, "secret-token": "secret-value" })).toThrow(invalidCatalog);
    expect(() => parseCatalog({ ...catalog, channels: { ...catalog.channels, nightly: [] } })).toThrow(invalidCatalog);
    catalog.builds.host[0].payloads = { ...architectures, arm64: { ...archive, ...{ url: "https://secret.test" } } };
    expect(() => parseCatalog(catalog)).toThrow(invalidCatalog);
    const json = JSON.stringify(makeCatalog());
    expect(() => decodeCatalog(`{"__proto__":{},${json.slice(1)}`)).toThrow(invalidCatalog);
  });

  it.each([
    ["Preview 正式版", (c) => { c.channels.preview[0].version = "1.0.0"; }],
    ["Stable RC", (c) => { c.channels.stable[0].version = "1.0.0-rc.10"; }],
    ["重复版本", (c) => { c.channels.preview[1].version = c.channels.preview[0].version; }],
    ["错误版本顺序", (c) => { c.channels.preview.reverse(); }],
    ["缺失 PWA 引用", (c) => { c.channels.preview[1].pwa = 42; }],
    ["缺失 Relay 引用", (c) => { c.channels.preview[1].relay = 42; }],
    ["缺失 Host 引用", (c) => { c.channels.preview[1].host = 42; }],
    ["重复 PWA", (c) => { c.builds.pwa.push(c.builds.pwa[0]); }],
    ["重复 Relay", (c) => { c.builds.relay.push(c.builds.relay[0]); }],
    ["重复 Host", (c) => { c.builds.host.push(c.builds.host[0]); }],
    ["未引用 PWA", (c) => { c.builds.pwa.push({ ...c.builds.pwa[0], id: 42 }); }],
    ["未引用 Relay", (c) => { c.builds.relay.push({ ...c.builds.relay[0], id: 42 }); }],
    ["未引用 Host", (c) => { c.builds.host.push({ ...c.builds.host[0], id: 42 }); }],
    ["Outer 不配套", (c) => { c.builds.relay[0].outer = 3; }],
    ["Host Outer 不配套", (c) => { c.builds.host[0].outer = 4; }],
    ["Control 不配套", (c) => { c.builds.host[0].control = 7; }],
    ["Session 不配套", (c) => { c.builds.pwa[0].session = 7; }],
    ["缺少下载对", (c) => { c.downloads.pop(); }],
    ["重复下载对", (c) => { c.downloads[0] = c.downloads[1]; }],
    ["额外下载对", (c) => { c.downloads[0].host = 4; }],
    ["脏下载引用", (c) => { c.downloads[0].host = 42; }],
    ["下载承载版本跨渠道", (c) => { c.downloads[0].version = "1.0.0-rc.1"; }],
    ["下载承载版本不合法", (c) => { c.downloads[0].version = "../1.0.0"; }],
    ["下载承载晚于任一引用", (c) => { c.downloads[2].version = "1.0.0-rc.10"; }],
    ["窗口未满时承载版本缺失", (c) => { c.downloads[2].version = "0.9.9-rc.1"; }],
    ["下载承载的 Host 不符", (c) => { c.downloads[1].version = "1.0.0-rc.1"; }],
    ["下载承载的 SHA 不符", (c) => { c.downloads[2].sha = "c".repeat(40); }],
    ["下载承载的 SHA 格式无效", (c) => { c.downloads[2].sha = "0".repeat(40); }],
    ["非正代次", (c) => { c.generation = 0; }],
    ["不安全构建号", (c) => { c.builds.host[0].id = Number.MAX_SAFE_INTEGER + 1; }],
    ["小数格式号", (c) => { c.builds.pwa[0].cache = 1.5; }],
    ["非正格式号", (c) => { c.builds.host[0].data = -1; }],
    ["非正协议号", (c) => { c.builds.pwa[0].outer = 0; }],
    ["非正内层大小", (c) => { c.builds.host[0].payloads = { ...architectures, x64: { ...archive, bytes: 0 } }; }],
    ["不安全外层大小", (c) => { c.downloads[0].arm64 = { ...archive, bytes: Number.MAX_SAFE_INTEGER + 1 }; }],
    ["全零 Git SHA", (c) => { c.channels.preview[0].sha = "0".repeat(40); }],
    ["全零输入摘要", (c) => { c.builds.relay[0].input = "0".repeat(64); }],
    ["带前缀镜像摘要", (c) => { c.builds.relay[0].imageSha256 = `sha256:${digest}`; }],
    ["大写索引摘要", (c) => { c.builds.pwa[0].indexSha256 = digest.toUpperCase(); }],
    ["错误下载摘要", (c) => { c.downloads[0].x64 = { ...archive, sha256: "b".repeat(63) }; }],
  ] satisfies Array<[string, (catalog: ReleaseCatalog) => void]>)("拒绝：%s", (_name, tamper) => {
    const catalog = makeCatalog();
    tamper(catalog);
    expect(() => parseCatalog(catalog)).toThrow(invalidCatalog);
  });

  it("核心和外层归档都要求双架构", () => {
    const catalog = makeCatalog();
    const missingCore = { ...catalog.builds.host[0], payloads: { arm64: archive } };
    expect(() => parseCatalog({ ...catalog, builds: { ...catalog.builds, host: [missingCore, catalog.builds.host[1]] } })).toThrow(invalidCatalog);
    const { host, channel, version, sha } = catalog.downloads[0];
    const missingArch = { host, channel, version, sha, x64: archive };
    const changeDownload = (download: unknown) => parseCatalog({ ...catalog, downloads: [download, ...catalog.downloads.slice(1)] });
    expect(() => changeDownload(missingArch)).toThrow(invalidCatalog);
    expect(() => changeDownload({ host, channel, ...architectures })).toThrow(invalidCatalog);
    expect(() => changeDownload({ ...catalog.downloads[0], url: "https://github.com/test.zip" })).toThrow(invalidCatalog);
  });
});

describe("发布选路与 GitHub 下载链接", () => {
  it("选本渠道最新匹配记录，忽略构建数组顺序和编号大小，不跨渠道", () => {
    const catalog = parseCatalog(makeCatalog());
    expect(selectRelay(catalog, "preview", 4)?.id).toBe(1);
    expect(selectRelay(catalog, "preview", 3)?.id).toBe(8);
    expect(selectRelay(catalog, "stable", 4)?.id).toBe(1);
    expect(selectRelay(catalog, "stable", 3)).toBeUndefined();
    expect(selectRelay(catalog, "preview", 99)).toBeUndefined();
    expect(() => selectRelay(catalog, "preview", 0)).toThrow("Invalid release route");
    expect(() => selectRelay(catalog, "nightly" as ReleaseChannel, 4)).toThrow("Invalid release route");
  });

  it("按实际承载版本为两个仓库派生双架构 HTTPS 直链", () => {
    const [stable, , preview] = parseCatalog(makeCatalog()).downloads;
    expect(releaseTag(preview.version)).toBe("air-v1.0.0-rc.1");
    expect(releaseTag(stable.version)).toBe("air-v1.0.0");
    for (const rc of [3, 4, 5, 6, 7, 8, 9]) {
      expect(downloadName({ ...preview, version: `1.0.0-rc.${rc}` }, "arm64")).toBe("pi-air-host-3-preview-darwin-arm64.zip");
    }
    for (const version of ["1.0.0-rc.2", "1.0.0-rc.10", "1.0.1-rc.9"]) {
      expect(downloadName({ ...preview, version }, "x64")).toBe(`pi-air-host-${version}-darwin-x64.zip`);
    }
    expect(downloadName({ ...stable, host: Number.MAX_SAFE_INTEGER }, "x64"))
      .toBe("pi-air-host-1.0.0-darwin-x64.zip");
    expect(downloadUrl("yefengr/pi-deck", preview, "arm64"))
      .toBe("https://github.com/yefengr/pi-deck/releases/download/air-v1.0.0-rc.1/pi-air-host-1.0.0-rc.1-darwin-arm64.zip");
    for (const repo of ["yefengr/pi-air", "yefengr/pi-deck"] as const) {
      expect(downloadUrl(repo, stable, "x64"))
        .toBe(`https://github.com/${repo}/releases/download/air-v1.0.0/pi-air-host-1.0.0-darwin-x64.zip`);
    }
  });

  it("运行时拒绝版本、仓库、渠道、构建号和架构中的无效值", () => {
    const [stable] = makeCatalog().downloads;
    expect(() => releaseTag("1.0.0#tag")).toThrow("Invalid product version");
    expect(() => downloadName({ ...stable, host: 0 }, "x64")).toThrow("Invalid release download");
    expect(() => downloadName({ ...stable, channel: "../x" as ReleaseChannel }, "x64")).toThrow("Invalid release download");
    expect(() => downloadUrl("other/pi-deck" as ReleaseRepository, stable, "x64")).toThrow("Invalid release repository");
    expect(() => downloadUrl("yefengr/pi-deck", stable, "../x" as "x64")).toThrow("Invalid release download");
    expect(() => downloadUrl("yefengr/pi-air", { ...stable, version: "1.0.0-rc.1" }, "arm64")).toThrow("Invalid release download");
  });
});
