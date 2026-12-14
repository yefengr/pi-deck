import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CreateAgentSessionServicesOptions, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { Sdk } from './runtime.js';

const PACKAGES = ['@yefengr/pi-worktree','@yefengr/pi-provider-manager'];
type Settings = ReturnType<SettingsManager['getGlobalSettings']>;
type LoaderOptions = NonNullable<CreateAgentSessionServicesOptions['resourceLoaderOptions']>;

// 不按文件名或工具名猜测包身份。跟随符号链接，从入口向上找到所属包。
function isWorktreePackage(path: string): boolean {
  if (path.startsWith('builtin:') || path.startsWith('<')) return false;
  try {
    const real = realpathSync.native(path);
    let dir = statSync(real).isDirectory() ? real : dirname(real);
    while (dir !== dirname(dir)) {
      try {
        const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        if (manifest.name) return PACKAGES.includes(manifest.name);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      }
      dir = dirname(dir);
    }
  } catch { /* 保留其余加载诊断。 */ }
  return false;
}

/** 仅装饰此 Worker 的设置读取；SDK 重载后按新配置重新发现，不改动持久设置。 */
export function worktreeLoader(sdk: Sdk, cwd: string, agentDir: string, settingsManager: SettingsManager): LoaderOptions {
  const resolver = new sdk.DefaultPackageManager({ cwd, agentDir, settingsManager });
  const global = settingsManager.getGlobalSettings.bind(settingsManager);
  const project = settingsManager.getProjectSettings.bind(settingsManager);
  const reload = settingsManager.reload.bind(settingsManager);
  let excluded: string[] = [];
  const filtered = (settings: Settings, scope: 'user' | 'project'): Settings => ({
    ...settings,
    packages: settings.packages?.filter((pkg) => {
      const source = typeof pkg === 'string' ? pkg : pkg.source;
      if (source.startsWith('npm:')) {
        const spec = source.slice('npm:'.length).trim();
        return !PACKAGES.some(name=>spec===name||spec.startsWith(`${name}@`));
      }
      const path = resolver.getInstalledPath(source, scope);
      return !path || !isWorktreePackage(path);
    }),
    extensions: [...(settings.extensions ?? []), ...excluded],
  });
  settingsManager.getGlobalSettings = () => filtered(global(), 'user');
  settingsManager.getProjectSettings = () => filtered(project(), 'project');
  settingsManager.reload = async () => {
    await reload();
    // 只让 SDK 预解析本地入口和自动发现目录，不重复安装或探测 npm 包。
    const local = sdk.SettingsManager.inMemory({ extensions: global().extensions }, { projectTrusted: settingsManager.isProjectTrusted() });
    local.getProjectSettings = () => ({ extensions: project().extensions });
    const { extensions } = await new sdk.DefaultPackageManager({ cwd, agentDir, settingsManager: local }).resolve();
    excluded = extensions.filter(({ path }) => isWorktreePackage(path)).map(({ path }) => `-${path}`);
  };
  return {
    // 新装 Git 包在首次解析前可能还没有 manifest；仅隔离它自身的入口，不丢弃其他错误。
    extensionsOverride: (result) => ({ ...result,
      extensions: result.extensions.filter((ext) => !isWorktreePackage(ext.resolvedPath)),
      errors: result.errors.filter(({ path }) => !isWorktreePackage(path)),
    }),
  };
}
