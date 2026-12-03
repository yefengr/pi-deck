// 只接受 HTTP(S) 代理端点；不把配置原文放进异常。
export function parseHttpProxyUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/.test(value.trim())) return undefined;
  const url = URL.parse(value.trim());
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname ||
      url.pathname !== '/' || url.search || url.hash) return undefined;
  try {
    // 代理认证在网络层按 URL 百分号编码解码；在这里先拒绝坏编码。
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
  } catch { return undefined; }
  return url;
}
