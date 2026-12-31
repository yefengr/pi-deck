import { parseHttpProxyUrl } from '../proxy-url.js';

type HttpDispatcher = {
  applyHttpProxySettings(value: string | undefined): void;
  configureHttpDispatcher(timeoutMs: number): void;
};

export async function configureSdkHttp(httpProxy: string | undefined, timeoutMs: number): Promise<void> {
  if (httpProxy?.trim() && !parseHttpProxyUrl(httpProxy)) throw new Error('invalid Pi httpProxy');
  // 嵌入式 SDK 不运行 Pi CLI；通过锁定入口复用原生补缺和分发器，不在会话启动前加载 SDK。
  const sdkEntry = import.meta.resolve('@earendil-works/pi-coding-agent');
  const { applyHttpProxySettings, configureHttpDispatcher } = await import(
    new URL('./core/http-dispatcher.js', sdkEntry).href
  ) as HttpDispatcher;
  applyHttpProxySettings(httpProxy);
  configureHttpDispatcher(timeoutMs);
}
