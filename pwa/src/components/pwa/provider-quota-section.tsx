import { ActionIcon } from "@mantine/core";
import { RefreshCw } from "lucide-react";
import { memo, useId, useLayoutEffect, useMemo, type ReactNode } from "react";
import type { ProviderQuota, QuotaFailureReason } from "@pi-deck/protocol/control";
import { useI18n, type Locale } from "@/lib/i18n";
import { useProviderQuota, type ProviderQuotaSource } from "./provider-quota";
import { StatusFold } from "./status-fold";
import "./provider-quota.css";

const lowQuotaPercent = 20;
const labels = {
  en: {
    heading: "Provider quotas", refresh: "Refresh quotas", retry: "Retry quotas", pending: "Checking quotas…", failed: "Query failed",
    codex: "Codex subscription", reset: "Resets", percentLeft: (percent: string) => `${percent} left`, balance: "Wallet balance", remaining: "Available", used: "Used",
    compactHeading: "Quotas", compactReset: (time: ReactNode) => <>Resets {time}</>,
    lowWindow: (period: string, percent: string) => `${period}: ${percent} left`, windowSeparator: "; ", summaryFailed: "Quota query failed",
    periods: { "5h": "5 hours", day: "Daily", week: "Weekly", month: "Monthly", total: "Total" },
  },
  "zh-CN": {
    heading: "供应商额度", refresh: "刷新额度", retry: "重试额度", pending: "正在查询…", failed: "查询失败",
    codex: "Codex 订阅", reset: "重置：", percentLeft: (percent: string) => `剩余 ${percent}`, balance: "钱包余额", remaining: "可用额度", used: "已用",
    compactHeading: "额度", compactReset: (time: ReactNode) => <>{time} 重置</>,
    lowWindow: (period: string, percent: string) => `${period}剩余 ${percent}`, windowSeparator: "；", summaryFailed: "额度查询失败",
    periods: { "5h": "5 小时", day: "每日", week: "每周", month: "每月", total: "总额" },
  },
};
type QuotaLabels = typeof labels.en;
const failureLabels: Record<Locale, Record<QuotaFailureReason, string>> = {
  en: {
    connection_failed: "Connection failed", timeout: "Query timed out", reauthorize: "Reauthorization required",
    invalid_key: "Invalid API key", forbidden: "Access denied", rate_limited: "Rate limited",
    unavailable: "Service unavailable", invalid_data: "Invalid quota data", query_failed: "Query failed",
  },
  "zh-CN": {
    connection_failed: "连接失败", timeout: "查询超时", reauthorize: "需要重新授权",
    invalid_key: "密钥无效", forbidden: "无访问权限", rate_limited: "查询过于频繁",
    unavailable: "服务暂不可用", invalid_data: "额度数据异常", query_failed: "查询失败",
  },
};
const windowUnits = [[604_800, "week"], [86_400, "day"], [3_600, "hour"], [60, "minute"], [1, "second"]] as const;

function compactDateTime(locale: Locale) {
  const options: Intl.DateTimeFormatOptions = {
    month: locale === "en" ? "short" : "numeric", day: "numeric",
    hour: locale === "en" ? "numeric" : "2-digit", minute: "2-digit",
  };
  const currentYear = new Intl.DateTimeFormat(locale, options);
  const otherYear = new Intl.DateTimeFormat(locale, { ...options, year: "numeric" });
  return (timestamp: number) => (new Date(timestamp).getFullYear() === new Date().getFullYear() ? currentYear : otherYear).format(timestamp);
}

