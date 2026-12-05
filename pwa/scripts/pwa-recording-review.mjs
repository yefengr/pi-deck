export function renderRecordingReview(recordings) {
  const data = JSON.stringify(recordings).replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Pi Deck · 交互录屏回放</title>
  <style>
    :root { color-scheme: light dark; font: 16px/1.5 system-ui, sans-serif; }
    body { margin: auto; max-width: 1200px; padding: 20px; }
    h1 { margin: 0 0 12px; font-size: 1.5rem; }
    .controls { display: flex; flex-wrap: wrap; gap: 12px 20px; margin-bottom: 16px; }
    select, button { font: inherit; min-height: 44px; }
    main { display: grid; grid-template-columns: minmax(0, 3fr) minmax(240px, 1fr); gap: 20px; }
    video { width: 100%; max-height: 76vh; background: #161616; }
    ol { margin: 0; padding: 0; list-style: none; }
    li + li { margin-top: 6px; }
    li button { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; text-align: start; }
    time { white-space: nowrap; font-variant-numeric: tabular-nums; }
    @media (max-width: 720px) { main { grid-template-columns: minmax(0, 1fr); } }
  </style>
</head>
<body>
  <h1>Pi Deck · 交互录屏回放</h1>
  <div class="controls">
    <label>动线 <select id="flow"></select></label>
    <label>设备 <select id="layout"><option value="desktop">桌面</option><option value="mobile">手机</option></select></label>
    <label>播放速度 <select id="rate"><option value="0.25">0.25x</option><option value="0.5">0.5x</option><option value="1" selected>1x</option></select></label>
  </div>
  <main>
    <video controls playsinline preload="metadata" aria-label="交互录屏"></video>
    <section aria-label="动线节点"><ol id="steps"></ol><p>点击节点跳到操作开始。右侧时间为「开始 → 状态就绪」，单位为秒。</p></section>
  </main>
  <script id="recording-data" type="application/json">${data}</script>
  <script>
    const byId = (id) => document.getElementById(id);
    const recordings = JSON.parse(byId('recording-data').textContent);
    const flow = byId('flow');
    const layout = byId('layout');
    const rate = byId('rate');
    const steps = byId('steps');
    const video = document.querySelector('video');
    const applyRate = () => { video.playbackRate = Number(rate.value); };
    const seconds = (ms) => (ms / 1000).toFixed(2);
    for (const [id, label] of new Map(recordings.map(({ id, label }) => [id, label]))) {
      flow.add(new Option(id + ' · ' + label, id));
    }
    function display() {
      const recording = recordings.find(({ id, layout: device }) => id === flow.value && device === layout.value);
      video.src = recording.file;
      video.load();
      applyRate();
      steps.replaceChildren(...recording.steps.map(({ label, startMs, settledMs }) => {
        const item = document.createElement('li');
        const button = document.createElement('button');
        const time = document.createElement('time');
        button.type = 'button';
        time.textContent = seconds(startMs) + ' → ' + seconds(settledMs);
        button.append(label, time);
        button.addEventListener('click', () => { video.currentTime = startMs / 1000; });
        item.append(button);
        return item;
      }));
    }
    flow.addEventListener('change', display);
    layout.addEventListener('change', display);
    rate.addEventListener('change', applyRate);
    video.addEventListener('loadedmetadata', applyRate);
    display();
  </script>
</body>
</html>\n`;
}
