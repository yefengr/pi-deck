import { STATUS_CODES } from 'node:http';
import { timelineProviderErrorEventSchema } from '@pi-deck/protocol/session';

type Failure = { errorMessage?: string; provider?: string; model?: string };
const fields = timelineProviderErrorEventSchema.shape;
const PHYSICAL_LINE = /^pm-line-[a-f0-9]{64}$/;
const MAX_INPUT_CHARS = 16 * 1024;
const HTTP_PREFIX = /^(?:(?:Azure OpenAI|[\w.-]+) API error \(([45]\d\d)\): |([45]\d\d)(?:: | ))/;

// Pi 的 errorMessage 可以包含完整响应体、请求回显甚至本机异常。只复制已知的原文片段，
// 不用黑名单清洗后放行整串，也不把匹配结果解释为失败原因或据此控制重试。
const safePhrases = new Set([
  ...Object.entries(STATUS_CODES).filter(([code]) => Number(code) >= 400).map(([, text]) => text),
  'Connection error.', 'Connection timed out.', 'Request timed out.', 'fetch failed', 'No response body',
  'Provider finish_reason: content_filter', 'Provider finish_reason: network_error',
  'OpenAI Responses stream ended before a terminal response event', 'Codex stream ended without a stop reason',
  'Request exceeds the model context window (context_length_exceeded)',
  'You exceeded your current quota, please check your plan and billing details.',
  'You exceeded your current quota, please check your plan and billing details. For more information on this error, read the docs: https://platform.openai.com/docs/guides/error-codes/api-errors.',
  '分组线路已被其他会话修改，请重新选择分组。', '分组线路的地址、协议或密钥不一致，已阻止请求。请重新应用分组。',
]);
const safeCodes = new Set([
  'rate_limit_exceeded', 'rate_limit_error', 'insufficient_quota', 'invalid_api_key', 'authentication_error',
  'permission_error', 'permission_denied', 'model_not_found', 'not_found_error', 'context_length_exceeded',
  'invalid_request_error', 'billing_hard_limit_reached', 'usage_limit_reached', 'usage_not_included',
  'overloaded_error', 'server_error', 'api_error', 'service_unavailable', 'upstream_error', 'timeout',
]);

function safeReason(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  if (safePhrases.has(value) || safeCodes.has(value)) return value;
  if (/^You have hit your ChatGPT usage limit(?: \((?:free|plus|pro|team|business|enterprise|edu) plan\))?\.(?: Try again in ~\d{1,6} min\.)?$/.test(value)
    || /^Codex SSE response headers timed out after \d{1,8}ms$/.test(value)
    || /^Server requested \d{1,8}s retry delay \(max: \d{1,8}s\)$/.test(value)) return value;
  // Responses 的流式错误可把自由文本接在错误码之后。只采用确认过的码。
  const code = /^(?:Error Code )?([a-z_]+): /.exec(value)?.[1];
  return code && safeCodes.has(code) ? code : undefined;
}

function responseReason(text: string): string | undefined {
  if (!text.startsWith('{')) return safeReason(text);
  try {
    const body = JSON.parse(text);
    const error = body?.error ?? body;
    return safeReason(error?.message) ?? safeReason(error?.code) ?? safeReason(error?.type);
  } catch {
    // SDK 可能截短响应。不要在残缺 JSON 或堆栈中搜索片段。
    return;
  }
}

function descriptionOf(message: Failure, managed: boolean): string | undefined {
  const raw = message.errorMessage;
  if (typeof raw !== 'string' || !raw || raw.length > MAX_INPUT_CHARS) return;
  let text = raw.trim();
  let status: string | undefined;
  if (managed) {
    // Provider Manager 0.2.0 把能识别的状态码移到线路标签前，其余保留 SDK 的格式。
    const outer = /^([45]\d\d): /.exec(text);
    if (outer) {
      status = outer[1];
      text = text.slice(outer[0].length);
    }
    // PM 已经加上模型、分组和渠道。后两者是用户自由文本，不能从这里转发或反查当前配置。
    const label = `pm/${message.model} · `;
    const boundary = text.indexOf(' · ', label.length);
    if (!text.startsWith(label) || boundary < 0) return;
    text = text.slice(boundary + ' · '.length);
  }
  const prefix = !status && HTTP_PREFIX.exec(text);
  if (prefix) {
    status = prefix[1] ?? prefix[2];
    text = text.slice(prefix[0].length);
  }
  const reason = responseReason(text);
  if (!reason) return;
  return status ? `${status}: ${reason}` : reason;
}

export function providerErrorDetails(message: Failure) {
  const managed = typeof message.provider === 'string' && PHYSICAL_LINE.test(message.provider);
  const provider = fields.provider.safeParse(managed ? 'pm' : message.provider).data;
  const model = fields.model.safeParse(message.model).data;
  const description = descriptionOf(message, managed);
  return {
    ...(description ? { description } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
  };
}