function quotaFormat(locale: Locale, dateTime: (timestamp: number) => string) {
  const number = new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumSignificantDigits: 15 });
  return {
    amount: (value: number, currency?: string) => `${number.format(value)}${currency ? ` ${currency}` : ""}`,
    percentage: (value: number) => percent.format(value / 100),
    window: (seconds: number) => {
      const periods = labels[locale].periods;
      if (seconds === 5 * 3_600) return periods["5h"];
      if (seconds === 86_400) return periods.day;
      if (seconds === 604_800) return periods.week;
      const [size, unit] = windowUnits.find(([size]) => seconds % size === 0) ?? windowUnits[4];
      return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).format(seconds / size);
    },
    failed: (reason: QuotaFailureReason) => failureLabels[locale][reason],
    dateTime,
  };
}

type QuotaFormat = ReturnType<typeof quotaFormat>;

function QuotaItem({ entry, copy, mobile, format: { amount, percentage, window, failed, dateTime } }: { entry: ProviderQuota; copy: QuotaLabels; mobile: boolean; format: QuotaFormat }) {
  const value = entry.value;
  let summary: ReactNode;
  let detail: ReactNode;
  switch (value.kind) {
    case "pending":
      summary = <span className="pwa-provider-quota-pending" role="status">{copy.pending}</span>;
      break;
    case "failed":
      summary = <span data-tone="error">{failed(value.reason)}</span>;
      break;
    case "codex": {
      summary = value.plan ? `${mobile ? copy.codex : "Codex"} · ${value.plan}` : copy.codex;
      detail = value.windows.map(({ windowSeconds, remainingPercent, resetAt }, index) => {
        const date = resetAt === undefined ? undefined : new Date(resetAt);
        const time = date && Number.isFinite(date.getTime()) ? <time dateTime={date.toISOString()}>{dateTime(date.getTime())}</time> : null;
        return <div className="pwa-provider-quota-window" key={`${windowSeconds}-${index}`}>
          <div className="pwa-provider-quota-pair"><span>{window(windowSeconds)}</span><strong>{copy.percentLeft(percentage(remainingPercent))}</strong></div>
          <div className="pwa-provider-quota-meter" aria-hidden="true" data-low={remainingPercent < lowQuotaPercent || undefined}><span style={{ width: `${remainingPercent}%` }} /></div>
          {time ? <div className="pwa-provider-quota-detail">{mobile ? <>{copy.reset} {time}</> : copy.compactReset(time)}</div> : null}
        </div>;
      });
      break;
    }
    case "deepseek": {
      const [first, ...others] = value.balances;
      if (!others.length && first) summary = amount(first.balance, first.currency);
      else detail = value.balances.map(({ currency, balance }, index) => <div className="pwa-provider-quota-pair pwa-provider-quota-detail" key={`${currency}-${index}`}><span>{currency}</span><strong>{amount(balance)}</strong></div>);
      break;
    }
    case "sub2api":
      summary = value.balance === undefined ? undefined : <><span className="pwa-sr-only">{copy.balance} </span>{amount(value.balance, value.currency)}</>;
      detail = <>
        {value.plan ? <div className="pwa-provider-quota-detail">{value.plan}</div> : null}
        {value.remaining !== undefined ? <div className="pwa-provider-quota-pair pwa-provider-quota-detail"><span>{copy.remaining}</span><strong>{amount(value.remaining, value.currency)}</strong></div> : null}
        {value.limits?.map(({ period, used, total }, index) => <div className="pwa-provider-quota-pair pwa-provider-quota-detail" key={`${period}-${index}`}><span>{copy.periods[period]} · {copy.used}</span><strong>{amount(used)} / {amount(total, value.currency)}</strong></div>)}
      </>;
      break;
  }
  return <li className="pwa-provider-quota-item">
    <div className="pwa-provider-quota-pair pwa-provider-quota-summary"><span>{entry.name}</span>{summary !== undefined ? <span>{summary}</span> : null}</div>
    {detail}
  </li>;
}

