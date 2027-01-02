import { isAbsolute } from 'node:path';
import { HOST_EXIT_TIMEOUT_MS } from '../lifecycle-timeouts.js';
import { SERVICE_PATH } from './environment.js';
import type { ServiceScope } from './macos-service.js';
import { managedPaths } from './managed-manifest.js';
import { relayUrl } from './relay.js';
import { AirError } from './store-types.js';

const EXIT_TIMEOUT_SECONDS = HOST_EXIT_TIMEOUT_MS / 1_000;
const PREVIOUS_EXIT_TIMEOUT_SECONDS = 20;

export type ServiceRoute = { relay: string; managedManifest?: never } | { relay?: never; managedManifest: string };
type Logs = { out: string; err: string };
type Program = { execPath: string; cliPath: string };
export type ServiceTemplate = {
  kind: 'fixed-relay' | 'isolated-managed' | 'native-managed';
  launchArgs: string[];
  nodeArgs: string[];
};

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function decodeXml(value: string): string {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function serviceTemplate(scope: ServiceScope, route: ServiceRoute, program: Program): ServiceTemplate {
  const { execPath, cliPath } = program;
  const managed = route.managedManifest !== undefined;
  const nodeArgs = [execPath, '--no-warnings', cliPath, 'run', '--data-dir', scope.root, '--agent-dir', scope.agentDir,
    ...(managed ? ['--managed-manifest', route.managedManifest] : ['--relay', route.relay])];
  if (managed && !scope.isolated) {
    return { kind: 'native-managed', launchArgs: [managedPaths(scope).launcherPath], nodeArgs };
  }
  // 隔离与固定 Relay 保留 env -i 直启。稳定期 Node 参数与 launchd 登记分开计算。
  const home = scope.isolated ? scope.root : scope.home;
  return {
    kind: managed ? 'isolated-managed' : 'fixed-relay',
    launchArgs: ['/usr/bin/env', '-i', `HOME=${home}`, `PATH=${SERVICE_PATH}`, ...nodeArgs],
    nodeArgs,
  };
}

function renderPlist(scope: ServiceScope, logs: Logs, template: ServiceTemplate, exitTimeout = EXIT_TIMEOUT_SECONDS): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(scope.label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...template.launchArgs.map((arg) => `    <string>${escapeXml(arg)}</string>`),
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>ThrottleInterval</key>',
    '  <integer>10</integer>',
    '  <key>ExitTimeOut</key>',
    `  <integer>${exitTimeout}</integer>`,
    '  <key>Umask</key>',
    '  <integer>63</integer>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(logs.out)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(logs.err)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export function buildServicePlist(scope: ServiceScope, logs: Logs, route: ServiceRoute, program: Program): string {
  if ((route.managedManifest === undefined) === (route.relay === undefined)) throw new AirError('invalid_command');
  return renderPlist(scope, logs, serviceTemplate(scope, route, program));
}

export function classifyServicePlist(text: string, scope: ServiceScope, logs: Logs): ServiceTemplate | undefined {
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text);
  if (!array) return undefined;
  const args = [...array[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((entry) => decodeXml(entry[1]));
  try {
    if (args.length === 1 || args[12] === '--managed-manifest') {
      const paths = managedPaths(scope);
      const template = serviceTemplate(scope, { managedManifest: paths.managedManifest }, paths);
      return text === renderPlist(scope, logs, template) ? template : undefined;
    }
    if (args.length !== 14 || args[12] !== '--relay' || !isAbsolute(args[4]) || !isAbsolute(args[6])) return undefined;
    const template = serviceTemplate(scope, { relay: relayUrl(args[13]).toString() }, { execPath: args[4], cliPath: args[6] });
    // 历史退出期限只属于固定 Relay 模板，其他字段仍须逐字相同。
    if (text === renderPlist(scope, logs, template) || text === renderPlist(scope, logs, template, PREVIOUS_EXIT_TIMEOUT_SECONDS)) {
      return template;
    }
  } catch { /* 无法生成规范模板即不认领。 */ }
  return undefined;
}
