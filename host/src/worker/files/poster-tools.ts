import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';

const MAC_TOOL_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];
const TOOL_NAMES = ['ffmpeg', 'ffprobe'] as const;
export type PosterTool = typeof TOOL_NAMES[number];
export type PosterTools = Partial<Record<PosterTool, string>>;
type PosterToolDiscovery = PosterTools & { missingTool?: PosterTool };
const UNVERIFIED = Symbol('unverified');

function inProject(path: string, roots: readonly string[]): boolean {
  const comparable = (value: string) => process.platform === 'darwin' ? value.toLowerCase() : value;
  const candidate = comparable(path);
  return roots.some(root => candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep));
}

function isAbsent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function toolPath(dir: string, name: PosterTool, projectRoots: readonly string[]): Promise<string | typeof UNVERIFIED | undefined> {
  try {
    const executable = await realpath(join(dir, name));
    if (inProject(executable, projectRoots)) return UNVERIFIED;
    const info = await stat(executable);
    if (!info.isFile()) return undefined;
    if (info.mode & 0o002 || (info.uid !== 0 && info.uid !== process.getuid?.())) return UNVERIFIED;
    await access(executable, constants.X_OK);
    return executable;
  } catch (error) { return isAbsent(error) ? undefined : UNVERIFIED; }
}

/** 只使用 Worker 启动时的显式目录；解析链接后仍不能落入项目。 */
export async function discoverPosterTools(path: string | undefined, projectDirs: readonly string[],
  platform = process.platform, signal?: AbortSignal): Promise<PosterToolDiscovery> {
  const projects = projectDirs.filter(isAbsolute).map(dir => resolve(dir));
  if (signal?.aborted || !projects.length || projects.length !== projectDirs.length) return {};
  let canonicalProjects: string[];
  try { canonicalProjects = await Promise.all(projects.map(dir => realpath(dir))); } catch { return {}; }
  const roots = [...projects, ...canonicalProjects].map(dir => process.platform === 'darwin' ? dir.toLowerCase() : dir);
  const directories = [...(path ?? '').split(':'), ...(platform === 'darwin' ? MAC_TOOL_DIRS : [])];
  const seen = new Set<string>();
  const tools: PosterToolDiscovery = {};
  const unverifiedTools = new Set<PosterTool>();
  let unverifiedDirectory = false;
  for (const entry of directories) {
    if (signal?.aborted || (tools.ffmpeg && tools.ffprobe)) break;
    if (!isAbsolute(entry) || inProject(resolve(entry), roots)) continue;
    try {
      const canonical = await realpath(entry);
      if (seen.has(canonical) || inProject(canonical, roots)) continue;
      seen.add(canonical);
      const info = await stat(canonical);
      if (!info.isDirectory()) continue;
      if (info.mode & 0o002 || (info.uid !== 0 && info.uid !== process.getuid?.())) {
        unverifiedDirectory = true;
        continue;
      }
      for (const name of TOOL_NAMES) {
        if (signal?.aborted) break;
        if (tools[name]) continue;
        const candidate = await toolPath(canonical, name, roots);
        if (candidate === UNVERIFIED) unverifiedTools.add(name);
        else if (candidate) tools[name] = candidate;
      }
    } catch (error) { if (!isAbsent(error)) unverifiedDirectory = true; }
  }
  if (signal?.aborted) return {};
  // 保留正常查找到的命令；只有完整、可核实的搜索才能报告缺项。
  const missingTool = TOOL_NAMES.find(name => !tools[name]);
  if (missingTool && !unverifiedDirectory && !unverifiedTools.has(missingTool)) {
    const verifiedProjects = await Promise.all(canonicalProjects.map(dir => stat(dir).then(info => info.isDirectory(), () => false)));
    if (signal?.aborted) return {};
    if (verifiedProjects.every(Boolean)) tools.missingTool = missingTool;
  }
  return tools;
}

/** 直接启动且继承 Worker 进程组；只收集有界 stdout，并等待实际退出后才释放 fd。 */
export function readPosterTool(executable: string, args: readonly string[], inputFd: number, maxBytes: number,
  deadline: number, signal: AbortSignal): Promise<Buffer | undefined> {
  const remaining = deadline - performance.now();
  if (signal.aborted || remaining <= 0 || !isAbsolute(executable)) return Promise.resolve(undefined);
  return new Promise((done) => {
    try {
      const child = spawn(executable, args, { cwd: '/', env: { LC_ALL: 'C' }, stdio: [inputFd, 'pipe', 'ignore'] });
      const stdout = child.stdout!; // stdio[1] 固定为 pipe。
      const output = Buffer.allocUnsafe(maxBytes);
      let length = 0;
      let failed = false;
      const stop = () => {
        failed = true;
        child.kill('SIGKILL');
        stdout.destroy();
      };
      const timer = setTimeout(stop, Math.ceil(remaining));
      signal.addEventListener('abort', stop, { once: true });
      stdout.on('data', (chunk: Buffer) => {
        if (failed) return;
        if (chunk.length > maxBytes - length) return stop();
        length += chunk.copy(output, length);
      });
      stdout.on('error', stop);
      child.on('error', () => { failed = true; });
      child.once('close', code => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        done(!failed && code === 0 && !signal.aborted && performance.now() <= deadline ? output.subarray(0, length) : undefined);
      });
    } catch { done(undefined); }
  });
}
