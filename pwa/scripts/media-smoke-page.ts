import { createMediaSource } from "../src/lib/pwa/media-source";
import { temporaryFile, sweepTemporaryFiles } from "../src/lib/pwa/file-storage";

export async function save(size: number, expected: string) {
  const sink = await temporaryFile(size, new AbortController().signal);
  const block = 256 * 1024;
  for (let offset = 0; offset < size; offset += block) {
    await sink.write(offset, new Uint8Array(Math.min(block, size - offset)).fill(offset / block));
  }
  const result = await sink.verify(expected);
  const anchor = document.createElement("a");
  anchor.href = result.url;
  anchor.download = "private-file.bin";
  document.body.append(anchor);
  anchor.click();
  return result.release;
}

export async function inspect() {
  await sweepTemporaryFiles();
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("pi-air-transfers");
  let count = 0;
  for await (const name of dir.keys()) if (name) count++;
  return count;
}

export function play(file: File) {
  const controller = navigator.serviceWorker.controller!;
  const video = document.createElement("video");
  video.muted = true;
  video.controls = true;
  document.body.append(video);
  const reads: number[][] = [];
  let paused = false;
  let budget = 0;
  const wake = new EventTarget();
  const source = createMediaSource(controller, {
    size: file.size, mime: "video/mp4", valid: () => controller === navigator.serviceWorker.controller,
    async read(offset, length, signal) {
      while (paused && budget < length) {
        signal.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
          wake.addEventListener("resume", () => resolve(), { once: true, signal });
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      if (paused) budget -= length;
      // 仅样例模拟慢来源，记录每次向页面索取的范围。
      reads.push([offset, length]);
      await new Promise(resolve => setTimeout(resolve, 60));
      signal.throwIfAborted();
      return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
    },
  });
  video.src = source.url;
  const resume = () => {
    paused = false;
    wake.dispatchEvent(new Event("resume"));
    return video.play();
  };
  return {
    video, reads, resume, url: source.url, streams: () => source.streams,
    pause() { paused = true; budget = 0; video.pause(); },
    seek() {
      budget = 1024 * 1024;
      wake.dispatchEvent(new Event("resume"));
      video.currentTime = video.duration * .8;
    },
    close() {
      source.dispose();
      video.pause();
      video.removeAttribute("src");
      video.load();
      video.remove();
    },
  };
}
