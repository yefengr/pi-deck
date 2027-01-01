import { join } from 'node:path';
import { frozenHtml } from './channel-docker-files.mjs';
import { dockerAdapter } from './channel-docker.mjs';
import { COMPONENTS } from './channel-plan.mjs';
import { assetChecks, checkLegacy, checkRoot, checkSpace, directory, need,
  shellFiles, shellProof, shellSummaries } from './channel-transaction-files.mjs';
import { currentGeneration, pathsFor, readState } from './channel-transaction-state.mjs';

function checkPlan(state, plan) {
  const catalog = state?.catalog;
  need(catalog && plan?.changed === true && plan.channel === 'stable' && plan.mode === 'promote' &&
    plan.baseDigest === state.digest && COMPONENTS.every(name => {
      const part = plan.components?.[name];
      return ['keep', 'reuse'].includes(part?.action) && catalog.builds[name].some(build =>
        build.id === part.id && build.input === part.input);
    }), '晋升预检需要与现役目录匹配的复用计划');
  return catalog;
}

/** 调用方先确认来源窗口及预约归属；此处仅检查所依赖的远端实物，不准备候选目录。 */
export async function preflightPromotion({ root, state, siteImage, legacyHtmlSha256, plan, recheck = false }, adapter = dockerAdapter()) {
  const catalog = checkPlan(state, plan);
  const dev = checkRoot(root);
  const paths = pathsFor(root);
  const saved = readState(paths, dev);
  const active = saved?.active;
  const evidence = saved?.operation.evidence;
  need(active?.generation === catalog.generation && active.digest === state.digest &&
    currentGeneration(paths) === active.generation && ['success', 'failed', 'rolled-back'].includes(saved.operation.receipt.status) &&
    siteImage === evidence?.siteImage && legacyHtmlSha256 === evidence?.legacyHtmlSha256, '晋升预检的站点基线已变化');

  const generation = join(paths.generations, String(active.generation));
  need(directory(generation, 0o755).dev === dev, '现役站点代次目录不一致');
  const path = join(generation, 'shell');
  const files = shellFiles(path, dev, { installed: true });
  const shell = shellSummaries(path, files);
  const shellSha256 = shellProof(shell);
  need(shellSha256 === active.shellSha256, '现役站点壳摘要不符');
  const html = await frozenHtml(join(path, 'index.html'), legacyHtmlSha256);
  checkLegacy(paths.web, dev, true, html);

  // 晋升不新增 PWA；前后目录并集就是现役目录。公开前只重验本次来源 PWA 的字节。
  const builds = recheck ? catalog.builds.pwa.filter(build => build.id === plan.components.pwa.id) : catalog.builds.pwa;
  assetChecks(paths, undefined, builds, plan, dev);
  // 晋升复制现役壳，若切换失败，还需再复制一份作为回退代次。
  checkSpace(root, [], [files, files]);
  await adapter.preflightPromotion({ root, catalog, siteImage, legacyHtmlSha256 });
  return { shell, shellSha256 };
}
