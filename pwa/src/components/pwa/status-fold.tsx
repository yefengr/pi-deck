import type { ReactNode } from "react";
import "./timeline-row.css";

/** 复用时间线的折叠动效，但不冻结或卸载内容，收起时仍接收当前分组的额度告警。 */
export function StatusFold({ open, id, children }: { open: boolean; id?: string; children: ReactNode }) {
  return <div id={id} className="pwa-collapse" data-open={open ? "" : undefined} inert={!open}>
    <div className="pwa-collapse-inner">{children}</div>
  </div>;
}
