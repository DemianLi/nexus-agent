/**
 * vitest worker 在父行程不在時自己結束（[#4427](https://github.com/DemianLi/nexus-agent/issues/4427)）：
 * 預載本身的行為，以及每一份 vitest 設定都接上它。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { orphanExitArgv } from '../../../../vitest.shared.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const PRELOAD = new URL('../../../../vitest.orphan-exit.mjs', import.meta.url).href;
const HARNESS = fileURLToPath(new URL('../../../', import.meta.url));

const temps = useTempDirs();
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
});

/**
 * 帶預載、帶 IPC 起一個 node。腳本跟 vitest 一樣把 `process.exit` 換成會拋錯的版本、接住沒人接的錯，之後一直活著（最多 30 秒）。
 */
async function worker(): Promise<{ child: ChildProcess; exitRecord: string }> {
  const exitRecord = join(temps.tempDir('nexus-orphan-'), 'exit');
  const script = `
    import { writeFileSync } from 'node:fs';
    process.on('exit', (code) => writeFileSync(${JSON.stringify(exitRecord)}, String(code)));
    process.exit = () => { throw new Error('process.exit unexpectedly called'); };
    process.on('uncaughtException', () => {});
    setTimeout(() => {}, 30_000);
    process.send('up');
  `;
  const child = spawn(
    process.execPath,
    ['--import', PRELOAD, '--input-type=module', '--eval', script],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  children.push(child);
  await new Promise((resolve) => child.once('message', resolve));
  return { child, exitRecord };
}

describe('vitest.orphan-exit.mjs', () => {
  it('父行程斷線：以 1 結束，`exit` 事件上的收尾有跑到', async () => {
    const { child, exitRecord } = await worker();
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.disconnect();
    expect(await exited).toBe(1);
    expect(existsSync(exitRecord)).toBe(true);
  }, 20_000);

  it('父行程還在：不結束', async () => {
    const { child } = await worker();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
  }, 20_000);
});

const projects = ['apps', 'packages', 'vendor']
  .flatMap((kind) => readdirSync(join(HARNESS, kind)).map((name) => join(HARNESS, kind, name)))
  .filter((dir) => existsSync(join(dir, 'package.json')));

const configs = projects.flatMap((dir) =>
  readdirSync(dir)
    .filter((name) => /^vitest.*\.config\.[cm]?[jt]s$/u.test(name))
    .map((name) => relative(HARNESS, join(dir, name))),
);

interface Plugin {
  readonly name?: string;
  readonly config?: () => { test?: { execArgv?: string[] } };
}

describe('接線', () => {
  it('這個 worker 裝著監聽', () => {
    expect(process.listeners('disconnect').map((listener) => listener.name)).toContain(
      'nexusOrphanExit',
    );
  });

  it('掃得到設定檔', () => {
    expect(configs.length).toBeGreaterThan(50);
    expect(configs).toContain(join('apps', 'harness', 'vitest.smoke.config.ts'));
    expect(configs).toContain(join('vendor', 'cordis', 'vitest.config.ts'));
  });

  it.each(configs)('%s 把預載放進 worker 的 execArgv', async (config) => {
    const loaded = (await import(/* @vite-ignore */ join(HARNESS, config))) as {
      default: { plugins?: unknown[] };
    };
    const plugins = (loaded.default.plugins ?? []).flat(2) as Plugin[];
    const added = plugins.flatMap((plugin) =>
      plugin.name === 'nexus:orphan-exit' ? (plugin.config?.().test?.execArgv ?? []) : [],
    );
    expect(added).toEqual(orphanExitArgv);
  });
});
