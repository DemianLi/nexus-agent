/**
 * `bench` 起被量的 serve：建好的產物 `node lib/serve.js --process-model single`，模型是腳本，不打任何端點。
 */

import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { servePid, signalServe, spawnServe, stopServe } from '../src/spawn-serve.js';

const SERVE_ENTRY = fileURLToPath(new URL('../lib/serve.js', import.meta.url));
const PROBE = fileURLToPath(new URL('./probe.mjs', import.meta.url));
const LISTENING_URL = /nexus-agent 在 (http:\/\/127\.0\.0\.1:\d+)\//;
const SAMPLE = /^NEXUS_BENCH (.*)$/gm;
const WAIT_MS = 90_000;
/** 被量的入口該長什麼樣。跟起 serve 用的那個常數分開寫，換掉那一個時這裡才看得出來。 */
const BUILT_ENTRY_SUFFIX = join('apps', 'harness', 'lib', 'serve.js');

export interface MemorySample {
  /** serve 行程自己回報的入口（`process.argv[1]`）。 */
  readonly entry: string;
  readonly heapUsed: number;
  readonly external: number;
}

export interface BenchServe {
  readonly url: string;
  /** `NEXUS_AGENT_HOME`。 */
  readonly home: string;
  /** 看到起動網址的那一刻（`performance.now()`）。 */
  readonly listeningAt: number;
  /** 強制回收後的記憶體。回報的入口不是 `lib/serve.js` 就拋。 */
  sample(): Promise<MemorySample>;
  close(): Promise<void>;
}

export interface BenchServeOptions {
  /** 工作目錄與 home 放在這底下；呼叫端建、呼叫端刪。同一個 `dir` 再起一次讀得到上一次的帳號與日誌。 */
  readonly dir: string;
  /** 腳本模型回的那一句。 */
  readonly reply: string;
  /** 同一條 thread 上能跑幾輪（腳本用完之後的那一輪會失敗），預設 1。 */
  readonly turns?: number;
  /** 多疊的 patch 列。 */
  readonly patch?: string;
  readonly args?: readonly string[];
}

export async function startBenchServe(options: BenchServeOptions): Promise<BenchServe> {
  if (!existsSync(SERVE_ENTRY)) {
    throw new Error(`沒有建好的產物 ${SERVE_ENTRY}。先在 repo 根跑：pnpm run build:lib`);
  }
  const { dir } = options;
  const home = join(dir, 'harness-home');
  await mkdir(home, { recursive: true });
  const patch = join(dir, 'bench.patch.yml');
  await writeFile(
    patch,
    `- insert:
    - id: bench-script
      name: '@nexus/plugin-model-script'
      config: ${JSON.stringify({
        turns: Array.from({ length: options.turns ?? 1 }, () => ({ content: options.reply })),
      })}
- id: agent-default-model
  config:
    provider: bench-script
${options.patch ?? ''}`,
    'utf8',
  );
  const leash = spawnServe(
    [
      '--expose-gc',
      '--import',
      pathToFileURL(PROBE).href,
      SERVE_ENTRY,
      '--port',
      '0',
      '--process-model',
      'single',
      '--patch',
      patch,
      ...(options.args ?? []),
    ],
    { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, NEXUS_AGENT_HOME: home } },
  );
  const pid = servePid(leash);
  const close = (): Promise<void> => stopServe(leash);

  let output = '';
  const watchers = new Set<() => void>();
  const read = (chunk: Buffer): void => {
    output += chunk.toString();
    for (const watcher of watchers) watcher();
  };
  leash.stdout.on('data', read);
  leash.stderr.on('data', read);

  function waitFor<T>(what: string, find: () => T | undefined): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const fail = (reason: string): void => {
        done();
        reject(new Error(`${reason}（在等${what}）：\n${output.slice(-4000)}`));
      };
      const check = (): void => {
        const found = find();
        if (found === undefined) return;
        done();
        resolve(found);
      };
      const exited = (): void => fail('serve 先結束了');
      const timer = setTimeout(() => fail('等太久'), WAIT_MS);
      const done = (): void => {
        clearTimeout(timer);
        watchers.delete(check);
        leash.off('close', exited);
      };
      watchers.add(check);
      leash.once('close', exited);
      check();
    });
  }

  try {
    const url = await waitFor('起動網址', () => LISTENING_URL.exec(output)?.[1]);
    const listeningAt = performance.now();
    if (output.includes('patch：找不到')) throw new Error(`patch 沒套上：\n${output}`);
    const serve = await pid;
    const sample = async (): Promise<MemorySample> => {
      const seen = [...output.matchAll(SAMPLE)].length;
      signalServe(serve, 'SIGUSR2');
      const sampled = await waitFor('記憶體讀數', () => {
        const all = [...output.matchAll(SAMPLE)];
        return all.length > seen ? (JSON.parse(all.at(-1)![1]!) as MemorySample) : undefined;
      });
      if (!sampled.entry.endsWith(BUILT_ENTRY_SUFFIX)) {
        throw new Error(`被量的入口是 ${sampled.entry}，不是建好的 ${BUILT_ENTRY_SUFFIX}`);
      }
      return sampled;
    };
    return { url, home, listeningAt, sample, close };
  } catch (error: unknown) {
    await close();
    throw error;
  }
}
