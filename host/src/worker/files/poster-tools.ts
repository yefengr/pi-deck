import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';

const MAC_TOOL_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];
type Tool = 'ffmpeg' | 'ffprobe';
export type PosterTools = Partial<Record<Tool, string>>;

function inProject(path: string, roots: readonly string[]): boolean {
  const comparable = (value: string) => process.platform === 'darwin' ? value.toLowerCase() : value;
  const candidate = comparable(path);
  return roots.some(root => candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep));
}

async function toolPath(dir: string, name: Tool, projectRoots: readonly string[]): Promise<string | undefined> {
  try {
    const executable = await realpath(join(dir, name));
    if (inProject(executable, projectRoots)) return undefined;
    const info = await stat(executable);
    if (!info.isFile() || info.mode & 0o002 || (info.uid !== 0 && info.uid !== process.getuid?.())) return undefined;
    await access(executable, constants.X_OK);
    return executable;
  } catch { return undefined; }
}

/** 只使用 Worker 启动时的显式目录；解析链接后仍不能落入项目。 */
export async function discoverPosterTools(path: string | undefined, projectDirs: readonly string[],
  platform = process.platform, signal?: AbortSignal): Promise<PosterTools> {
  const projects = projectDirs.filter(isAbsolute).map(dir => resolve(dir));
  if (!projects.length || projects.length !== projectDirs.length) return {};
  let canonicalProjects: string[];
  try { canonicalProjects = await Promise.all(projects.map(dir => realpath(dir))); } catch { return {}; }
  const roots = [...projects, ...canonicalProjects].map(dir => process.platform === 'darwin' ? dir.toLowerCase() : dir);
  const directories = [...(path ?? '').split(':'), ...(platform === 'darwin' ? MAC_TOOL_DIRS : [])];
  const seen = new Set<string>();
  const tools: PosterTools = {};
  for (const entry of directories) {
    if (signal?.aborted || (tools.ffmpeg && tools.ffprobe)) break;
    if (!isAbsolute(entry) || inProject(resolve(entry), roots)) continue;
    try {
      const canonical = await realpath(entry);
      if (seen.has(canonical) || inProject(canonical, roots)) continue;
      seen.add(canonical);
      const info = await stat(canonical);
      if (!info.isDirectory() || info.mode & 0o002 || (info.uid !== 0 && info.uid !== process.getuid?.())) continue;
      tools.ffmpeg ??= await toolPath(canonical, 'ffmpeg', roots);
      tools.ffprobe ??= await toolPath(canonical, 'ffprobe', roots);
    } catch { /* 下一个可信目录仍可能提供工具。 */ }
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
