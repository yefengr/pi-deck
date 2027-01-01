import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button, Stack } from "@mantine/core";
import { compareProductVersions, type ReleaseCatalog, type ReleaseChannel } from "@pi-air/protocol/release";
import { useI18n } from "@/lib/i18n";
import { useAppUpdateGuard } from "@/lib/pwa/update-guard";
import { APP_UPDATE_BLOCKED, APP_UPDATE_RETRY } from "./worker-update-protocol";
import { installNote, macDownloads } from "./mac-downloads";
import type { ReleaseRuntime } from "./runtime";

const names = { preview: "Preview", stable: "Stable" };

export function ReleasePanel({ runtime }: { runtime: ReleaseRuntime }) {
  const { locale, t } = useI18n();
  const en = locale === "en";
  const guard = useAppUpdateGuard();
  const handingOff = useSyncExternalStore(guard.subscribe, guard.isHandingOff, guard.isHandingOff);
  const selecting = useRef(false);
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
    if (selecting.current || guard.isHandingOff()) return;
    if (!runtime.guardedSelect) return setFeedback(t.pwaNotice.updateRetry);
    if (!guard.isSafe()) return setFeedback(t.pwaNotice.updateBlocked);
    const label = `${names[destination]} ${version}`;
    if (!window.confirm(en ? `Switch to ${label} and reload? Close other Pi Air tabs first. Your Mac won't be updated.` :
      `切换到 ${label} 并重新加载？请先关闭其他 Pi Air 页面。Mac 上的 Host 不会自动更新。`)) return;
    selecting.current = true;
    setPending(true);
    setFeedback(en ? "Verifying resources…" : "正在校验资源…");
    try { await runtime.select(destination, version, guard); } catch (error) {
      selecting.current = false;
      setPending(false);
      const code = error instanceof Error ? error.message : "";
      setFeedback(code === APP_UPDATE_BLOCKED ? t.pwaNotice.updateBlocked : code === APP_UPDATE_RETRY ? t.pwaNotice.updateRetry :
        (en ? "Couldn't switch. Close other Pi Air tabs, check the network and available storage, then retry." : "切换失败。请关闭其他 Pi Air 页面，检查网络和可用空间后重试。"));
    }
  };
  const switchButton = (target: ReleaseChannel, version: string) => <Button variant="default" disabled={pending || handingOff} data-switch-version={version} onClick={() => void select(target, version)}>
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
      {catalog && <div className="pwa-settings-row"><MacDownloads catalog={catalog} host={selection.host} channel={channel} version={selection.version} en={en} /></div>}
      {versions.some(row => row.version !== selection.version) && <div className="pwa-settings-row"><Button variant="subtle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{en ? "Other versions" : "其他版本"}</Button></div>}
      {expanded && catalog && versions.filter(row => row.version !== selection.version).map(row => <div className="pwa-settings-row" key={row.version}>
        <Stack gap="xs" w="100%" miw={0} align="start">
          {row !== latest ? switchButton(channel, row.version) : null}
          <MacDownloads catalog={catalog} channel={channel} host={row.host} version={row.version} en={en} />
        </Stack>
      </div>)}
    </div>
    <p className="pwa-settings-section-description pwa-settings-footnote">{installNote(en)}</p>
  </section>;
}

function MacDownloads({ catalog, channel, host, version, en }: { catalog: ReleaseCatalog; channel: ReleaseChannel; host: number; version: string; en: boolean }) {
  const links = macDownloads(catalog, channel, host, version, en);
  if (!links.length) return <div>{en ? "This download is no longer available." : "此版本的安装包已下架。"}</div>;
  return <Stack gap={0} w="100%" miw={0} data-release-download-version={version}>
    {links.map(({ href, label }) => <a key={href} href={href} referrerPolicy="no-referrer"
      style={{ display: "flex", alignItems: "center", minHeight: "var(--pwa-hit-target)", paddingBlock: "var(--pwa-space-2xs)",
        overflowWrap: "anywhere", color: "var(--pwa-accent)", textDecoration: "underline" }}>{label}</a>)}
  </Stack>;
}
