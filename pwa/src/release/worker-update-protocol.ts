export const APP_WORKER_CAPABILITIES = "PI_AIR_SW_CAPABILITIES_V1";
export const APP_WORKER_PREPARE = "PI_AIR_SW_PREPARE_V1";
export const APP_WORKER_ACTIVATE = "PI_AIR_SW_ACTIVATE_V1";
export const APP_WORKER_RESPONSE_MS = 1_500;
export const APP_WORKER_ACTIVATION_MS = 5_000;
export const APP_WORKER_TICKET_MS = 5_000;
export const APP_UPDATE_BLOCKED = "pi_air_update_blocked";
export const APP_UPDATE_RETRY = "pi_air_update_retry";

export type AppUpdateSafety = {
  isSafe: () => boolean;
  begin: () => (() => void) | null;
  isHandingOff: () => boolean;
  requireReopen: () => void;
};
