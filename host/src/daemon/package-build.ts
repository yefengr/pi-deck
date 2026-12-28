import { readFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { AirError } from './store.js';

// 构建属于程序本身；用户改为固定 Relay 后也不能丢失构建号。
export function packageHostBuild(from = import.meta.url): number {
  try {
    const file = findPackageJSON('./', from);
    if (!file) throw new Error();
    const metadata = JSON.parse(readFileSync(file, 'utf8'));
    if (metadata.name !== '@yefengr/pi-air') throw new Error();
    if (!Object.hasOwn(metadata, 'piAirBuild')) return 0;
    if (Number.isSafeInteger(metadata.piAirBuild) && metadata.piAirBuild > 0) return metadata.piAirBuild;
  } catch { /* 不把文件路径或原始解析错误带到 CLI。 */ }
  throw new AirError('invalid_managed_manifest');
}
