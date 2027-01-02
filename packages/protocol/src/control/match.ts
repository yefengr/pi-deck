import type { ControlRequest, ControlResponse } from "./schema.js";

/**
 * Routing fields that settle a control response. All four are part of the
 * binding: device identity, host control generation, page channel and request.
 */
export type ControlBinding = {
  device_id: string;
  control_runtime_id: string;
  channel_id: string;
  request_id: string;
};

/**
 * Returns true only when every binding component matches and the response
 * itself addresses the actual channel and request.
 *
 * `expected` is the pending request recorded by the page. `actual` must be
 * built from the received relay projection plus the decoded response:
 * `device_id` and `control_runtime_id` come from the route; `channel_id` and
 * `request_id` come from `target_channel_id` and `in_reply_to`. Passing the
 * response fields as the actual binding therefore checks both hops.
 */
export function matchesControlResponse(
  expected: ControlBinding,
  actual: ControlBinding,
  response: ControlResponse,
): boolean {
  return (
    expected.device_id === actual.device_id &&
    expected.control_runtime_id === actual.control_runtime_id &&
    expected.channel_id === actual.channel_id &&
    expected.request_id === actual.request_id &&
    response.target_channel_id === actual.channel_id &&
    response.in_reply_to === actual.request_id
  );
}

/** 必须与外层路由匹配一起使用；核对通知回包的类型和请求资源。 */
export function matchesNotificationResponse(request: ControlRequest, response: ControlResponse): boolean {
  if (response.in_reply_to !== request.request_id || response.target_channel_id !== request.channel_id) return false;
  switch (request.type) {
    case "notification_binding": {
      if (response.type !== "notification_binding_result") return false;
      if (response.status === "error" || request.operation.kind === "get") return true;
      const operation = request.operation;
      return response.result.pairing_id === operation.pairing_id && (operation.kind === "put"
        ? response.result.binding_id === operation.binding_id && response.result.key_id === operation.key_id
        : response.result.binding_id === undefined);
    }
    case "page_activity":
      return response.type === "page_activity_result" && (response.status === "error" || request.pairing_id === undefined
        || response.result.pairing_id === request.pairing_id);
    case "completion_list": {
      if (response.type !== "completion_list_result") return false;
      const ids = request.slot_ids;
      return response.status === "error" || ids === undefined || (response.result.next_cursor === undefined
        && response.result.items.every((item) => ids.includes(item.slot_id)));
    }
    case "completion_read":
      return response.type === "completion_read_result" && (response.status === "error"
        // 过期读回执可返回同会话当前记录，所以不能强制匹配旧 result_id 或修订。
        || (response.result.items.length <= 1 && response.result.next_cursor === undefined
          && response.result.items.every((item) => item.slot_id === request.slot_id && item.session_id === request.session_id)));
    default:
      return false;
  }
}

/** 必须与外层路由匹配一起使用；成功回包还须核对内层请求与资源。 */
export function matchesSessionResourceResponse(
  request: Extract<ControlRequest, { type: "session_resource" }>,
  response: Extract<ControlResponse, { type: "session_resource_result" }>,
): boolean {
  if (response.in_reply_to !== request.request_id || response.target_channel_id !== request.channel_id) return false;
  if (response.status === "error") return true;
  const { slot_id, session_id, frame } = response.result;
  if (slot_id !== request.slot_id || session_id !== request.session_id) return false;
  const input = request.frame;
  if (input.type === "tool_details_open" || input.type === "tool_details_close") return frame === undefined;
  if (!frame || frame.in_reply_to !== input.id || frame.target_channel_id !== input.channel_id) return false;
  if (input.type === "ping") return frame.type === "pong";
  if (!("session_id" in frame) || frame.session_id !== input.session_id) return false;
  if (frame.type === "file_error") return frame.transfer_id === ("transfer_id" in input ? input.transfer_id : undefined);
  if (input.type === "file_digest") return frame.type === "file_digest_result" && frame.transfer_id === input.transfer_id;
  if (input.type === "file_close") return frame.type === "file_closed" && frame.transfer_id === input.transfer_id;
  if (frame.type !== "file_opened" || (input.resume_anchor !== undefined && frame.resume_anchor !== input.resume_anchor)) return false;
  switch (input.type) {
    case "file_open":
      return "publication_id" in frame && frame.publication_id === input.publication_id;
    case "file_attachment_open":
      return "attachment_id" in frame && frame.attachment_id === input.attachment_id;
    case "file_reference_open":
      return "reference" in frame && frame.reference.event_id === input.reference.event_id
        && frame.reference.block_index === input.reference.block_index && frame.reference.offset === input.reference.offset;
  }
}
