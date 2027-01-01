import { isAbsolute } from 'node:path';
import { collectReplay, replayReader } from './channel-replay-assets.mjs';
import { runReplay } from './channel-replay-browser.mjs';

export async function replayPromotion({ catalog, shell, repo, scratch }) {
  if (!['yefengr/pi-air', 'yefengr/pi-deck'].includes(repo) || typeof scratch !== 'string' || !isAbsolute(scratch)) {
    throw new Error('晋升浏览器回放的仓库或工作目录无效');
  }
  const client = replayReader();
  let material;
  try { material = await collectReplay({ catalog, shell }, client); }
  finally { client.close(); }
  return runReplay({ ...material, repo, scratch });
}
