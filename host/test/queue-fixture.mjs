import assert from 'node:assert/strict';

// 这些场景的短消息可装入一个完整快照；不拿握手或旧快照的空队列证明出队。
export function smallQueueSnapshot(pull, slot, match = () => true) {
  return pull((frame) => frame.type === 'queued_message_state' && frame.session_id === slot.session_id
    && frame.chunk_index === 0 && frame.final && match(frame));
}

export function assertQueueResult(result, request, status) {
  assert.partialDeepStrictEqual(result, {
    type: 'queued_message_result', status, session_id: request.session_id,
    target_channel_id: request.channel_id, in_reply_to: request.id, target_id: request.target_id,
  });
}
