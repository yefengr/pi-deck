import { afterEach, expect, test, vi } from 'vitest';
import { sweepTemporaryFiles, temporaryFile } from './file-storage';
import { DRAFT_STORAGE_KEY, watchDraftIdentityRemoval } from './draft-storage';

const directory = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('pi-air-transfers', { create: true });
async function names() {
  const files = [];
  for await (const key of (await directory()).keys()) files.push(key);
  return files;
}
const hash = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const abc = () => new TextEncoder().encode('abc');

afterEach(async () => {
  vi.restoreAllMocks();
  localStorage.removeItem(DRAFT_STORAGE_KEY);
  await sweepTemporaryFiles();
});

test('a frozen page observes missed device removal before queued storage events, exactly once', () => {
  const listener = vi.fn();
  const stop = watchDraftIdentityRemoval(listener);
  try {
    const removed = JSON.stringify({ '': { devices: { A: Date.now() } } });
    localStorage.setItem(DRAFT_STORAGE_KEY, removed);
    document.dispatchEvent(new Event('resume'));
    expect(listener.mock.calls).toEqual([['A']]);
    window.dispatchEvent(new StorageEvent('storage', { key: DRAFT_STORAGE_KEY, newValue: removed }));
    window.dispatchEvent(new Event('pageshow'));
    expect(listener).toHaveBeenCalledOnce();
    localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify({ '': { clearedAt: Date.now() + 1 } }));
    window.dispatchEvent(new Event('pageshow'));
    expect(listener.mock.calls).toEqual([['A'], []]);
  } finally { stop(); }
});

test.each(['cancel', 'wrong digest', 'out of order'] as const)('temporary file releases its lock on %s without deleting another result', async mode => {
  await sweepTemporaryFiles();
  const held = await temporaryFile(3, new AbortController().signal);
  try {
    await held.write(0, abc());
    const saved = await held.verify(hash);
    const before = await names();
    expect(before).toHaveLength(1);
    const abort = new AbortController();
    const pending = await temporaryFile(3, abort.signal);
    expect(await names()).toHaveLength(2);
    if (mode === 'cancel') {
      abort.abort();
      await pending.release();
      await expect(pending.write(0, abc())).rejects.toThrow();
    } else if (mode === 'wrong digest') {
      await pending.write(0, abc());
      await expect(pending.verify('0'.repeat(64))).rejects.toThrow();
    } else await expect(pending.write(1, new Uint8Array([1]))).rejects.toThrow();
    await sweepTemporaryFiles();
    expect(await names()).toEqual(before);
    expect(await (await fetch(saved.url)).text()).toBe('abc');
  } finally { await held.release(); }
  expect(await names()).toHaveLength(0);
});

test('quota failure rejects before creating a file or evicting the existing result', async () => {
  const original = await temporaryFile(3, new AbortController().signal);
  try {
    await original.write(0, abc());
    const result = await original.verify(hash);
    const before = await names();
    vi.spyOn(navigator.storage, 'estimate').mockResolvedValue({ quota: 10, usage: 8 });
    await expect(temporaryFile(3, new AbortController().signal)).rejects.toMatchObject({ name: 'QuotaExceededError' });
    expect(await names()).toEqual(before);
    expect(await result.file.text()).toBe('abc');
  } finally { await original.release(); }
});
