import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type Ref, type RefObject } from "react";
import { Button, Radio, Switch, TextInput, UnstyledButton } from "@mantine/core";
import { Check, ChevronLeft, ChevronRight, Download, Globe, Monitor, Moon, RefreshCw, RotateCcw, Smartphone, Sun, Trash2 } from "lucide-react";
import { usePwaAppearance, type PwaAppearance } from "@/components/pwa/pwa-appearance";
import { usePwaTextSize } from "@/components/pwa/use-pwa-text-size";
import { setLanguagePreference, useI18n, type LanguagePreference } from "@/lib/i18n";
import { DEFAULT_TEXT_SIZE_PREFERENCE, type PwaTextSizePreference } from "@/lib/ui/text-size";
import { ViewportDiagnosticsSettings } from "./viewport-diagnostics-settings";
import { CopyButton } from "@/components/pwa/copy-button";
import { InstallSteps, useInstallCopy, usePwaInstall, type InstallOffer } from "@/components/pwa/pwa-install";
import { shortcutLabel, useEnterSends } from "@/lib/pwa/keyboard-shortcuts";
import { useSessionStatusCardPreference } from "@/lib/pwa/session-status-card-preference";
import { refreshPwaApp, useAppUpdateGuard } from "@/lib/pwa/update-guard";
import type { ConnectionViewState } from "@/components/pwa/workspace-view";
import { pwaMotionShiftDisabled } from "./use-pwa-motion";
import { version as developmentVersion } from "../../../package.json";
import { releaseRuntime } from "@/release/runtime";
import { ReleasePanel } from "@/release/release-panel";
import { customRelay } from "@/release/route";
import type { usePushNotifications } from "@/lib/pwa/use-push-notifications";
import { NotificationSettings } from "./notification-settings";

export type SettingsPagePreferences = {
  appearance?: PwaAppearance;
  setAppearance?: (value: PwaAppearance) => void;
  language: LanguagePreference;
  setLanguage: (value: LanguagePreference) => void;
  enterSends: boolean;
  setEnterSends: (value: boolean) => void;
  showSessionStatusCard: boolean;
  setShowSessionStatusCard: (value: boolean) => void;
  textSize: PwaTextSizePreference;
  setTextSize: (value: PwaTextSizePreference) => void;
  /** 浏览器能读到系统文字大小时才提供「跟随系统」；否则该偏好按标准档显示。 */
  textSizeFollowsSystem?: boolean;
};

type SettingsPageProps = {
  issues?: string[];
  hostBuild?: number;
  preferences?: SettingsPagePreferences;
  pushNotifications?: ReturnType<typeof usePushNotifications>;
  viewportDiagnostics?: boolean;
  viewportDiagnosticsOnline?: boolean;
  relayUrl: string;
  defaultRelayUrl: string;
  relayVersion: string | null;
  relayStatus: ConnectionViewState;
  extensionVersion: string | null;
  extensionStatus: ConnectionViewState;
  extensionTarget: string | null;
  onSave: (value: string) => Promise<void>;
  onBack: () => void;
  onOpenWorktrees?: () => void;
  worktreesOpen?: boolean;
  /** 返回按钮的可访问名称随来源为「返回导航」或「返回工作区」。 */
  backLabel: string;
  onClearData: () => void;
  onResetSettings?: (reset: () => void) => void;
  onRefreshApp?: () => void | Promise<unknown>;
  onShowShortcuts: (origin: HTMLButtonElement) => void;
  titleRef?: Ref<HTMLHeadingElement>;
};

/**
 * 独立设置页：不保留工作区侧栏，内容最大宽 640，分区间距 32；各分区为 iOS 式分组列表（标题、分组、说明）。
 * 设置主页共用 sticky 顶栏；宽容器在卡片左侧提供分区目录，工作树子页仍沿用原有布局。
 */
export function SettingsPage({ preferences, ...props }: SettingsPageProps) {
  return preferences ? <SettingsPageContent {...props} preferences={preferences} /> : <PersistedSettingsPage {...props} />;
}

