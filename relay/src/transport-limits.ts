import type { Lane } from "./transport.js";

export type Budget = { readonly bytes: number; readonly frames: number };

export const KEY_SEPARATOR = "\u0000";
export const DEFAULT_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_BUFFERED_BYTES = 64 * 1024 * 1024;
export const DEFAULT_CREDIT_TIMEOUT_MS = 15_000;

// 系统帧（challenge、route_ack、心跳回包）没有 delivery 票据，不能被大流占满缓冲而回不去；
// 路由写只能用上限减去保留量的部分，send() 可以用满额。上限被配置裁小时保留量同步收窄。
export const SYSTEM_RESERVE_BYTES = 512 * 1024;
export const SYSTEM_RESERVE_RATIO = 4;
export const CONTROL_RESERVE_BYTES = 512 * 1024;

/** 每连接：control 512 KiB / 64、pairing 128 KiB / 32、normal、bulk 各 8 MiB / 128。 */
export const CONNECTION_BUDGETS: Record<Lane, Budget> = {
  control: { bytes: 512 * 1024, frames: 64 },
  pairing: { bytes: 128 * 1024, frames: 32 },
  normal: { bytes: 8 * 1024 * 1024, frames: 128 },
  bulk: { bytes: 8 * 1024 * 1024, frames: 128 },
};
/** 设备级 control 1 MiB / 128、pairing 256 KiB / 64；会话额度按 endpoint 单独计算。 */
export const DEVICE_BUDGETS: Record<"control" | "pairing", Budget> = {
  control: { bytes: 1024 * 1024, frames: 128 },
  pairing: { bytes: 256 * 1024, frames: 64 },
};
/** 全局 control 8 MiB / 1024、pairing 2 MiB / 512。 */
export const GLOBAL_BUDGETS: Record<"control" | "pairing", Budget> = {
  control: { bytes: 8 * 1024 * 1024, frames: 1024 },
  pairing: { bytes: 2 * 1024 * 1024, frames: 512 },
};
/** normal/bulk 每个 endpoint 4 MiB / 32。 */
export const ENDPOINT_LANE_BUDGET: Budget = { bytes: 4 * 1024 * 1024, frames: 32 };
/** 设备内每个会话 32 MiB / 512。 */
export const DEVICE_SESSION_BUDGET: Budget = { bytes: 32 * 1024 * 1024, frames: 512 };
/** 全局每个会话 48 MiB / 4096。 */
export const GLOBAL_SESSION_BUDGET: Budget = { bytes: 48 * 1024 * 1024, frames: 4096 };

// 调度轮配额 control:normal:bulk:pairing = 4:2:1:1；空 lane 直接跳过，不占其它 lane 的机会。
