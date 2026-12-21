export const ACTIVE_DEVICE_SETTING = "active_device";
export const ACTIVE_ENDPOINT_SETTING_PREFIX = "active_endpoint:";

/** 导航、阅读书签和已选目标共用会话键；运行代只约束实时操作。 */
export function workspaceSessionKey(deviceId: string, endpointId: string, sessionId = ""): string {
  return `${deviceId}\0${endpointId}\0${sessionId}`;
}

export function activeEndpointSettingKey(deviceId: string): string {
  return `${ACTIVE_ENDPOINT_SETTING_PREFIX}${deviceId}`;
}