function PersistedSettingsPage(props: Omit<SettingsPageProps, "preferences">) {
  const { preference } = useI18n();
  const [enterSends, setEnterSends] = useEnterSends();
  const [showSessionStatusCard, setShowSessionStatusCard] = useSessionStatusCardPreference();
  const { preference: textSize, followsSystem, setTextSize } = usePwaTextSize();
  return <SettingsPageContent {...props} preferences={{ language: preference, setLanguage: setLanguagePreference, enterSends, setEnterSends, showSessionStatusCard, setShowSessionStatusCard, textSize, setTextSize, textSizeFollowsSystem: followsSystem }} />;
}

function SettingsPageContent({ preferences, issues, hostBuild, pushNotifications, viewportDiagnostics = false, viewportDiagnosticsOnline = false, relayUrl, defaultRelayUrl, relayVersion, relayStatus, extensionVersion, extensionStatus, extensionTarget, onSave, onBack, onOpenWorktrees, worktreesOpen, backLabel, onClearData, onResetSettings, onRefreshApp, onShowShortcuts, titleRef }: Omit<SettingsPageProps, "preferences"> & { preferences: SettingsPagePreferences }) {
  const pageRef = useRef<HTMLDivElement>(null);
  const [value, setValue] = useState(relayUrl);
  const [saving, setSaving] = useState(false);
  const savePendingRef = useRef(false);
  const persistedAppearance = usePwaAppearance();
  const appearance = preferences.appearance ?? persistedAppearance.appearance;
  const setAppearance = preferences.setAppearance ?? persistedAppearance.setAppearance;
  const { t, locale } = useI18n();
  const updateGuard = useAppUpdateGuard();
  const handingOff = useSyncExternalStore(updateGuard.subscribe, updateGuard.isHandingOff, updateGuard.isHandingOff);
  const refreshPendingRef = useRef(false);
  const [refreshPending, setRefreshPending] = useState(false);
  const [refreshFeedback, setRefreshFeedback] = useState("");
  const refresh = async () => {
    if (refreshPendingRef.current || updateGuard.isHandingOff()) return;
    refreshPendingRef.current = true;
    setRefreshPending(true);
    setRefreshFeedback("");
    let reloading = false;
    try {
      const result = await (onRefreshApp ? onRefreshApp() : refreshPwaApp({ guard: updateGuard }));
      reloading = result === "reload_requested";
      if (result === "blocked") setRefreshFeedback(t.pwaNotice.updateBlocked);
      else if (result === "retry") setRefreshFeedback(t.pwaNotice.updateRetry);
    } catch { setRefreshFeedback(t.pwaNotice.updateRetry); }
    finally {
      if (!reloading) {
        refreshPendingRef.current = false;
        setRefreshPending(false);
      }
    }
  };
  const runtime = releaseRuntime();
  const pwaVersion = runtime ? `${runtime.selection.version} · #${runtime.selection.pwa}` : developmentVersion;
  const [invalid, setInvalid] = useState(false);
  const managed = locale === "en" ? "Automatic" : "自动选择";
  const { enterSends, setEnterSends, showSessionStatusCard, setShowSessionStatusCard, setTextSize, textSizeFollowsSystem = false } = preferences;
  const textSize = preferences.textSize === "system" && !textSizeFollowsSystem ? "standard" : preferences.textSize;
  const s = t.settings;
  const resetSettings = () => {
    setTextSize(DEFAULT_TEXT_SIZE_PREFERENCE);
    preferences.setLanguage("system");
    setEnterSends(true);
    setShowSessionStatusCard(true);
    // 已经跟随系统时不触发无变化的整屏交叉淡化。
    if (appearance !== "system") setAppearance("system");
  };
  const versionRow = (version: string | null, status: ConnectionViewState) => {
    if (status === "online" && version !== null) return { text: version, isVersion: true };
    if (status === "online") return { text: s.versionUnavailable };
    if (status === "connecting" || status === "retrying") return { text: s.gettingVersion };
    return { text: s.notConnected };
  };
  const relay = versionRow(relayVersion, relayStatus);
  const extension = extensionTarget ? versionRow(extensionVersion, extensionStatus) : { text: s.noOnlinePi };
  const versionInfo = `PWA: ${pwaVersion}\nRelay: ${relay.text}\n${s.extension}: ${extension.text}`;
  const save = async () => {
    if (savePendingRef.current) return;
    savePendingRef.current = true;
    setSaving(true);
    try {
      const next = runtime ? customRelay(value, defaultRelayUrl) : value;
      await onSave(next);
      if (runtime) setValue(next);
      setInvalid(false);
    } catch {
      setInvalid(true);
    } finally {
      savePendingRef.current = false;
      setSaving(false);
    }
  };

  return <div ref={pageRef} className="pwa-settings-page pwa-settings-home" hidden={worktreesOpen}>
    <header className="pwa-settings-header">
      <div className="pwa-settings-header-inner">
        <Button className="pwa-settings-back" variant="transparent" type="button" onClick={onBack} aria-label={backLabel} title={backLabel} leftSection={<ChevronLeft size={16} aria-hidden="true" />}>
          <span className="pwa-settings-back-label">{backLabel}</span>
        </Button>
        <h1 id={worktreesOpen ? undefined : "pwa-settings-title"} className="pwa-settings-title" ref={titleRef} tabIndex={-1}>{s.title}</h1>
      </div>
    </header>
    <div className="pwa-settings-layout">
      <SettingsSections pageRef={pageRef} label={s.title} />
      <div className="pwa-settings-inner">
      <InstallSettingsSection />
      <section className="pwa-settings-section" aria-labelledby="pwa-appearance-heading">
        <h2 id="pwa-appearance-heading" className="pwa-settings-section-title">{s.appearance}</h2>
        <Radio.Group aria-label={s.appearance} name="pwa-appearance" value={appearance} onChange={(next) => setAppearance(next as PwaAppearance)}>
          <div className="pwa-card pwa-settings-group">
            <SettingsChoice value="system" icon={<Monitor size={20} />} title={s.system} hint={s.systemHint} />
            <SettingsChoice value="light" icon={<Sun size={20} />} title={s.light} hint={s.lightHint} />
            <SettingsChoice value="dark" icon={<Moon size={20} />} title={s.dark} hint={s.darkHint} />
          </div>
        </Radio.Group>
        <p className="pwa-settings-section-description pwa-settings-footnote">{s.appearanceHint}</p>
      </section>
      <section className="pwa-settings-section" aria-labelledby="pwa-text-size-heading">
        <h2 id="pwa-text-size-heading" className="pwa-settings-section-title">{s.textSize}</h2>
        <Radio.Group aria-label={s.textSize} name="pwa-text-size" value={textSize} onChange={(next) => setTextSize(next as PwaTextSizePreference)}>
          <div className="pwa-card pwa-settings-group">
            {textSizeFollowsSystem ? <SettingsChoice value="system" icon={<Smartphone size={20} />} title={s.textSizeSystem} hint={s.textSizeSystemHint} /> : null}
            <SettingsChoice value="standard" icon={<TextSizeGlyph size="standard" />} title={s.textSizeStandard} hint={s.textSizeStandardHint} />
            <SettingsChoice value="large" icon={<TextSizeGlyph size="large" />} title={s.textSizeLarge} hint={s.textSizeLargeHint} />
            <SettingsChoice value="xlarge" icon={<TextSizeGlyph size="xlarge" />} title={s.textSizeXLarge} hint={s.textSizeXLargeHint} />
          </div>
        </Radio.Group>
        <p className="pwa-settings-section-description pwa-settings-footnote">{s.textSizeHint}</p>
      </section>
      <section className="pwa-settings-section" aria-labelledby="pwa-workspace-heading">
        <h2 id="pwa-workspace-heading" className="pwa-settings-section-title">{s.workspace}</h2>
        <div className="pwa-card pwa-settings-group">
          <Switch className="pwa-settings-row pwa-settings-switch" size="md" labelPosition="left" checked={showSessionStatusCard} onChange={(event) => setShowSessionStatusCard(event.currentTarget.checked)} label={s.showSessionStatus} description={s.showSessionStatusHint} />
          {onOpenWorktrees ? <UnstyledButton data-testid="settings-worktrees" className="pwa-settings-row pwa-settings-row-button" type="button" onClick={onOpenWorktrees}>
            <span className="pwa-settings-row-label">{t.workspace.manageWorktrees}</span>
            <ChevronRight className="pwa-settings-row-chevron" size={16} aria-hidden="true" />
          </UnstyledButton> : null}
        </div>
      </section>
      <section className="pwa-settings-section" aria-labelledby="pwa-language-heading">
        <h2 id="pwa-language-heading" className="pwa-settings-section-title">{s.language}</h2>
        <Radio.Group aria-label={s.language} name="pwa-language" value={preferences.language} onChange={(next) => preferences.setLanguage(next as LanguagePreference)}>
          <div className="pwa-card pwa-settings-group">
            <SettingsChoice value="system" icon={<Globe size={20} />} title={s.followBrowser} hint={s.followBrowserHint} />
            <SettingsChoice value="zh" icon={<LanguageGlyph lang="zh-CN">中</LanguageGlyph>} title={s.chinese} hint={s.chineseHint} lang="zh-CN" />
            <SettingsChoice value="en" icon={<LanguageGlyph lang="en">En</LanguageGlyph>} title={s.english} hint={s.englishHint} lang="en" />
          </div>
        </Radio.Group>
        <p className="pwa-settings-section-description pwa-settings-footnote">{s.languageHint}</p>
      </section>
      <section className="pwa-settings-section" aria-labelledby="pwa-keyboard-heading">
        <h2 id="pwa-keyboard-heading" className="pwa-settings-section-title">{s.keyboard}</h2>
        <div className="pwa-card pwa-settings-group">
          <Switch className="pwa-settings-row pwa-settings-switch" size="md" labelPosition="left" checked={enterSends} onChange={(event) => setEnterSends(event.currentTarget.checked)} label={s.enterSends} description={s.enterSendsHint} />
          <UnstyledButton className="pwa-settings-row pwa-settings-row-button" type="button" onClick={(event) => onShowShortcuts(event.currentTarget)} title={`${t.shortcuts.title} (${shortcutLabel("showHelp")})`}>
            <span className="pwa-settings-row-label">{t.shortcuts.title}</span>
            <ChevronRight className="pwa-settings-row-chevron" size={16} aria-hidden="true" />
          </UnstyledButton>
        </div>
        <p className="pwa-settings-section-description pwa-settings-footnote">{s.keyboardHint}</p>
      </section>
      {pushNotifications ? <NotificationSettings status={pushNotifications} /> : null}
      {runtime && <ReleasePanel runtime={runtime} />}
      <section className="pwa-settings-section" aria-labelledby="pwa-connection-heading">
        <h2 id="pwa-connection-heading" className="pwa-settings-section-title">{s.connection}</h2>
        <form className="pwa-card pwa-settings-group pwa-settings-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <TextInput className="pwa-input pwa-field" label={s.relayUrl} value={value} onChange={(event) => setValue(event.target.value)} error={invalid ? (locale === "en" ? "Couldn't save this Relay address." : "无法保存，请检查 Relay 地址。") : undefined} placeholder={runtime ? managed : defaultRelayUrl} spellCheck={false} autoCapitalize="none" autoCorrect="off" inputMode="url" />
          <Button type="submit" loading={saving}>{s.save}</Button>
        </form>
        <p className="pwa-settings-section-description pwa-settings-footnote">{runtime ? (locale === "en" ? "Leave blank to follow the channel. A custom Relay uses a fixed wss:// address." : "留空自动跟随渠道。自定义 Relay 请填写固定的 wss:// 根地址。") : s.relayUrlHint}</p>
        {issues?.map((issue, index) => <p key={index} className="pwa-settings-section-description pwa-settings-footnote">{issue}</p>)}
      </section>
      <section className="pwa-settings-section" aria-labelledby="pwa-browser-data-heading">
        <h2 id="pwa-browser-data-heading" className="pwa-settings-section-title">{s.browserData}</h2>
        <div className="pwa-card pwa-settings-group pwa-settings-group-actions">
          {onResetSettings ? <Button variant="default" className="pwa-settings-reset-button" type="button" leftSection={<RotateCcw size={16} />} onClick={() => onResetSettings(resetSettings)}>{s.resetSettings}</Button> : null}
          <Button variant="outline" type="button" leftSection={<Trash2 size={16} />} onClick={onClearData}>{s.clearData}</Button>
        </div>
        <p className="pwa-settings-section-description pwa-settings-footnote">{s.localOnlyNote}</p>
        {onResetSettings ? <p className="pwa-settings-section-description pwa-settings-footnote">{s.resetSettingsNote}</p> : null}
      </section>
      {viewportDiagnostics ? <ViewportDiagnosticsSettings online={viewportDiagnosticsOnline} /> : null}
      <section className="pwa-settings-section" aria-labelledby="pwa-about-heading">
        <div className="pwa-settings-about-heading">
          <h2 id="pwa-about-heading" className="pwa-settings-section-title">{s.about}</h2>
          <CopyButton text={versionInfo} label={s.copyVersionInfo} />
        </div>
        <div className="pwa-card pwa-settings-group">
          <dl className="pwa-settings-versions">
            <div className="pwa-settings-row"><dt>PWA</dt><dd data-version="pwa" data-version-value>{pwaVersion}</dd></div>
            {runtime && hostBuild !== undefined && <div className="pwa-settings-row"><dt>Host</dt><dd data-version="host" data-version-value>#{hostBuild}</dd></div>}
            <div className="pwa-settings-row"><dt>Relay</dt><dd data-version="relay" data-version-value={relay.isVersion}>{relay.text}</dd></div>
            <div className="pwa-settings-row"><dt>{s.extension}</dt><dd data-version="extension" data-version-value={extension.isVersion}>{extension.text}</dd></div>
          </dl>
          <div className="pwa-settings-group-actions">
            <Button variant="default" type="button" disabled={refreshPending || handingOff} leftSection={<RefreshCw size={16} aria-hidden="true" />} onClick={() => { void refresh(); }}>{refreshPending ? t.pwaNotice.updating : t.navigation.refreshApp}</Button>
          </div>
          {refreshFeedback && <div role="status" className="pwa-settings-row">{refreshFeedback}</div>}
        </div>
        {extensionTarget ? <p className="pwa-settings-section-description pwa-settings-footnote">{s.currentPi(extensionTarget)}</p> : null}
      </section>
      </div>
    </div>
  </div>;
}

type SettingsSection = { id: string; title: string; element: HTMLElement };

/** 目录只读取真实挂载的分区；安装引导、诊断和语言变化都不另维护第二份分区清单。 */
function SettingsSections({ pageRef, label }: { pageRef: RefObject<HTMLDivElement | null>; label: string }) {
  const [sections, setSections] = useState<SettingsSection[]>([]);
  const [active, setActive] = useState("");
  useEffect(() => {
    const page = pageRef.current;
    const content = page?.querySelector<HTMLElement>(".pwa-settings-inner");
    const root = page?.closest<HTMLElement>(".pwa-settings-view");
    const header = page?.querySelector<HTMLElement>(".pwa-settings-header");
    if (!content || !root || !header) return;
    let mounted: SettingsSection[] = [];
    let intersection: IntersectionObserver | undefined;
    const updateActive = () => {
      if (!root.clientHeight || !content.offsetHeight) return;
      const top = root.getBoundingClientRect().top + header.getBoundingClientRect().height;
      const atBottom = root.scrollTop > 0 && root.scrollHeight - root.scrollTop - root.clientHeight <= 1;
      const current = atBottom ? mounted.at(-1) : mounted.findLast(({ element }) => element.getBoundingClientRect().top <= top + 1) ?? mounted[0];
      setActive(current?.id ?? "");
    };
    const observe = () => {
      intersection?.disconnect();
      intersection = new IntersectionObserver(updateActive, { root, rootMargin: `-${header.getBoundingClientRect().height}px 0px 0px 0px` });
      for (const { element } of mounted) intersection.observe(element);
      updateActive();
    };
    const collect = () => {
      mounted = [...content.querySelectorAll<HTMLElement>(".pwa-settings-section[aria-labelledby]")].flatMap(element => {
        const id = element.getAttribute("aria-labelledby")!;
        const title = element.querySelector<HTMLElement>(`[id="${id}"]`)?.textContent?.trim();
        return title ? [{ id, title, element }] : [];
      });
      setSections(previous => previous.length === mounted.length && previous.every((section, index) => section.id === mounted[index].id && section.title === mounted[index].title && section.element === mounted[index].element) ? previous : mounted);
      observe();
    };
    const mutation = new MutationObserver(collect);
    mutation.observe(content, { childList: true, subtree: true, characterData: true });
    const resize = new ResizeObserver(observe);
    resize.observe(content);
    resize.observe(header);
    resize.observe(root);
    root.addEventListener("scroll", updateActive, { passive: true });
    collect();
    return () => { mutation.disconnect(); resize.disconnect(); intersection?.disconnect(); root.removeEventListener("scroll", updateActive); };
  }, [pageRef]);
  const navigate = ({ element }: SettingsSection) => {
    const root = pageRef.current?.closest<HTMLElement>(".pwa-settings-view");
    const header = pageRef.current?.querySelector<HTMLElement>(".pwa-settings-header");
    if (!root || !header) return;
    const top = root.scrollTop + element.getBoundingClientRect().top - root.getBoundingClientRect().top - header.getBoundingClientRect().height;
    root.scrollTo({ top, behavior: pwaMotionShiftDisabled(root) ? "instant" : "smooth" });
  };
  return <nav className="pwa-settings-sections" aria-label={label}>
    {sections.map(section => <button key={section.id} type="button" aria-current={active === section.id ? "location" : undefined} onClick={() => navigate(section)}>{section.title}</button>)}
  </nav>;
}

/** 「应用」分区：只在浏览器标签页中可以安装时出现，安装后整个分区随之消失（ADR-20261106「安装引导」）。 */
function InstallSettingsSection() {
  const { offer, install } = usePwaInstall();
  if (!offer) return null;
  return <InstallSettingsContent offer={offer} onInstall={async () => {
    await install();
    // 安装按钮随分区卸载，焦点交还页面标题，读屏从页首继续。
    document.getElementById("pwa-settings-title")?.focus({ preventScroll: true });
  }} />;
}

function InstallSettingsContent({ offer, onInstall }: { offer: InstallOffer; onInstall: () => Promise<void> }) {
  const n = useI18n().t.install;
  const { title, lead } = useInstallCopy(offer);
  return <section className="pwa-settings-section" aria-labelledby="pwa-install-heading">
    <h2 id="pwa-install-heading" className="pwa-settings-section-title">{n.settingsSection}</h2>
    <div className="pwa-card pwa-settings-group pwa-settings-install">
      <span className="pwa-settings-choice-text"><strong>{title}</strong><small>{lead}</small></span>
      {offer === "prompt"
        ? <Button variant="default" type="button" leftSection={<Download size={16} />} onClick={() => void onInstall()}>{n.install}</Button>
        : <InstallSteps offer={offer} thenPair={false} />}
    </div>
    <p className="pwa-settings-section-description pwa-settings-footnote">{n.settingsHint}</p>
  </section>;
}

/** 分组列表中的单选行：行首为可见的单选圆点，其后为图标与主副文字（DESIGN「设置页」）。 */
function SettingsChoice({ value, icon, title, hint, lang }: { value: string; icon: ReactNode; title: string; hint: string; lang?: string }) {
  return <Radio className="pwa-settings-row pwa-settings-choice" value={value} label={<span className="pwa-settings-choice-copy">
    {icon}
    <span className="pwa-settings-choice-text"><strong lang={lang}>{title}</strong><small>{hint}</small></span>
    <Check className="pwa-settings-choice-check" size={20} aria-hidden="true" />
  </span>} />;
}

/** 语言选项的行首标记：Lucide 没有区分具体语言的图标，用该语言的文字代替，与图标同占 20 × 20。 */
function LanguageGlyph({ lang, children }: { lang: string; children: string }) {
  return <span className="pwa-settings-choice-glyph" lang={lang} aria-hidden="true">{children}</span>;
}

/** 字号选项的行首字母：三档用逐级增大的同一个 A 直接示意大小，与语言选项的文字标记同一做法。 */
function TextSizeGlyph({ size }: { size: "standard" | "large" | "xlarge" }) {
  return <span className="pwa-settings-choice-glyph" data-text-size={size} lang="en" aria-hidden="true">A</span>;
}
