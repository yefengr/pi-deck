import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, join, relative, resolve } from 'node:path';
import type { SettingsManager } from '@earendil-works/pi-coding-agent';
import { commandCategory, type EnvironmentQuery, type EnvironmentReport } from '../environment-ipc.js';
import { launchSettings } from './launch-inspect-storage.js';
import { checkDirectory } from './login-environment.js';

function describe(path: string, cwd: string, home: string) {
  for (const [base, label] of [[cwd, '.'], [home, '~'], ['/opt/homebrew', 'homebrew'], ['/usr/local', 'local'],
    ['/usr', 'system'], ['/bin', 'system/bin'], ['/sbin', 'system/sbin']] as const) {
    const rel = relative(base, path);
    if (!rel) return label;
    if (rel !== '..' && !rel.startsWith('../')) return `${label}/${rel}`;
  }
  return `external/${basename(path)}`;
}

function candidates(path: string | undefined, query: EnvironmentQuery, home: string) {
  const result: EnvironmentReport['bash_path'] = [];
  if (path === undefined) return result;
  const product = join(home, '.pi-air/app');
  for (const dir of path.split(delimiter)) {
    const file = resolve(query.cwd, dir, query.name);
    try {
      if (!statSync(file).isFile()) continue;
      let executable = true;
      try { accessSync(file, constants.X_OK); } catch { executable = false; }
      result.push({ source: describe(file, query.cwd, home), executable, product: realpathSync.native(file).startsWith(`${product}/`) });
      if (result.length === 32) break;
    } catch { /* 只报告可观察到的候选，不尝试执行。 */ }
  }
  return result;
}

export async function environmentReport(query: EnvironmentQuery, login: { shell: string; category?: string },
  home: string, current?: SettingsManager): Promise<EnvironmentReport> {
  checkDirectory(query);
  const sdk = await import('@earendil-works/pi-coding-agent');
  const settings = current ?? launchSettings(sdk, query.cwd, process.env.PI_CODING_AGENT_DIR!);
  // 与 Bash 工具使用同一个查找环境。既不运行 Bash/命令，也不求值用户命令前缀。
  const entry = import.meta.resolve('@earendil-works/pi-coding-agent');
  const { getShellEnv } = await import(new URL('./utils/shell.js', entry).href) as { getShellEnv(): NodeJS.ProcessEnv };
  checkDirectory(query);
  let shell = 'unavailable';
  const custom = settings.getShellPath();
  if (custom || statSync('/bin/bash', { throwIfNoEntry: false })) {
    try { shell = describe(resolve(query.cwd, sdk.getShellConfig(custom).shell), query.cwd, home); }
    catch { /* 自定义 shellPath 失效，不代选解释器。 */ }
  }
  const category = commandCategory.safeParse(login.category === 'none' ? 'not-found' : login.category);
  return {
    cwd: query.cwd.startsWith(`${home}/`) ? `~/${relative(home, query.cwd)}` : '.', login_shell: describe(login.shell, query.cwd, home),
    shell, command_prefix: Boolean(settings.getShellCommandPrefix()),
    ...(current ? {} : { login_category: category.success ? category.data : 'unknown' as const }),
    bash_path: candidates(getShellEnv().PATH, query, home), extension_path: candidates(process.env.PATH, query, home),
  };
}
