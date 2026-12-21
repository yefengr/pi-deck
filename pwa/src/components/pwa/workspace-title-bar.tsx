import type { ReactNode } from "react";
import { ActionIcon, UnstyledButton } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { CHAT_STATUS_DRAWER_QUERY, MOBILE_LAYOUT_QUERY } from "@/lib/ui/viewport-queries";
import { TextAlignStart, ChartPie } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useNavigationFocusRing } from "./use-navigation-focus-ring";
import { WorkspaceSessionMenu } from "./session-navigation";
import type { SessionLocation } from "./session-location";

export type WorkspaceTitleBarProps = {
  /** 当前会话名；移动端导航入口在没有会话时显示电脑名或「导航」。 */
  title: string;
  /** 桌面标题区是否显示会话名；没有打开会话时只保留状态与操作。 */
  showTitle: boolean;
  /** 保留完整描述，工作树在可视行内分段让位。 */
  prefix?: string | SessionLocation | null;
  status?: ReactNode;
  statusLabel?: string;
  sessionAction?: { kind: "stop" | "resume"; run: () => void; disabled?: boolean };
  chatMode?: boolean;
  /** 移动端菜单图标右上角的后台完成提醒圆点。 */
  navigationNotice?: boolean;
  navigationExpanded: boolean;
  onOpenNavigation: (origin: HTMLButtonElement) => void;
  onOpenStatus?: () => void;
  showStatusEntry?: boolean;
  statusPercent?: string;
  statusExpanded?: boolean;
};

/**
 * 会话标题区：桌面首行与品牌行和右侧操作居中对齐，会话名下方是项目名一行；
 * 移动端菜单图标与会话名共同构成导航入口，会话优先模式下也显示项目行。
 */
export function WorkspaceTitleBar({ title, showTitle, prefix, status, statusLabel, sessionAction, chatMode = false, navigationNotice = false, navigationExpanded, onOpenNavigation, onOpenStatus, showStatusEntry, statusPercent, statusExpanded = false }: WorkspaceTitleBarProps) {
  const { t } = useI18n();
  // 正式工作区根据卡片状态决定是否显示；独立演示仍沿用原断点。
  const fallbackStatusEntry = useMediaQuery(chatMode ? CHAT_STATUS_DRAWER_QUERY : MOBILE_LAYOUT_QUERY);
  // 入口自身的输入方式标记：已知普通触摸关闭后不残留焦点圆圈，其余输入仍走原生 :focus-visible。
  const navigationFocusRef = useNavigationFocusRing<HTMLButtonElement>();
  const description = typeof prefix === "string" ? prefix : prefix?.description;
  const location = typeof prefix === "string" ? prefix : prefix?.content;
  return <header className="pwa-topbar pwa-title-bar">
    <UnstyledButton
      ref={navigationFocusRef}
      className="pwa-session-trigger"
      onClick={(event) => onOpenNavigation(event.currentTarget)}
      aria-label={t.navigation.open}
      aria-description={chatMode && showTitle ? description : undefined}
      aria-haspopup="dialog"
      aria-expanded={navigationExpanded}
      title={(!chatMode || showTitle) && title ? title : undefined}
    >
      <span className="pwa-session-trigger-icon" aria-hidden="true"><TextAlignStart size={20} />{navigationNotice ? <span className="pwa-notice-dot" /> : null}</span>
      {!chatMode || showTitle ? <span className="pwa-session-trigger-copy">
        <span className="pwa-session-trigger-title">{title}</span>
        {chatMode ? <span className="pwa-chat-mobile-meta">
          {description ? <span className="pwa-title-bar-project" title={description}>{location}</span> : null}
          {statusLabel ? <span className="pwa-chat-title-status" title={statusLabel}>{statusLabel}</span> : null}
        </span> : null}
      </span> : null}
    </UnstyledButton>
    <div className="pwa-title-bar-heading">
      {showTitle ? <>
        {statusLabel ? <div className="pwa-chat-title-line"><h1 className="pwa-title-bar-name" tabIndex={-1} title={title}>{title}</h1><span className="pwa-chat-title-status" title={statusLabel}>{statusLabel}</span></div> : <h1 className="pwa-title-bar-name" tabIndex={-1} title={title}>{title}</h1>}
        {description ? <div className="pwa-title-bar-project" title={description}>{location}</div> : null}
      </> : null}
    </div>
    <div className="pwa-title-bar-actions">
      {status}
      {sessionAction ? <WorkspaceSessionMenu actions={[sessionAction]} className="pwa-chat-top-menu" /> : null}
      {(showStatusEntry ?? fallbackStatusEntry) && onOpenStatus ? <ActionIcon type="button" className="pwa-session-status-trigger" onClick={onOpenStatus} aria-label={t.sessionStatus.title} aria-description={statusPercent ? `${t.sessionStatus.occupied} ${statusPercent}` : undefined} aria-haspopup="dialog" aria-expanded={statusExpanded} data-context-percent={statusPercent ? "" : undefined}><ChartPie size={20} aria-hidden="true" />{statusPercent ? <span>{statusPercent}</span> : null}</ActionIcon> : null}
    </div>
  </header>;
}
