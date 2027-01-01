import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// 直接控制伪终端主端：直到提示出现都不写输入，且只发一个字节，不依赖终端偏好。
const terminal = String.raw`
import os, pty, select, signal, subprocess, termios, time
for case in ('ok', 'failed', 'entry', 'interrupt', 'eof', 'unlink'):
    print(case, flush=True)
    master, slave = pty.openpty()
    before = termios.tcgetattr(slave)
    env = dict(os.environ, CASE=case)
    if case == 'entry': env['NODE_OPTIONS'] = 'unsafe'
    cmd = ['./install.command'] + (['--unlink'] if case == 'unlink' else [])
    p = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, env=env)
    try:
        output = b''
        deadline = time.monotonic() + 20
        while p.poll() is None and time.monotonic() < deadline:
            if select.select([master], [], [], .05)[0]: output += os.read(master, 8192)
            if '按任意键退出…'.encode() in output: break
        text = output.decode(errors='replace')
        assert '输入 yes' not in text and ('按任意键退出…' in text) == (case != 'unlink'), text
        if case == 'ok':
            steps = [text.index('[%d/5]' % i) for i in range(1,6)]
            assert steps == sorted(steps) and '身份与构建核验通过' in text, text
        if case != 'unlink':
            assert p.poll() is None and not termios.tcgetattr(slave)[3] & termios.ICANON
            if case == 'interrupt':
                # 看到 printf 的字节时 Bash 可能还没有进入 read。只在等待按键期间发一次中断。
                while not subprocess.check_output(['/bin/ps', '-p', str(p.pid), '-o', 'state=']).strip().startswith(b'S'):
                    assert time.monotonic() < deadline, '未进入读键等待'
                p.send_signal(signal.SIGINT)
            else: os.write(master, b'\x04' if case == 'eof' else b'x')
        assert p.wait(timeout=4) == {'failed': 37, 'entry': 1}.get(case, 0), (case, text, p.returncode)
        after = termios.tcgetattr(slave)
        # macOS 恢复 ICANON 时内核会设置瞬时的 PENDIN（等待重新处理输入）。
        after[3] &= ~getattr(termios, 'PENDIN', 0)
        before[3] &= ~getattr(termios, 'PENDIN', 0)
        assert after == before, (case, before, after)
    finally:
        if p.poll() is None: p.kill(); p.wait()
        os.close(master); os.close(slave)
`;

test('交互终端：五步后单键退出，入口失败和 Node 失败保留退出码，恢复终端模式，unlink 不等待', () => {
  const home = mkdtempSync(join(tmpdir(), 'air-pty-'));
  try {
    const env = { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', AIR_TEST_TERMINAL: '1',
      DRIVER: process.execPath, TEST: fileURLToPath(new URL('channel-mac-switch.test.mjs', import.meta.url)) };
    const shell = join(home, 'install.command');
    copyFileSync(new URL('../channel-install.command', import.meta.url), shell);
    chmodSync(shell, 0o700);
    writeFileSync(join(home, 'channel-install.mjs'), '');
    mkdirSync(join(home, 'app/runtime/bin'), { recursive: true });
    writeFileSync(join(home, 'app/runtime/bin/node'), `#!/bin/sh
case "$CASE" in
  ok) exec "$DRIVER" --test --test-reporter=tap --test-name-pattern='^默认双击' "$TEST" ;;
  failed) exit 37 ;;
  unlink) test "$3" = --unlink ;;
  *) exit 0 ;;
esac
`, { mode: 0o700 });
    execFileSync('/usr/bin/python3', ['-I', '-c', terminal], { env, cwd: home, timeout: 45_000 });
    assert.equal(execFileSync(shell, { env, encoding: 'utf8', timeout: 3_000 }), '');
  } finally { rmSync(home, { recursive: true, force: true }); }
});