function quotaAlert(entry: ProviderQuota | undefined, copy: QuotaLabels, format: QuotaFormat) {
  if (!entry) return null;
  const { name, value } = entry;
  if (value.kind === "failed") return <li key={entry.id} data-tone="error">{name} · {format.failed(value.reason)}</li>;
  if (value.kind !== "codex") return null;
  const low = value.windows.filter(({ remainingPercent }) => remainingPercent < lowQuotaPercent)
    .map(({ windowSeconds, remainingPercent }) => copy.lowWindow(format.window(windowSeconds), format.percentage(remainingPercent)));
  return low.length ? <li key={entry.id} data-tone="warning">{name} · {low.join(copy.windowSeparator)}</li> : null;
}

export const ProviderQuotaSection = memo(function ProviderQuotaSection({ groupId, subscribe, active, mobile, collapsed = false, onFillingChange }: {
  groupId: string;
  subscribe: ProviderQuotaSource["subscribe"];
  active: boolean;
  mobile: boolean;
  collapsed?: boolean;
  onFillingChange?: (filling: boolean) => void;
}) {
  const { locale, format } = useI18n();
  const titleId = useId();
  const copy = labels[locale];
  const { rows, initial, pending, error, refresh } = useProviderQuota(groupId, subscribe, active);
  const display = useMemo(() => quotaFormat(locale, mobile ? format.dateTime : compactDateTime(locale)), [locale, mobile, format.dateTime]);
  const folded = !mobile && collapsed;
  const filling = active && !folded && !error && (initial || (rows !== undefined && Array.from(rows.values()).some((row) => !row || row.entry.value.kind === "pending")));
  useLayoutEffect(() => { onFillingChange?.(filling); }, [onFillingChange, filling]);
  useLayoutEffect(() => () => { onFillingChange?.(false); }, [onFillingChange]);
  if (rows?.size === 0 || (!initial && !rows && !error)) return null;
  const canRefresh = active && !folded && !pending && (Boolean(rows?.size) || error === "subscription");
  const actionLabel = error === "subscription" ? copy.retry : copy.refresh;
  const section = <section className={`pwa-provider-quota ${mobile ? "pwa-session-status-section" : "pwa-provider-quota-desktop"}`} aria-labelledby={mobile ? titleId : undefined} aria-label={mobile ? undefined : copy.heading}>
    <div className="pwa-provider-quota-head">
      <h3 id={mobile ? titleId : undefined}>{mobile ? copy.heading : copy.compactHeading}</h3>
      <ActionIcon className="pwa-icon-button pwa-provider-quota-refresh" type="button" aria-label={actionLabel} title={actionLabel} aria-disabled={!canRefresh} data-disabled={!canRefresh || undefined} onClick={() => { if (canRefresh) refresh(); }}>
        <RefreshCw size={20} className={pending ? "pwa-spin" : undefined} aria-hidden="true" />
      </ActionIcon>
    </div>
    {rows ? <ul className={`pwa-provider-quota-list${mobile ? " pwa-session-status-group" : ""}`} role="list">
      {Array.from(rows, ([id, row]) => row ? <QuotaItem key={id} entry={row.entry} copy={copy} mobile={mobile} format={display} />
        : <li key={id} className="pwa-provider-quota-item pwa-provider-quota-pending" role="listitem"><span role="status">{copy.pending}</span></li>)}
    </ul> : null}
    {initial || error ? <p className="pwa-session-status-note" role="status" data-tone={error ? "error" : undefined}>{error ? copy.failed : copy.pending}</p> : null}
  </section>;
  if (mobile) return section;
  const alerts = Array.from(rows?.values() ?? [], (row) => quotaAlert(row?.entry, copy, display)).filter((alert) => alert !== null);
  return <>
    <StatusFold open={!folded}>{section}</StatusFold>
    <StatusFold open={folded && (alerts.length > 0 || Boolean(error))}>
      {alerts.length || error ? <ul className="pwa-provider-quota-alerts" role="list">
        {alerts}
        {error ? <li data-tone="error">{copy.summaryFailed}</li> : null}
      </ul> : null}
    </StatusFold>
  </>;
});
