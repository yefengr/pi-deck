import { downloadUrl, releaseTag, type ReleaseCatalog } from "@pi-air/protocol/release";
import { BOOT_ERROR, createReleaseBoot, firstRelease, writeEntry } from "./boot";
import { RELEASE_REPO } from "./repository";
import { readSelection } from "./store";

function frame(): { root: HTMLElement; status: HTMLParagraphElement } {
  const root = document.getElementById("root");
  if (!root) throw new Error(BOOT_ERROR);
  root.style.cssText = "max-width:36rem;margin:12vh auto 0;padding:0 1.25rem;font:1rem/1.6 system-ui,sans-serif;color-scheme:light dark";
  document.documentElement.style.backgroundColor = "Canvas";
  document.documentElement.style.color = "CanvasText";
  const title = document.createElement("h1");
  title.textContent = "Pi Air";
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.textContent = "正在打开工作区…";
  root.replaceChildren(title, status);
  return { root, status };
}

function button(label: string, onClick: () => void): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.style.cssText = "min-height:44px;padding:0.5rem 1rem;margin:0 0.75rem 0.5rem 0;font:inherit";
  element.textContent = label;
  element.addEventListener("click", onClick);
  return element;
}

function downloads(catalog: ReleaseCatalog): HTMLElement {
  const { channel, version } = firstRelease(catalog);
  const release = catalog.channels[channel][0];
  const entry = catalog.downloads.find((record) => record.host === release.host && record.channel === channel);
  const section = document.createElement("div");
  section.dataset.releaseDownloadVersion = version;
  const source = document.createElement("p");
  section.append(source);
  if (!entry) {
    source.textContent = "此版本的安装包已下架。";
    return section;
  }
  source.textContent = `GitHub Releases · ${releaseTag(entry.version)}`;
  const list = document.createElement("ul");
  for (const [arch, label] of [["arm64", "Apple 芯片"], ["x64", "Intel 芯片"]] as const) {
    const line = document.createElement("li");
    const link = document.createElement("a");
    link.href = downloadUrl(RELEASE_REPO, entry, arch);
    link.referrerPolicy = "no-referrer";
    link.style.cssText = "display:inline-flex;align-items:center;min-height:44px";
    link.textContent = `下载 Mac Host ${version}（${label}） · ${entry[arch].bytes.toLocaleString("zh-CN")} B`;
    const checksum = document.createElement("small");
    checksum.style.overflowWrap = "anywhere";
    checksum.textContent = `SHA-256: ${entry[arch].sha256}`;
    line.append(link, document.createElement("br"), checksum);
    list.append(line);
  }
  section.append(list);
  return section;
}

async function showLegacy(view: ReturnType<typeof frame>, boot: ReturnType<typeof createReleaseBoot>) {
  const { root, status } = view;
  status.textContent = "检测到旧版 Pi Air。继续使用旧版不会改动本机配对；切换新版会保留配对并重新同步工作区缓存。";
  const legacy = (window as Window & { __PI_AIR_LEGACY_HTML__?: string }).__PI_AIR_LEGACY_HTML__;
  const continueLegacy = button("继续使用旧版", () => { if (legacy) writeEntry(legacy); });
  const downloadSection = document.createElement("div");
  const updateNote = document.createElement("p");
  updateNote.setAttribute("role", "status");
  const migrate = button("切换新版", () => {
    void (async () => {
      migrate.disabled = true;
      continueLegacy.disabled = true;
      updateNote.textContent = "正在校验发布目录…";
      try {
        const catalog = await boot.check();
        const { channel, version } = firstRelease(catalog);
        downloadSection.replaceChildren(downloads(catalog));
        if (!window.confirm(`切换到 ${version}？配对会保留，未同步的工作区缓存需要重新同步。`)) {
          updateNote.textContent = "已取消切换。";
          return;
        }
        updateNote.textContent = "正在校验新版资源。请关闭其他 Pi Air 页面…";
        const switched = await boot.switchVersion("legacy", channel, version);
        updateNote.textContent = switched ? "正在打开新版…" : "已取消切换。";
        if (switched) root.replaceChildren(updateNote);
      } catch (error) {
        updateNote.textContent = error instanceof Error ? error.message : BOOT_ERROR;
      } finally {
        migrate.disabled = false;
        continueLegacy.disabled = false;
      }
    })();
  });
  if (legacy) root.append(continueLegacy);
  root.append(migrate, updateNote, downloadSection);
  try {
    const catalog = await boot.check();
    downloadSection.replaceChildren(downloads(catalog));
  } catch {
    downloadSection.textContent = "联网后可查看新版和下载 Mac Host。";
  }
}

async function run() {
  const view = frame();
  try {
    const boot = createReleaseBoot();
    const previous = await readSelection();
    if (previous === "legacy") return await showLegacy(view, boot);
    if (previous) return await boot.bootSelection(previous);
    const { channel, version } = firstRelease(await boot.check());
    view.status.textContent = "正在校验应用资源…";
    await boot.switchVersion(null, channel, version);
  } catch {
    view.status.textContent = BOOT_ERROR;
    view.root.append(button("重试", () => window.location.reload()));
  }
}

void run();
