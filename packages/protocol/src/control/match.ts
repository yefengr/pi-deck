import type { ControlResponse } from "./schema.js";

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
