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
  if (frame.type === "file_error") return frame.transfer_id === undefined
    || ("transfer_id" in input && frame.transfer_id === input.transfer_id);
  switch (input.type) {
    case "file_open":
      return frame.type === "file_opened" && "publication_id" in frame && frame.publication_id === input.publication_id;
    case "file_attachment_open":
      return frame.type === "file_opened" && "attachment_id" in frame && frame.attachment_id === input.attachment_id;
    case "file_reference_open":
      return frame.type === "file_opened" && "reference" in frame && frame.reference.event_id === input.reference.event_id
        && frame.reference.block_index === input.reference.block_index && frame.reference.offset === input.reference.offset;
    case "file_read":
      return frame.type === "file_chunk" && frame.transfer_id === input.transfer_id && frame.offset === input.offset;
    case "file_close":
      return frame.type === "file_closed" && frame.transfer_id === input.transfer_id;
  }
}
