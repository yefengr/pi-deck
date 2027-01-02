import { afterEach, describe, expect, it, vi } from "vitest";
import { MEDIA_REQUEST } from "../../release/media-range";
import { claimMedia, NativePlayback } from "./native-playback";

const ORIGIN = "https://app.invalid";
const BLOCK = 256 * 1024;

class Media extends EventTarget {
  src = "";
  preload = "auto";
  paused = true;
  readyState = 0;
  currentTime = 0;
  seeking = false;
  error: { code: number } | null = null;
  pause = vi.fn(() => {
    if (this.paused) return;
    this.paused = true;
    this.emit("pause");
  });
  play = vi.fn(async () => { this.latePlay(); });
  load = vi.fn();
  removeAttribute = vi.fn(() => { this.src = ""; });
  emit(type: string) { this.dispatchEvent(new Event(type)); }
  latePlay() {
    this.paused = false;
    this.emit("play");
  }
  userPlay() {
    const event = new Event("pointerdown");
    Object.defineProperty(event, "isTrusted", { value: true });
    this.dispatchEvent(event);
    this.latePlay();
  }
  node() { return this as unknown as HTMLMediaElement; }
}

function setup() {
  const controller = {} as ServiceWorker;
  const workers = Object.assign(new EventTarget(), { controller });
  vi.stubGlobal("navigator", { serviceWorker: workers });
  vi.stubGlobal("location", { origin: ORIGIN });
  const reader = {
    size: 32 * BLOCK, mime: "video/mp4", valid: () => true,
    read: vi.fn(async (_offset: number, length: number, signal: AbortSignal) => {
      signal.throwIfAborted();
      return new Uint8Array(length);
    }),
  };
  const error = vi.fn();
  const source = new NativePlayback(controller, reader, error);
  const media = new Media();
  function stream(url = media.src) {
    const port = { postMessage: vi.fn(), close: vi.fn(), onmessage: undefined as undefined | ((message: { data: unknown }) => void) };
    const event = new Event("message");
    Object.assign(event, {
      source: controller, origin: ORIGIN, data: { type: MEDIA_REQUEST, handle: url.split("/").at(-1), destination: "video" },
      ports: [port],
    });
    workers.dispatchEvent(event);
    return { port, pull: (offset: number) => port.onmessage?.({ data: { type: "pull", offset, length: BLOCK } }) };
  }
  return { source, reader, workers, media, error, stream };
}

const tick = () => Promise.resolve();

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("共享原生媒体播放", () => {
  it("暂停挡住已挂起的 pull；暂停拖动最多补 1 MiB，继续才补拉", async () => {
    const { source, reader, media, stream } = setup();
    source.attach(media.node());
    await tick();
    const tail = stream();
    tail.pull(0);
    await tick();
    media.pause();
    tail.pull(BLOCK);
    expect(reader.read).toHaveBeenCalledTimes(1);
    media.currentTime = 100;
    media.emit("seeking");
    for (let index = 2; index <= 5; index++) {
      await tick();
      tail.pull(index * BLOCK);
    }
    expect(reader.read).toHaveBeenCalledTimes(5);
    media.userPlay();
    expect(reader.read).toHaveBeenCalledTimes(6);
    source.dispose();
  });

  it("长暂停终止在途旧响应，显式续播拿新 URL，metadata 后还原位置", async () => {
    vi.useFakeTimers();
    const { source, reader, media, stream, error } = setup();
    let finish!: (bytes: Uint8Array<ArrayBuffer>) => void;
    reader.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    source.attach(media.node());
    await tick();
    const old = stream();
    old.pull(0);
    const signal = reader.read.mock.calls[0][2];
    media.currentTime = 86;
    media.pause();
    vi.advanceTimersByTime(120_000);
    expect(signal.aborted).toBe(true);
    expect(old.port.postMessage.mock.calls.at(-1)).toEqual([null]);
    expect(media.src).toBe(source.url);
    finish(new Uint8Array(BLOCK));
    await tick();
    expect(old.port.postMessage).toHaveBeenCalledTimes(2);
    media.userPlay();
    expect(media.src).not.toBe(source.url);
    expect(media.paused).toBe(true);
    expect(media.play).toHaveBeenCalledTimes(1);
    media.currentTime = 0;
    media.readyState = 1;
    media.emit("loadedmetadata");
    expect(media.currentTime).toBe(86);
    expect(media.play).toHaveBeenCalledTimes(2);
    expect(error).not.toHaveBeenCalled();
    source.dispose();
  });

  it("流丢失后重建源但不抢播；重复网络错误或控制器换代终止", async () => {
    const { source, media, workers, error } = setup();
    source.attach(media.node());
    await tick();
    media.currentTime = 40;
    media.error = { code: 2 };
    media.emit("error");
    expect(media.src).not.toBe(source.url);
    expect(media.play).toHaveBeenCalledTimes(1);
    expect(media.paused).toBe(true);
    expect(error).not.toHaveBeenCalled();
    media.emit("error");
    workers.controller = {} as ServiceWorker;
    workers.dispatchEvent(new Event("controllerchange"));
    source.dispose();
    expect(error).toHaveBeenCalledTimes(1);
    expect(media.src).toBe("");
  });

  it("控制器换代清除原生源和读取；StrictMode 同轮只主动播放一次", async () => {
    const { source, media, workers, error, stream, reader } = setup();
    const detach = source.attach(media.node());
    detach();
    const detachAgain = source.attach(media.node());
    await tick();
    expect(media.play).toHaveBeenCalledTimes(1);
    const port = stream();
    port.pull(0);
    const signal = reader.read.mock.calls[0][2];
    workers.controller = {} as ServiceWorker;
    workers.dispatchEvent(new Event("controllerchange"));
    expect(signal.aborted).toBe(true);
    expect(error).toHaveBeenCalledTimes(1);
    expect(media.src).toBe("");
    detachAgain();
  });

  it("与本地 Blob 播放共享最近意图，旧 play 和迟到 metadata 不抢回", async () => {
    vi.useFakeTimers();
    const { source, media } = setup();
    source.attach(media.node());
    await tick();
    media.pause();
    vi.advanceTimersByTime(120_000);
    media.userPlay();
    const local = new Media();
    const release = claimMedia(local.node());
    local.latePlay();
    media.readyState = 1;
    media.emit("loadedmetadata");
    expect(media.play).toHaveBeenCalledTimes(1);
    media.latePlay();
    expect(media.paused).toBe(true);
    expect(local.paused).toBe(false);
    media.userPlay();
    expect(media.paused).toBe(false);
    expect(local.paused).toBe(true);
    release();
    source.dispose();
  });

  it("自动播放手势拒绝保留原生控件，并允许后来从控件播放", async () => {
    const { source, media, error } = setup();
    media.play.mockRejectedValueOnce(new DOMException("Gesture required", "NotAllowedError"));
    source.attach(media.node());
    await tick();
    await tick();
    expect(error).not.toHaveBeenCalled();
    expect(media.src).toBe(source.url);
    media.userPlay();
    expect(media.paused).toBe(false);
    source.dispose();
  });
});
