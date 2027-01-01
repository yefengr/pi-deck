import { createMediaSource, type MediaReader } from "./media-source";

const INDEX_BYTES = 1024 * 1024;
// 比 SW 等待 pull 的时限短；停掉旧流，不能指望浏览器稍后补发 Range。
const PAUSED_STREAM_MS = 25_000;
const STALLED_MS = 35_000;
const GESTURE_MS = 1_000;
const HAVE_METADATA = 1;
const MEDIA_ERR_NETWORK = 2;

type Intent = { node: HTMLMediaElement; displaced(): void };
let latest: Intent | undefined;
let intentEpoch = 0;

function enlist(node: HTMLMediaElement, take: boolean, displaced = () => {}) {
  const intent = { node, displaced };
  let gesture: { epoch: number; until: number } | undefined;
  function activate() {
    if (latest === intent) return;
    const previous = latest;
    latest = intent;
    intentEpoch++;
    if (previous && previous.node !== node) {
      previous.node.pause();
      previous.displaced();
    }
  }
  function arm(event: Event) {
    if (event.isTrusted) gesture = { epoch: intentEpoch, until: Date.now() + GESTURE_MS };
  }
  function playing() {
    if (node.paused) return;
    const armed = gesture;
    gesture = undefined;
    if (latest === intent) return;
    // play 本身也可能来自已失效的 play()；被顶掉的元素要有新的本地手势。
    if (armed?.epoch === intentEpoch && armed.until >= Date.now()) activate();
    else node.pause();
  }
  const gestures = ["pointerdown", "keydown", "click"];
  const capture = { capture: true };
  for (const event of gestures) node.addEventListener(event, arm, capture);
  node.addEventListener("play", playing, capture);
  if (take) activate();
  return {
    current: () => latest === intent,
    release() {
      if (latest === intent) latest = undefined;
      for (const event of gestures) node.removeEventListener(event, arm, capture);
      node.removeEventListener("play", playing, capture);
    },
  };
}

/** 交给本地 Blob 播放器：在接受播放意图后、调用 play() 前注册。 */
export function claimMedia(node: HTMLMediaElement): () => void {
  return enlist(node, true).release;
}

type Attachment = {
  node: HTMLMediaElement;
  claim: ReturnType<typeof enlist>;
  detach(): void;
  budget: number;
  autoPending: boolean;
  restartPlaying: boolean;
  restore?: number;
  restoredSeek?: number;
  pauseTimer?: ReturnType<typeof setTimeout>;
  stallTimer?: ReturnType<typeof setTimeout>;
  recovered: boolean;
  lastTime: number;
};

export class NativePlayback {
  readonly url: string;
  private readonly workers = navigator.serviceWorker;
  private source?: ReturnType<typeof createMediaSource>;
  private attachment?: Attachment;
  private detached?: { node: HTMLMediaElement; epoch: number; current: boolean; play: boolean };
  private attachedOnce = false;
  private position = 0;
  private disposed = false;

  constructor(private readonly controller: ServiceWorker, private readonly reader: MediaReader,
    private readonly onError: () => void) {
    this.source = this.open();
    this.url = this.source.url;
    this.workers.addEventListener("controllerchange", this.controllerChanged);
  }

  attach(node: HTMLMediaElement): () => void {
    if (this.disposed) return () => {};
    this.attachment?.detach();
    const previous = this.detached;
    const replay = previous?.node === node && previous.epoch === intentEpoch && previous.current;
    const take = !this.attachedOnce || replay;
    const autoPending = !this.attachedOnce || (replay && previous.play);
    this.attachedOnce = true;
    this.detached = undefined;
    const preload = node.preload;
    const detach = () => {
      if (this.attachment !== attachment) return;
      const state = { node, epoch: intentEpoch, current: attachment.claim.current(),
        play: attachment.autoPending || attachment.restartPlaying || !node.paused };
      this.detached = state;
      queueMicrotask(() => { if (this.detached === state) this.detached = undefined; });
      this.position = this.currentTime(attachment);
      this.attachment = undefined;
      attachment.claim.release();
      for (const [type, listener] of Object.entries(listeners)) node.removeEventListener(type, listener);
      clearTimeout(attachment.pauseTimer);
      clearWatch(attachment);
      this.closeSource();
      node.pause();
      node.removeAttribute("src");
      node.load();
      node.preload = preload;
    };
    const attachment: Attachment = {
      node, claim: enlist(node, take, () => {
        attachment.restartPlaying = false;
        attachment.autoPending = false;
        this.paused(attachment);
      }), detach, autoPending, budget: INDEX_BYTES, restartPlaying: false, recovered: false, lastTime: this.position,
      restore: this.position > 0 ? this.position : undefined,
    };
    this.attachment = attachment;
    const listeners = {
      play: () => this.playing(attachment),
      playing: () => clearWatch(attachment),
      pause: () => { if (node.paused && !attachment.restartPlaying) this.paused(attachment); },
      ended: () => this.paused(attachment),
      seeking: () => this.seeking(attachment),
      seeked: () => { attachment.restoredSeek = undefined; },
      loadedmetadata: () => this.restorePosition(attachment),
      waiting: () => this.watch(attachment),
      stalled: () => this.watch(attachment),
      timeupdate: () => {
        if (node.seeking || node.paused || node.currentTime === attachment.lastTime) return;
        attachment.lastTime = node.currentTime;
        attachment.recovered = false;
        clearWatch(attachment);
      },
      error: () => {
        if (!node.error) return;
        if (!this.source || node.error.code === MEDIA_ERR_NETWORK) this.recover(attachment);
        else this.fail();
      },
    };
    for (const [type, listener] of Object.entries(listeners)) node.addEventListener(type, listener);
    if (!this.install(attachment, "metadata")) return detach;
    this.armPause(attachment);
    queueMicrotask(() => {
      if (this.attachment !== attachment || !attachment.autoPending || !attachment.claim.current()) return;
      attachment.autoPending = false;
      this.tryPlay(attachment);
    });
    return detach;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.workers.removeEventListener("controllerchange", this.controllerChanged);
    this.attachment?.detach();
    this.closeSource();
  }

