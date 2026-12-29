declare module 'web-push' {
  export function generateVAPIDKeys(): { publicKey: string; privateKey: string };

  export function generateRequestDetails(
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
    payload: string | Buffer,
    options: {
      vapidDetails: { subject: string; publicKey: string; privateKey: string };
      TTL: number;
      contentEncoding: 'aes128gcm';
    },
  ): { endpoint: string; method: 'POST'; headers: Record<string, string | number>; body: Buffer | null };
}
