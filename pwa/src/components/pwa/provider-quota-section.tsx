import { ActionIcon } from "@mantine/core";
import { RefreshCw } from "lucide-react";
import { memo, useId, type ReactNode } from "react";
import type { ProviderQuota } from "@pi-deck/protocol/control";
import { useI18n, type Locale } from "@/lib/i18n";
import { useProviderQuota, type ProviderQuotaSource } from "./provider-quota";
import "./provider-quota.css";

const lowQuotaPercent = 20;
const labels = {
  en: {
    heading: "Provider quotas", refresh: "Refresh quotas", pending: "Checking quotas…", failed: "Query failed",
    codex: "Codex subscription", reset: "Resets", percentLeft: (percent: string) => `${percent} left`, balance: "Wallet balance", remaining: "Available", used: "Used",
    periods: { "5h": "5 hours", day: "Daily", week: "Weekly", month: "Monthly", total: "Total" },
  },
  "zh-CN": {
    heading: "供应商额度", refresh: "刷新额度", pending: "正在查询…", failed: "查询失败",
    codex: "Codex 订阅", reset: "重置：", percentLeft: (percent: string) => `剩余 ${percent}`, balance: "钱包余额", remaining: "可用额度", used: "已用",
    periods: { "5h": "5 小时", day: "每日", week: "每周", month: "每月", total: "总额" },
  },
};
type QuotaLabels = typeof labels.en;

function quotaFormat(locale: Locale, dateTime: (timestamp: number) => string) {
  const number = new Intl.NumberFormat(locale, { maximumSignificantDigits: 15 });
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumSignificantDigits: 15 });
  return {
    amount: (value: number, currency?: string) => `${number.format(value)}${currency ? ` ${currency}` : ""}`,
    percentage: (value: number) => percent.format(value / 100),
    dateTime,
  };
}

function QuotaItem({ entry, copy, format: { amount, percentage, dateTime } }: { entry: ProviderQuota; copy: QuotaLabels; format: ReturnType<typeof quotaFormat> }) {
  const value = entry.value;
  let summary: ReactNode;
  let detail: ReactNode;
  switch (value.kind) {
    case "failed":
      summary = <span data-tone="error">{copy.failed}</span>;
      break;
    case "codex": {
      summary = copy.codex;
      detail = value.windows.map(({ period, remainingPercent, resetAt }, index) => {
        const date = resetAt === undefined ? undefined : new Date(resetAt);
        return <div className="pwa-provider-quota-window" key={`${period}-${index}`}>
          <div className="pwa-provider-quota-pair"><span>{copy.periods[period]}</span><strong>{copy.percentLeft(percentage(remainingPercent))}</strong></div>
          <div className="pwa-provider-quota-meter" aria-hidden="true" data-low={remainingPercent < lowQuotaPercent || undefined}><span style={{ width: `${remainingPercent}%` }} /></div>
          {date && Number.isFinite(date.getTime()) ? <div className="pwa-provider-quota-detail">{copy.reset} <time dateTime={date.toISOString()}>{dateTime(date.getTime())}</time></div> : null}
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

export const ProviderQuotaSection = memo(function ProviderQuotaSection({ groupId, read, active, mobile }: { groupId: string; read: ProviderQuotaSource["read"]; active: boolean; mobile: boolean }) {
  const { locale, format } = useI18n();
  const titleId = useId();
  const copy = labels[locale];
  const { result, pending, refresh } = useProviderQuota(groupId, read, active);
  if (result?.length === 0 || (!pending && result === undefined)) return null;
  const canRefresh = active && !pending;
  const display = quotaFormat(locale, format.dateTime);
  return <section className={`pwa-provider-quota ${mobile ? "pwa-session-status-section" : "pwa-session-status-block"}`} aria-labelledby={titleId}>
    <div className="pwa-provider-quota-head">
      <h3 id={titleId}>{copy.heading}</h3>
      <ActionIcon className="pwa-icon-button pwa-provider-quota-refresh" type="button" aria-label={copy.refresh} title={copy.refresh} aria-disabled={!canRefresh} data-disabled={!canRefresh || undefined} onClick={() => { if (canRefresh) refresh(); }}>
        <RefreshCw size={20} className={pending ? "pwa-spin" : undefined} aria-hidden="true" />
      </ActionIcon>
    </div>
    {result?.length ? <ul className={`pwa-provider-quota-list${mobile ? " pwa-session-status-group" : ""}`} role="list">
      {result.map((entry) => <QuotaItem key={entry.id} entry={entry} copy={copy} format={display} />)}
    </ul> : null}
    {pending || result === null ? <p className="pwa-session-status-note" role="status" data-tone={pending ? undefined : "error"}>{pending ? copy.pending : copy.failed}</p> : null}
  </section>;
});
