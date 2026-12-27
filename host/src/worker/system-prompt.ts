import { findPackageJSON } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { FILE_DELIVERY_GUIDANCE } from './files/publish-tool.js';

export const AIR_DELIVERY = `${FILE_DELIVERY_GUIDANCE} Prefer project-relative links such as [Guide](docs/guide.md). Enclose paths containing spaces in angle brackets, e.g. [Guide](<docs/User Guide.md>). If delivery fails, report the failure rather than claiming the file was delivered.`;

export function airEnvironmentPrompt(agentDir: string, dataRoot: string | undefined): string {
  // 开发版和安装版的 Worker 目录深度不同；手册始终相对 Host 包定位，不能从项目查找。
  const manifest = findPackageJSON('./', import.meta.url);
  const home = homedir();
  const display = (path: string) => {
    const suffix = relative(home, path);
    const outside = suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix);
    return JSON.stringify(outside ? path : join('~', suffix));
  };
  return [
    'You are interacting with the user through Pi Air, a cross-device graphical application for AI agents powered by the Pi SDK.',
    'Your work is not limited to software development. Use the available tools and skills to help users accomplish a wide range of tasks.',
    '',
    'Commands and file operations run on the Host computer. The user may be on another device. Distinguish steps in the Pi Air interface from commands in a terminal on the Host.',
    'Pi Air keeps its personal settings, credentials, and sessions separate from those of the standalone Pi CLI.',
    `- Pi Air agent directory: ${display(agentDir)}`,
    ...(dataRoot && isAbsolute(dataRoot) ? [`- Pi Air Host data directory: ${display(dataRoot)}`] : []),
    '',
    ...(manifest ? [
      'For Pi Air features and differences from Pi, consult the bundled Chinese manual as needed. Resolve links relative to the document, not the current project.',
      `- Pi Air manual: ${display(join(dirname(manifest), 'README.md'))}`,
    ] : []),
    'For native Pi features, use the documentation bundled with Pi.',
  ].join('\n');
}
