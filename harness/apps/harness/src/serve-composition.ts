/**
 * macOS 原生 serve 的開發路徑（`process-launcher.ts` 的 `composition`）：一般的 serve（登入、網頁、營運端點照舊），
 * 根是葉子的根，這個行程自己當唯一的葉子，起一個組合行程加一個宿主（`cli-composition.ts` 的 `startCliPair`，跟 CLI 的
 * `--composition` 同一套），不起監督行程、不經 Cordis。
 *
 * - 所有對話共用這一個葉子，組合行程只綁一次 thread，標籤是 {@link SERVE_THREAD_LABEL}；會話日誌照每次 `log_open` 拿到的編號分開寫。
 * - 先起 serve（根等橋，`bridgeLater`），拿到葉子的樹再起一對；一對起不來就收掉 serve、拋。
 * - 收尾先收 serve（thread 的最後幾筆日誌還要經組合行程寫），再收一對。
 * - 橋斷（組合行程死了）：收 serve（最多 {@link PAIR_EXIT_CLOSE_MS}），以組合行程給的碼結束，不留一台沒有內核的 serve。
 *
 * @module
 */

import { dirname, join } from 'node:path';

import { ABSENT_HOST_BRIDGE } from '@nexus/host-bridge';

import { resolveSessionLogDir } from './assembly-root.js';
import { COMPOSITION_BIN_ENV, createCliPairLinks, startCliPair } from './cli-composition.js';
import {
  COMPOSITION_BINARY_NAME,
  compositionHostPlugins,
  type CompositionLaunch,
} from './process-launcher.js';
import { runServe } from './serve-run.js';
import type { RunningServe, ServeInvocation } from './serve-run.js';

/** 組合行程綁的 thread 標籤（宿主身分表上也是這個）。 */
export const SERVE_THREAD_LABEL = 'serve';

/** 橋斷之後最多等 serve 收尾多久。 */
const PAIR_EXIT_CLOSE_MS = 5_000;

export interface ServeCompositionInput {
  readonly argv: readonly string[];
  readonly invocation: ServeInvocation;
  readonly launch: CompositionLaunch;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  /** 橋斷時結束這個行程；呼叫之後不再回來。 */
  readonly exit: (code: number) => void;
}

function compositionBinary(launch: CompositionLaunch, env: NodeJS.ProcessEnv): string | undefined {
  const fromEnv = env[COMPOSITION_BIN_ENV];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  return launch.supervisorBinary === undefined
    ? undefined
    : join(dirname(launch.supervisorBinary), COMPOSITION_BINARY_NAME);
}

/**
 * 起 serve 加一對；`--help` 時回 `undefined`（只印用法，不起一對）。
 *
 * @throws serve 起不來；組合行程或宿主找不到、起不來，或 `hello`／`ready`／`bound` 等不到（`startCliPair`）。
 */
export async function startServeComposition(
  input: ServeCompositionInput,
): Promise<RunningServe | undefined> {
  const { argv, invocation, launch, env, cwd } = input;
  let sessionLogRoot: string | undefined;
  try {
    sessionLogRoot = resolveSessionLogDir(invocation, cwd, env);
  } catch {
    // 解不出來：落盤也解不出同一個根，`runServe` 會報同一個錯；這裡不給組合行程日誌根。
    sessionLogRoot = undefined;
  }
  const hostPlugins = compositionHostPlugins({
    argv,
    flag: undefined,
    env,
    platform: process.platform,
    cwd,
  });
  const links = createCliPairLinks(sessionLogRoot !== undefined);
  const running = await runServe({
    argv,
    env,
    cwd,
    composition: {
      hostBridge: links.mcp.bridge(ABSENT_HOST_BRIDGE),
      ...(links.sessionLog !== undefined && { sessionLog: links.sessionLog }),
    },
  });
  if (running === undefined) return undefined;
  const tree = running.kernelTree;
  if (tree === undefined) {
    await running.close({ drain: false });
    throw new Error('serve 的根不是葉子的根，接不上組合行程');
  }
  const binary = compositionBinary(launch, env);
  let pair: Awaited<ReturnType<typeof startCliPair>>;
  try {
    pair = await startCliPair({
      tree,
      threadId: SERVE_THREAD_LABEL,
      env,
      hostPlugins,
      links,
      ...(binary !== undefined && { binary }),
      ...(sessionLogRoot !== undefined && { sessionLogRoot }),
      log: (line) => running.warn(line),
      exit: async (code) => {
        running.warn(`[組合行程] 橋斷了，serve 結束（${String(code)}）`);
        await Promise.race([
          running.close({ drain: false }).catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, PAIR_EXIT_CLOSE_MS).unref()),
        ]);
        input.exit(code);
      },
    });
  } catch (error) {
    await running.close({ drain: false }).catch(() => undefined);
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\nmacOS 原生 serve 要 nexus-composition 與 nexus-host（docs/operations.md〈行程模型：single 與 per-thread〉）；沒編好就明講 --process-model single`,
      { cause: error },
    );
  }
  return {
    ...running,
    close: async (options) => {
      try {
        await running.close(options);
      } finally {
        await pair.close();
      }
    },
  };
}
