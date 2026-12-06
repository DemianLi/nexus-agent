/**
 * 建帳號的命令列入口：用法錯、規則拒收、密碼只從終端或標準輸入讀、輸出不印密碼。
 */

import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { runAccountCli } from './account-cli.js';
import { ACCOUNTS_FILE } from './accounts/account-file.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { HARNESS_VERSION } from './harness-version.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const { tempDir } = useTempDirs();
const PASSWORD = 'cli-password-0001';

function run(argv: string[], password = PASSWORD) {
  const home = tempDir('nexus-account-cli-');
  const out: string[] = [];
  const err: string[] = [];
  return {
    home,
    out,
    err,
    exec: (more: string[] = argv) =>
      runAccountCli({
        argv: more,
        env: { [HARNESS_HOME_ENV]: home },
        readPassword: () => Promise.resolve(password),
        printer: { log: (line) => out.push(line), error: (line) => err.push(line) },
      }),
  };
}

describe('account add', () => {
  it('建好的帳號在帳號檔裡（0600），輸出不印密碼', async () => {
    const rig = run([]);
    expect(await rig.exec(['add', '--id', 'admin', '--role', 'developer-admin'])).toBe(0);
    expect(rig.out).toEqual(['已建帳號 admin（developer-admin）。']);
    const file = join(rig.home, ACCOUNTS_FILE);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('"role": "developer-admin"');
    expect(text).not.toContain(PASSWORD);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    expect([...rig.out, ...rig.err].join('\n')).not.toContain(PASSWORD);
  });

  it('三種角色都建得出來（測試、冒煙、e2e 用它建帳號）', async () => {
    const rig = run([]);
    for (const role of ['user', 'buyer-admin', 'developer-admin']) {
      expect(await rig.exec(['add', '--id', `u-${role}`, '--role', role])).toBe(0);
    }
  });

  it('密碼不合規則、帳號已存在、id 不合格：退出碼 1，訊息不帶密碼', async () => {
    const short = run([], 'short');
    expect(await short.exec(['add', '--id', 'admin', '--role', 'user'])).toBe(1);
    expect(short.err.join('\n')).toContain('太短');
    expect(short.err.join('\n')).not.toContain('short\n');

    const twice = run([]);
    await twice.exec(['add', '--id', 'admin', '--role', 'user']);
    expect(await twice.exec(['add', '--id', 'admin', '--role', 'user'])).toBe(1);
    expect(twice.err.join('\n')).toContain('已經存在');

    const bad = run([]);
    expect(await bad.exec(['add', '--id', 'Not Valid', '--role', 'user'])).toBe(1);
  });

  it('用法錯回 2：沒給 id 或角色、角色不認得、多的位置參數（密碼不能寫在命令列上）', async () => {
    const rig = run([]);
    expect(await rig.exec(['add', '--role', 'user'])).toBe(2);
    expect(await rig.exec(['add', '--id', 'a'])).toBe(2);
    expect(await rig.exec(['add', '--id', 'a', '--role', 'root'])).toBe(2);
    expect(await rig.exec(['add', 'hunter2-hunter2', '--id', 'a', '--role', 'user'])).toBe(2);
    expect(await rig.exec(['add', '--id', 'a', '--role', 'user', '--password', 'x'])).toBe(2);
    expect(await rig.exec(['remove', '--id', 'a', '--role', 'user'])).toBe(2);
    expect(rig.err.join('\n')).not.toContain('hunter2');
    expect(() => statSync(join(rig.home, ACCOUNTS_FILE))).toThrow();
  });

  it('--help 與 --version', async () => {
    const rig = run([]);
    expect(await rig.exec(['--help'])).toBe(0);
    expect(rig.out[0]).toContain('用法：account add');
    expect(await rig.exec(['--version'])).toBe(0);
    expect(rig.out.at(-1)).toBe(HARNESS_VERSION);
  });

  it('規則讀有效的清單：patch 把最短長度調高，原本過得了的密碼就被拒', async () => {
    const rig = run([]);
    const patch = join(rig.home, 'policy.yml');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(patch, '- id: account-policy\n  config:\n    minPasswordLength: 30\n');
    expect(await rig.exec(['add', '--id', 'a', '--role', 'user', '--patch', patch])).toBe(1);
    expect(rig.err.join('\n')).toContain('太短');
  });
});

describe('標準輸入不是終端：整個標準輸入就是密碼（真的起一個行程）', () => {
  it('管線進來的密碼建得出帳號，結尾的換行不算密碼的一部分，輸出沒有密碼', async () => {
    const home = tempDir('nexus-account-cli-proc-');
    const entry = fileURLToPath(new URL('./account-cli.ts', import.meta.url));
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', entry, 'add', '--id', 'admin', '--role', 'developer-admin'],
      { env: { ...process.env, [HARNESS_HOME_ENV]: home }, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stdin.end(`${PASSWORD}\n`);
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    expect(code).toBe(0);
    expect(output).toContain('已建帳號 admin');
    expect(output).not.toContain(PASSWORD);

    const { AccountStore } = await import('./accounts/account-store.js');
    const { testPolicy } = await import('./accounts/account.fixture.js');
    const store = AccountStore.load(join(home, ACCOUNTS_FILE), { policy: testPolicy() });
    expect(await store.authenticate('admin', PASSWORD)).toMatchObject({ kind: 'ok' });
  }, 70_000);
});
