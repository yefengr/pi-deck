import { useEffect, useState } from "react";
import { Button, Stack, Text } from "@mantine/core";
import { compareProductVersions, downloadUrl, releaseTag, type ReleaseCatalog, type ReleaseChannel } from "@pi-air/protocol/release";
import { useI18n } from "@/lib/i18n";
import { RELEASE_REPO } from "./repository";
import type { ReleaseRuntime } from "./runtime";

const names = { preview: "Preview", stable: "Stable" };

export function ReleasePanel({ runtime }: { runtime: ReleaseRuntime }) {
  const en = useI18n().locale === "en";
  const { selection } = runtime;
  const [catalog, setCatalog] = useState(runtime.catalog);
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [expanded, setExpanded] = useState(false);
  const channel = selection.channel;
  const other = channel === "preview" ? "stable" : "preview";
  const versions = catalog?.channels[channel] ?? [];
  const latest = versions[0];
  const alternative = catalog?.channels[other][0];
  const failure = en ? "Couldn't check releases. Check your connection and retry." : "无法获取版本，请检查网络后重试。";
  useEffect(() => {
    if (runtime.catalog) return;
    let active = true;
    void runtime.check().then(value => { if (active) setCatalog(value); }, () => { if (active) setFeedback(failure); });
    return () => { active = false; };
  }, [runtime, failure]);
  const check = async () => {
    setPending(true);
    setFeedback("");
    try {
      const next = await runtime.check();
      setCatalog(next);
      setFeedback(next.channels[channel][0]?.version === selection.version ? (en ? "You're up to date." : "已是最新版本。") : (en ? "Check complete." : "检查完成。"));
    } catch { setFeedback(failure); } finally { setPending(false); }
  };
  const select = async (destination: ReleaseChannel, version: string) => {
    const label = `${names[destination]} ${version}`;
    if (!window.confirm(en ? `Switch to ${label} and reload? Close other Pi Air tabs first. Unsent attachments may be lost. Your Mac won't be updated.` :
      `切换到 ${label} 并重新加载？请先关闭其他 Pi Air 页面。未发送的附件可能丢失，Mac 上的 Host 不会自动更新。`)) return;
    setPending(true);
    setFeedback(en ? "Verifying resources…" : "正在校验资源…");
    try { await runtime.select(destination, version); } catch {
      setPending(false);
      setFeedback(en ? "Couldn't switch. Close other Pi Air tabs, check the network and available storage, then retry." : "切换失败。请关闭其他 Pi Air 页面，检查网络和可用空间后重试。");
    }
  };
  const switchButton = (target: ReleaseChannel, version: string) => <Button variant="default" disabled={pending} data-switch-version={version} onClick={() => void select(target, version)}>
    {target !== channel ? (en ? `Switch to ${names[target]}` : `切换至 ${names[target]}`) : compareProductVersions(version, selection.version) > 0 ? (en ? "Update to" : "更新至") : (en ? "Roll back to" : "回退至")} {version}
  </Button>;
  return <section className="pwa-settings-section" aria-labelledby="air-version-heading" data-testid="air-release">
    <h2 id="air-version-heading" className="pwa-settings-section-title">{en ? "Versions & downloads" : "版本与下载"}</h2>
    <div className="pwa-card pwa-settings-group">
      <div className="pwa-settings-row"><strong className="pwa-settings-row-label">{names[channel]} {selection.version}</strong>
        <Button data-check-release variant="subtle" disabled={pending} onClick={() => void check()}>{en ? "Check now" : "检查更新"}</Button></div>
      {!runtime.offline && <p className="pwa-settings-row">{en ? "An internet connection is required to reopen this version." : "当前浏览器无法离线启动，请联网打开。"}</p>}
      {feedback && <div role="status" className="pwa-settings-row">{feedback}</div>}
      {latest && latest.version !== selection.version && <div className="pwa-settings-row">{switchButton(channel, latest.version)}</div>}
      {alternative && <div className="pwa-settings-row">{switchButton(other, alternative.version)}</div>}
      {catalog && <MacDownloads catalog={catalog} host={selection.host} channel={channel} version={selection.version} en={en} />}
      {versions.some(row => row.version !== selection.version) && <div className="pwa-settings-row"><Button variant="subtle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{en ? "Other versions" : "其他版本"}</Button></div>}
      {expanded && catalog && versions.filter(row => row.version !== selection.version).map(row => <div className="pwa-settings-row" key={row.version}>
        <Stack gap="xs" w="100%" miw={0} align="start">
          {row !== latest ? switchButton(channel, row.version) : null}
          <MacDownloads catalog={catalog} channel={channel} host={row.host} version={row.version} en={en} />
        </Stack>
      </div>)}
    </div>
    <p className="pwa-settings-section-description pwa-settings-footnote">{en ? "Updates are optional. Verify the ZIP checksum, then open install.command on your Mac. Installing stops the Host and may interrupt tasks." : "应用只提示更新。请在 Mac 上核对下载摘要，解压后打开 install.command。安装会停止 Host，可能中断任务。"}</p>
  </section>;
}

function MacDownloads({ catalog, channel, host, version, en }: { catalog: ReleaseCatalog; channel: ReleaseChannel; host: number; version: string; en: boolean }) {
  const entry = catalog.downloads.find(item => item.host === host && item.channel === channel);
  // 所选版本可能已退出目录；不能把后来重新发布的同构建号安装包算作该版本的下载。
  if (!entry || compareProductVersions(entry.version, version) > 0) {
    return <div className="pwa-settings-row">{en ? "This download is no longer available." : "此版本的安装包已下架。"}</div>;
  }
  return <div className="pwa-settings-row" data-release-download-version={version}><Stack gap="xs" w="100%" miw={0}>
    <strong>Mac Host · {version} · #{host}</strong>
    <Text component="small" style={{ overflowWrap: "anywhere" }}>GitHub Releases · {releaseTag(entry.version)}</Text>
    {(["arm64", "x64"] as const).map(arch => <div key={arch}>
      <Button component="a" variant="default" mih="var(--pwa-hit-target)" maw="100%" h="auto"
        styles={{ label: { whiteSpace: "normal", overflowWrap: "anywhere" } }}
        href={downloadUrl(RELEASE_REPO, entry, arch)} referrerPolicy="no-referrer">
        {arch === "arm64" ? (en ? "Apple Silicon" : "Apple 芯片") : "Intel"} · {entry[arch].bytes.toLocaleString(en ? "en-US" : "zh-CN")} B
      </Button>
      <Text component="div" mt="xs" ff="var(--pwa-font-mono)" fz="var(--pwa-text-meta)"
        style={{ overflowWrap: "anywhere", userSelect: "text" }}>SHA-256: {entry[arch].sha256}</Text>
    </div>)}
  </Stack></div>;
}
