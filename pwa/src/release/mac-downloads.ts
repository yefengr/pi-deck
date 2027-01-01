import { compareProductVersions, downloadName, downloadUrl, type ReleaseCatalog, type ReleaseChannel } from "@pi-air/protocol/release";
import { RELEASE_REPO } from "./repository";

export function macDownloads(catalog: ReleaseCatalog, channel: ReleaseChannel, host: number, version: string, en: boolean) {
  const entry = catalog.downloads.find(item => item.host === host && item.channel === channel);
  // 所选版本可能已退出目录；不能把后来重新发布的同构建号安装包算作该版本的下载。
  if (!entry || compareProductVersions(entry.version, version) > 0) return [];
  return (["arm64", "x64"] as const).map(arch => {
    const chip = arch === "arm64" ? (en ? "Apple Silicon" : "Apple 芯片") : (en ? "Intel" : "Intel 芯片");
    return { href: downloadUrl(RELEASE_REPO, entry, arch), label: `${chip} · ${downloadName(entry, arch)}` };
  });
}

export function installNote(en: boolean) {
  return en ? "Unzip the file and double-click install.command. Upgrading restarts the Host and may interrupt tasks, queues, and transfers. Choose a convenient time. Once your data is upgraded to format 2, you cannot switch back to a format 1 Host."
    : "解压后双击 install.command。升级会重启 Host，可能中断任务、队列和传输，请选好时机。数据升级到格式 2 后，不能再换回格式 1 的 Host。";
}
