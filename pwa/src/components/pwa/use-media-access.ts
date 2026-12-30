import { useState } from "react";
import { resolveMediaAccess, type MediaGrant, type MediaProof } from "@/lib/pwa/media-access";

type Cache = { key: string | null; grant: MediaGrant | null; revoked: MediaGrant | null; reset?: object };

/** 只记住当前工作区最后一次已接管的来源，不为回到其他会话保留授权。 */
export function useMediaAccess(key: string | null, proof: MediaProof | null, invalid: boolean, placement?: string) {
  const [cache, updateCache] = useState<Cache>({ key: null, grant: null, revoked: null });
  const stale = cache.revoked?.key === key && cache.revoked?.proof.source === proof?.source;
  const { access, grant, reset } = resolveMediaAccess(cache.grant, key, stale ? null : proof, invalid, placement);
  if (cache.key !== key || cache.grant?.proof !== grant?.proof) {
    const revoked = reset && !grant ? cache.grant : grant || cache.key !== key ? null : cache.revoked;
    updateCache({ key, grant, revoked, reset: reset ? {} : cache.key === key ? cache.reset : undefined });
  }
  return { access, grant, reset: cache.reset };
}
