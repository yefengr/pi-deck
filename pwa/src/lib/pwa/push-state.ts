import type { NotificationBinding, NotificationPayload } from "@pi-air/protocol/control";
import { PUSH_STORE, pushDatabase, requestValue, transact } from "./push-idb";
import { CLICK_TTL_MS, pushTarget, targetPayload, validHandle, type PushTarget } from "./push-message";
import { pushRelease, readPushWorkspace, samePushRelease, type PushRelease, type PushWorkspace } from "./push-workspace";

export type PushPreference = { ownerId: string; enabled: boolean; epoch: string };
export type PushPair = { ownerId: string; deviceId: string; pairedAt: string };
export type BindingProof = {
  bindingId: string;
  pairingId: string;
  keyId: string;
  version: number;
  fingerprint: string;
};
export type PendingPut = BindingProof & { mutationId: string };
export type LocalBinding = PushPair & {
  scopeId: string;
  confirmed?: BindingProof & { release: PushRelease; epoch: string };
  pending?: PendingPut;
  dirty?: string;
  suspended?: boolean;
};
type ClickEntry = { handle: string; scopeId: string; clickedAt: number; ownerId: string; pairedAt: string; epoch: string; release: PushRelease; target: PushTarget };
export type PushData = { preference?: PushPreference; bindings: LocalBinding[]; forgotten: PushPair[]; clicks: ClickEntry[] };
const STATE_KEY = "notifications";
const MAX_CLICKS = 32;

function empty(): PushData { return { bindings: [], forgotten: [], clicks: [] }; }

export async function readPushData<T>(inspect: (data: PushData) => T): Promise<T> {
  const db = await pushDatabase();
  try {
    return await transact(db, [PUSH_STORE], "readonly", async tx => inspect(await requestValue(tx.objectStore(PUSH_STORE).get(STATE_KEY)) ?? empty()));
  } finally { db.close(); }
}

export async function changePushData<T>(edit: (data: PushData) => T): Promise<T> {
  const db = await pushDatabase();
  try {
    return await transact(db, [PUSH_STORE], "readwrite", async tx => {
      const store = tx.objectStore(PUSH_STORE);
      const data: PushData = await requestValue(store.get(STATE_KEY)) ?? empty();
      const result = edit(data);
      await requestValue(store.put(data, STATE_KEY));
      return result;
    });
  } finally { db.close(); }
}

export function samePushPair(left: PushPair, right: PushPair): boolean {
  return left.ownerId === right.ownerId && left.deviceId === right.deviceId && left.pairedAt === right.pairedAt;
}

export function findBinding(data: PushData, target: PushPair): LocalBinding | undefined {
  return data.bindings.find(row => samePushPair(row, target));
}

export function pairIsCurrent(workspace: PushWorkspace | null, pair: PushPair): boolean {
  return !!workspace && workspace.ownerId === pair.ownerId && workspace.devices.get(pair.deviceId) === pair.pairedAt;
}

export function bindingMatches(proof: BindingProof | undefined, remote: NotificationBinding): proof is BindingProof {
  return !!proof && remote.binding_id === proof.bindingId && remote.pairing_id === proof.pairingId
    && remote.key_id === proof.keyId && remote.version === proof.version;
}

function displayBinding(data: PushData, scopeId: string, payload: PushTarget, workspace: PushWorkspace | null): LocalBinding | undefined {
  if (!workspace || !validHandle(scopeId) || data.preference?.enabled !== true || workspace.ownerId !== data.preference.ownerId) return;
  const row = data.bindings.find(item => item.scopeId === scopeId && item.deviceId === payload.device_id);
  const proof = row?.confirmed;
  if (!row || !proof || row.dirty || row.suspended || !pairIsCurrent(workspace, row) || data.forgotten.some(pair => samePushPair(pair, row))
    || proof.epoch !== data.preference.epoch || !samePushRelease(proof.release, pushRelease(workspace.selection))
    || proof.bindingId !== payload.binding_id || proof.pairingId !== payload.pairing_id) return;
  return row;
}

export async function canDisplayPush(scopeId: string, payload: PushTarget): Promise<boolean> {
  const workspace = await readPushWorkspace(payload.device_id);
  return readPushData(data => !!displayBinding(data, scopeId, payload, workspace));
}

const fresh = (time: number, now: number) => Number.isSafeInteger(time) && time <= now && now - time < CLICK_TTL_MS;

export async function savePushClick(scopeId: string, target: PushTarget, clickedAt: number): Promise<string | null> {
  const payload = targetPayload(target);
  if (!payload) return null;
  const workspace = await readPushWorkspace(payload.device_id);
  return changePushData(data => {
    const row = displayBinding(data, scopeId, payload, workspace);
    if (!row?.confirmed || !fresh(clickedAt, Date.now())) return null;
    const handle = crypto.randomUUID();
    data.clicks = data.clicks.filter(click => fresh(click.clickedAt, Date.now())).slice(-(MAX_CLICKS - 1));
    data.clicks.push({ handle, scopeId, clickedAt, ownerId: row.ownerId, pairedAt: row.pairedAt, release: row.confirmed.release,
      epoch: row.confirmed.epoch, target: pushTarget(payload) });
    return handle;
  });
}

export async function claimPushClick(handle: string, pageMatches: (workspace: PushWorkspace) => boolean, expectedScope?: string): Promise<{
  payload: NotificationPayload; clickedAt: number; ownerId: string; pairedAt: string;
} | null> {
  if (!validHandle(handle)) return null;
  const click = await changePushData(data => {
    const entry = data.clicks.find(item => item.handle === handle);
    if (!entry || (expectedScope !== undefined && expectedScope !== entry.scopeId)) return;
    data.clicks = data.clicks.filter(item => item.handle !== handle);
    return entry;
  });
  if (!click || !fresh(click.clickedAt, Date.now())) return null;
  const payload = targetPayload(click.target);
  if (!payload) return null;
  const workspace = await readPushWorkspace(payload.device_id);
  if (!workspace || !pageMatches(workspace) || !samePushRelease(click.release, pushRelease(workspace.selection))) return null;
  return readPushData(data => {
    const binding = displayBinding(data, click.scopeId, payload, workspace);
    if (!binding || binding.ownerId !== click.ownerId || binding.pairedAt !== click.pairedAt || data.preference?.epoch !== click.epoch
      || !fresh(click.clickedAt, Date.now())) return null;
    return { payload, clickedAt: click.clickedAt, ownerId: click.ownerId, pairedAt: click.pairedAt };
  });
}

export async function markSubscriptionChanged(scopeId: string): Promise<void> {
  if (!validHandle(scopeId)) return;
  await changePushData(data => {
    const row = data.bindings.find(item => item.scopeId === scopeId);
    if (row) row.dirty = crypto.randomUUID();
  });
}
