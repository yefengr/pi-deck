/** 明确从业务 settings 表清除，不动 Relay、通知开关或其他终端设置。 */
export function completionReadIntentPrefix(deviceId?: string): string {
  return deviceId === undefined ? "completion-read:" : `completion-read:${encodeURIComponent(deviceId)}:`;
}