  private readonly controllerChanged = () => { if (this.workers.controller !== this.controller) this.fail(); };

  private open() {
    return createMediaSource(this.controller, this.reader, bytes => {
      const attachment = this.attachment;
      if (!attachment?.claim.current()) return false;
      if (!attachment.node.paused || attachment.restartPlaying) return true;
      if (bytes > attachment.budget) return false;
      attachment.budget -= bytes;
      return true;
    });
  }

  private closeSource() {
    this.source?.dispose();
    this.source = undefined;
  }

  private install({ node }: Attachment, preload: HTMLMediaElement["preload"]) {
    try {
      if (this.workers.controller !== this.controller || !this.reader.valid()) throw new Error("Media unavailable");
      const source = this.source ??= this.open();
      node.preload = preload;
      node.src = source.url;
      return true;
    } catch {
      this.fail();
      return false;
    }
  }

  private currentTime({ node, restore }: Attachment) {
    return restore ?? (Number.isFinite(node.currentTime) ? Math.max(0, node.currentTime) : 0);
  }

  private paused(attachment: Attachment) {
    attachment.budget = 0;
    clearWatch(attachment);
    this.armPause(attachment);
  }

  private armPause(attachment: Attachment) {
    clearTimeout(attachment.pauseTimer);
    attachment.pauseTimer = setTimeout(() => {
      if (this.attachment !== attachment || !attachment.node.paused || attachment.restartPlaying) return;
      attachment.restore = this.currentTime(attachment);
      attachment.budget = 0;
      this.closeSource();
    }, PAUSED_STREAM_MS);
  }

  private playing(attachment: Attachment) {
    if (!attachment.claim.current() || attachment.node.paused) return;
    clearTimeout(attachment.pauseTimer);
    const { node } = attachment;
    attachment.budget = 0;
    if (!this.source || (attachment.restore !== undefined && node.readyState < HAVE_METADATA)) {
      // 先等索引、恢复位置，再播；不让旧请求或新源从零抢播。
      attachment.restartPlaying = true;
      node.pause();
      if (!this.source && !this.install(attachment, "metadata")) return;
      node.preload = "metadata";
    } else {
      this.restorePosition(attachment);
    }
    this.source?.wake();
    this.watch(attachment);
  }

  private seeking(attachment: Attachment) {
    if (!attachment.claim.current() || !attachment.node.paused) return;
    const restored = attachment.restoredSeek;
    attachment.restoredSeek = undefined;
    if (restored === attachment.node.currentTime) return;
    attachment.budget = INDEX_BYTES;
    if (!this.source) {
      attachment.restore = attachment.node.currentTime;
      if (!this.install(attachment, "metadata")) return;
    }
    this.source?.wake();
    this.armPause(attachment);
  }

  private restorePosition(attachment: Attachment) {
    const { node, restore } = attachment;
    if (restore !== undefined) {
      attachment.restore = undefined;
      try {
        node.currentTime = restore;
        if (node.seeking) attachment.restoredSeek = node.currentTime;
      } catch { this.fail(); return; }
    }
    if (!attachment.restartPlaying) return;
    attachment.restartPlaying = false;
    if (attachment.claim.current()) this.tryPlay(attachment);
  }

  private tryPlay(attachment: Attachment) {
    if (!attachment.claim.current() || !this.source) return;
    const source = this.source;
    void attachment.node.play().catch((error: DOMException) => {
      if (this.attachment !== attachment || this.source !== source || !attachment.claim.current()) return;
      if (error.name === "NotAllowedError" || error.name === "AbortError") {
        // 保留原生播放键；拒绝不是解码错误。
        this.paused(attachment);
      } else if (error.name === "NetworkError" && !attachment.node.error) {
        this.recover(attachment);
      } else if (!attachment.node.error || attachment.node.error.code !== MEDIA_ERR_NETWORK) {
        this.fail();
      }
    });
  }

  private watch(attachment: Attachment) {
    if (attachment.stallTimer || !attachment.claim.current() || (attachment.node.paused && !attachment.restartPlaying)) return;
    attachment.stallTimer = setTimeout(() => this.recover(attachment), STALLED_MS);
  }

  private recover(attachment: Attachment) {
    if (this.attachment !== attachment) return;
    if (attachment.recovered) return this.fail();
    attachment.recovered = true;
    attachment.restore = this.currentTime(attachment);
    attachment.restartPlaying = false;
    attachment.autoPending = false;
    attachment.node.pause();
    this.paused(attachment);
    this.closeSource();
    // 旧响应失效时提供可重新播放的原生控件，但不替用户续播。
    this.install(attachment, "none");
  }

  private fail() {
    if (this.disposed) return;
    this.dispose();
    this.onError();
  }
}

function clearWatch(attachment: Attachment) {
  clearTimeout(attachment.stallTimer);
  attachment.stallTimer = undefined;
}
