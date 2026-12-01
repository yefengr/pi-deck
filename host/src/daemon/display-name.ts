import { MAX_DISPLAY_NAME_BYTES } from '@pi-deck/protocol/outer';

export function sanitizeDisplayName(raw: string): string | undefined {
  const sanitized = raw.replace(/[\p{Cc}\p{Cs}\\/]/gu, '').trim();
  let name = '';
  let bytes = 0;
  for (const character of sanitized) {
    bytes += Buffer.byteLength(character);
    if (bytes > MAX_DISPLAY_NAME_BYTES) break;
    name += character;
  }
  return name || undefined;
}
