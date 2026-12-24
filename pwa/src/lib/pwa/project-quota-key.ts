const PROJECT_QUOTA_PREFIX = 'project-quota:';

/** 每段独立编码，末尾分隔符隔离相似的设备、配对和项目。 */
export function projectQuotaPrefix(deviceId?: string, pairedAt?: string, projectId?: string): string {
  let prefix = PROJECT_QUOTA_PREFIX;
  for (const part of [deviceId, pairedAt, projectId]) {
    if (part === undefined) break;
    prefix += `${encodeURIComponent(part)}:`;
  }
  return prefix;
}
