import assert from 'node:assert/strict';
import test from 'node:test';
import { channelNginx } from '../lib/channel-nginx.mjs';

test('Relay 编号只接受最多 20 个唯一的正安全整数', () => {
  const invalidInputs = [undefined, null, '1', new Set([1]), [0], [-1], [1.1], [NaN], [Infinity],
    ['1;'], [1n], [Number.MAX_SAFE_INTEGER + 1], [1, 1], Array(1), Array.from({ length: 21 }, (_, i) => i + 1)];
  for (const invalid of invalidInputs) {
    assert.throws(() => channelNginx(invalid), TypeError);
  }
  assert.doesNotMatch(channelNginx([]), /location = \/relay\//);
  assert.match(channelNginx([Number.MAX_SAFE_INTEGER]), /air-relay-9007199254740991:3000/);
  assert.equal(Array.from(channelNginx(Array.from({ length: 20 }, (_, i) => i + 1)).matchAll(/location = \/relay\//g)).length, 40);
});

test('只为当前和候选的 Relay 并集生成精确代理，顺序与输入无关', () => {
  const ids = [34, 1];
  const config = channelNginx(ids);
  assert.equal(config, channelNginx([1, 34]));
  assert.deepEqual(ids, [34, 1]);
  assert.deepEqual(Array.from(config.matchAll(/location = (\/relay\/\S+)/g), ([, path]) => path),
    ['/relay/1/', '/relay/1/health', '/relay/34/', '/relay/34/health']);
  assert.match(config, /resolver 127\.0\.0\.11/);
  for (const id of ids) {
    assert.equal(config.split(`set $relay air-relay-${id}:3000;`).length, 3);
  }
  assert.equal(config.split('proxy_pass http://$relay/;').length, 3);
  assert.equal(config.split('proxy_pass http://$relay/health;').length, 3);
  assert.equal(config.split('if ($args != "") { return 400; }').length, 5);
});

test('配置不再开放站点安装包路径，版本目录仍由固定入口提供', () => {
  const config = channelNginx([]);
  assert.doesNotMatch(config, /\/downloads\//);
  assert.match(config, /location \/ \{ return 404; \}/);
  assert.match(config, /location = \/releases\/catalog\.json \{[\s\S]*?try_files \/current\/catalog\.json =404;/);
});
