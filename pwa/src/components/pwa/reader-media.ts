/** 旧浏览器用 append 迁移节点时可能暂停媒体；分栏拆卸时要在旧容器断开前取快照。 */
export function preserveReaderVideo(container: HTMLElement) {
  const video = container.querySelector("video");
  if (!video?.hasAttribute("src") || video.error || video.ended) return;
  const { src, currentTime, paused, muted, volume } = video;
  return () => {
    if (!video.isConnected || video.src !== src || video.error || video.ended) return;
    if (video.muted !== muted) video.muted = muted;
    if (video.volume !== volume) video.volume = volume;
    if (currentTime > 0 && video.currentTime === 0) video.currentTime = currentTime;
    if (!paused && video.paused) void video.play().catch(() => undefined);
  };
}
