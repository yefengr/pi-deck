const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** 直接回编码原生二进制串以核验填充位；校验缩略图长度不需要再展开成字节数组。 */
export function canonicalBase64ByteLength(value: string): number | null {
  if (!BASE64_PATTERN.test(value)) return null;
  try {
    const binary = atob(value);
    return btoa(binary) === value ? binary.length : null;
  } catch {
    return null;
  }
}
