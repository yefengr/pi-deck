import { relative } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { historyContext, HostReleaseError } from './lib/release-host.mjs';
import { maintainUnknown } from './lib/history-maintenance.mjs';

const usage = `Pi Deck 历史数据维护（macOS，独立终端）
  node maintain-history.mjs unknown                  只读预览本机历史 unknown
  node maintain-history.mjs unknown --apply <清单码>  正常停服后，人工核实并备份、写入
不停止或启动服务，不更新软件，不删除原生会话。`;

async function confirm(count) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await terminal.question(`请确认这 ${count} 条历史记录对应的任务均已结束，且没有 Pi、扩展或其他程序可能继续写入。\n` +
      `输入 STOP ${count} 确认标为已停止；无法确认请直接回车退出：`);
    return answer === `STOP ${count}`;
  } finally { terminal.close(); }
}

async function main(args) {
  if (!args.length || (args.length === 1 && ['--help', '-h'].includes(args[0]))) return console.log(usage);
  const [rule, flag, token] = args;
  if (rule !== 'unknown' || !(args.length === 1 || (args.length === 3 && flag === '--apply' && /^[0-9a-f]{24}$/.test(token)))) {
    throw new HostReleaseError(usage);
  }
  if (token && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new HostReleaseError('写入必须在独立交互终端中人工确认');
  if (process.env.PI_SESSION_FILE || process.env.PI_DECK_ATTACHMENT_ROOT) throw new HostReleaseError('请退出 Pi，在 Mac 独立终端执行');
  process.umask(0o077);
  const entry = relative(process.cwd(), process.argv[1]);
  if (/\p{Cc}/u.test(entry)) throw new HostReleaseError('请将维护工具放到路径不含控制符的目录再执行');
  const command = `node './${entry.replaceAll("'", "'\\''")}'`;
  await maintainUnknown(await historyContext(), { token, confirm, log: console.log, command });
}

try { await main(process.argv.slice(2)); }
catch (error) {
  console.error(error instanceof HostReleaseError ? error.message : '维护未完成，请核实安装、权限、登记锁及可用磁盘空间。');
  if (process.argv.includes('--apply')) console.error('未自动启停或回滚。请先核实当前状态和备份，勿强行覆盖登记。');
  process.exitCode = 1;
}
