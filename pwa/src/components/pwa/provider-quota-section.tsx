import { ActionIcon } from "@mantine/core";
import { RefreshCw } from "lucide-react";
import { memo, useLayoutEffect, useMemo, type ReactNode } from "react";
import type { ProviderQuota, QuotaFailureReason } from "@pi-deck/protocol/control";
import { useI18n, type Locale } from "@/lib/i18n";
import type { QuotaRow } from "@/lib/pwa/display-snapshot";
import type { ProviderQuotaView } from "./provider-quota";
import { StatusFold } from "./status-fold";
import { StatusName } from "./status-name";
import "./provider-quota.css";

const lowQuotaPercent = 20;
const labels = {
  en: {
    heading: "Provider quotas", refresh: "Refresh quotas", retry: "Retry quotas", pending: "Checking quotas…", failed: "Query failed",
    codex: "Codex subscription", percentLeft: (percent: string) => `${percent} left`, balance: "Wallet balance", remaining: "Available", used: "Used",
    compactHeading: "Quotas", compactReset: (time: ReactNode) => <>Resets {time}</>,
    lowWindow: (period: string, percent: string) => `${period}: ${percent} left`, windowSeparator: "; ", summaryFailed: "Quota query failed",
    periods: { "5h": "5 hours", day: "Daily", week: "Weekly", month: "Monthly", total: "Total" },
  },
  "zh-CN": {
    heading: "供应商额度", refresh: "刷新额度", retry: "重试额度", pending: "正在查询…", failed: "查询失败",
    codex: "Codex 订阅", percentLeft: (percent: string) => `剩余 ${percent}`, balance: "钱包余额", remaining: "可用额度", used: "已用",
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

const QuotaItem = memo(function QuotaItem({ entry, failure, copy, format: { amount, percentage, window, failed, dateTime } }: { entry: ProviderQuota; failure?: QuotaFailureReason; copy: QuotaLabels; format: QuotaFormat }) {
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
      summary = value.plan ? `Codex · ${value.plan}` : copy.codex;
      detail = value.windows.map(({ windowSeconds, remainingPercent, resetAt }, index) => {
        const date = resetAt === undefined ? undefined : new Date(resetAt);
        const time = date && Number.isFinite(date.getTime()) ? <time dateTime={date.toISOString()}>{dateTime(date.getTime())}</time> : null;
        return <div className="pwa-provider-quota-window" key={`${windowSeconds}-${index}`}>
          <div className="pwa-provider-quota-pair"><span>{window(windowSeconds)}</span><strong>{copy.percentLeft(percentage(remainingPercent))}</strong></div>
          <div className="pwa-provider-quota-meter" aria-hidden="true" data-low={remainingPercent < lowQuotaPercent || undefined}><span style={{ width: `${remainingPercent}%` }} /></div>
          {time ? <div className="pwa-provider-quota-detail">{copy.compactReset(time)}</div> : null}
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
    <div className="pwa-provider-quota-pair pwa-provider-quota-summary" data-kind={value.kind}>
      <StatusName value={entry.name} />{summary !== undefined ? <span>{summary}</span> : null}
    </div>
    {detail}
    {failure && value.kind !== "failed" ? <div className="pwa-provider-quota-detail" data-tone="error">{failed(failure)}</div> : null}
  </li>;
});

function quotaAlerts({ id, entry, failure }: QuotaRow, copy: QuotaLabels, format: QuotaFormat) {
  const reason = entry?.value.kind === "failed" ? entry.value.reason : failure;
  const alerts: ReactNode[] = [];
  if (reason) alerts.push(<li key={`error-${id}`} className="pwa-provider-quota-alert" data-tone="error">
    {entry ? <StatusName value={entry.name} /> : null}<span>{entry ? " · " : ""}{format.failed(reason)}</span>
  </li>);
  if (entry?.value.kind !== "codex") return alerts;
  const { name, value } = entry;
  const low = value.windows.filter(({ remainingPercent }) => remainingPercent < lowQuotaPercent)
    .map(({ windowSeconds, remainingPercent }) => copy.lowWindow(format.window(windowSeconds), format.percentage(remainingPercent)));
  if (low.length) alerts.push(<li key={`low-${id}`} className="pwa-provider-quota-alert" data-tone="warning">
    <StatusName value={name} /><span> · {low.join(copy.windowSeparator)}</span>
  </li>);
  return alerts;
}

export const ProviderQuotaSection = memo(function ProviderQuotaSection({ quota, active, collapsed = false, disclosureId, children, onFillingChange }: {
  quota: ProviderQuotaView;
  active: boolean;
  collapsed?: boolean;
  disclosureId?: string;
  children?: ReactNode;
  onFillingChange?: (filling: boolean) => void;
}) {
  const { locale } = useI18n();
  const copy = labels[locale];
  const { rows, initial, pending, error, refresh } = quota;
  const display = useMemo(() => quotaFormat(locale, compactDateTime(locale)), [locale]);
  const filling = active && !collapsed && quota.filling;
  useLayoutEffect(() => { onFillingChange?.(filling); }, [onFillingChange, filling]);
  useLayoutEffect(() => () => { onFillingChange?.(false); }, [onFillingChange]);
  const showQuota = rows.length > 0 || initial || error;
  const canRefresh = quota.active && active && !collapsed && !pending && error !== "transport" && (rows.length > 0 || error === "subscription");
  const failureText = error === "transport" ? display.failed("connection_failed") : copy.failed;
  const actionLabel = error === "subscription" ? copy.retry : copy.refresh;
  const section = showQuota ? <section className="pwa-provider-quota" aria-label={copy.heading}>
    <h4 className="pwa-provider-quota-head">{copy.compactHeading}</h4>
    <ActionIcon className="pwa-icon-button pwa-provider-quota-refresh" type="button" aria-label={actionLabel} aria-disabled={!canRefresh} data-disabled={!canRefresh || undefined} onClick={() => { if (canRefresh) refresh(); }}>
      <RefreshCw size={16} className={active && pending ? "pwa-spin" : undefined} aria-hidden="true" />
    </ActionIcon>
    {rows.length ? <ul className="pwa-provider-quota-list" role="list">
      {rows.map(({ id, entry, failure }) => entry ? <QuotaItem key={id} entry={entry} failure={failure} copy={copy} format={display} />
        : <li key={id} className="pwa-provider-quota-item pwa-provider-quota-pending" role="listitem"><span className="pwa-provider-quota-summary" role="status" data-tone={failure ? "error" : undefined}>{failure ? display.failed(failure) : copy.pending}</span></li>)}
    </ul> : null}
    {(initial && !rows.length) || error ? <p className="pwa-provider-quota-message pwa-provider-quota-pending" role="status" data-tone={error ? "error" : undefined}>{error ? failureText : copy.pending}</p> : null}
  </section> : null;
  const alerts = rows.flatMap(row => quotaAlerts(row, copy, display));
  return <>
    <StatusFold id={disclosureId} open={!collapsed}>{children}{section}</StatusFold>
    <StatusFold open={collapsed && (alerts.length > 0 || Boolean(error))}>
      {alerts.length || error ? <ul className="pwa-provider-quota-alerts" role="list">
        {alerts}
        {error ? <li data-tone="error">{error === "transport" ? failureText : copy.summaryFailed}</li> : null}
      </ul> : null}
    </StatusFold>
  </>;
});
