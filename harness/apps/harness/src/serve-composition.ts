/**
 * - 所有對話共用這一個葉子，組合行程只綁一次 thread，標籤是 {@link SERVE_THREAD_LABEL}；會話日誌照每次 `log_open` 拿到的編號分開寫。
 * - **一對起好之後 serve 才開始聽**（`ServeCompositionMode.beforeListen`）：網址印出來時橋已經接上。一對起不來，或 serve 交出之前橋就斷了，是啟動失敗。
 * - 收尾先收 serve（thread 的最後幾筆日誌還要經組合行程寫），再收一對。一對在自己的行程組，終端的 Ctrl-C 只打到 serve。
 * - 收一對時同時關兩支的 stdin；宿主照縮短的梯度（{@link SERVE_MCP_STOP_GRACE_MS}）收完 MCP server 才結束。
 *   `/readyz` 時間窗、等一對、強制收那一步的上限（{@link SERVE_DRAIN_BUDGET_MS}、{@link SERVE_PAIR_STOP_MS} 與 {@link SERVE_HOST_STOP_MS} 取大的、`MCP_COLLECT_MS`）
 *   加起來短於 serve 的收尾上限，由測試釘住；serve 收 thread 的時間不在內，加上它超過上限時走強制結束那一道。
 * - SIGHUP 走 SIGTERM 那一條收尾。
 *
 * @module
 */

import { writeSync } from 'node:fs';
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
import type { RunningServe, ServeCompositionMode, ServeInvocation } from './serve-run.js';

export const SERVE_THREAD_LABEL = 'serve';

const PAIR_EXIT_CLOSE_MS = 5_000;

/** serve 收自己時 `/readyz` 時間窗最多多久（`ops-endpoints.ts` 的 `drainMs` 上限，測試核對兩邊一致）。 */
export const SERVE_DRAIN_BUDGET_MS = 2_000;

/** 收一對時最多等組合行程多久（`startCliPair` 的 `stopMs`），過了就 SIGKILL 它那一組。CLI 照 15 秒。 */
export const SERVE_PAIR_STOP_MS = 1_000;

/**
 * 給宿主的 `--mcp-stop-grace-ms`：它收每台 MCP server 的梯度是「關 stdin 後等這麼久 → 整組 SIGTERM → 再等這麼久 → 整組 SIGKILL → 最多等 0.5 秒」。
 */
export const SERVE_MCP_STOP_GRACE_MS = 500;

/** 宿主的梯度最後一段：SIGKILL 之後等 `wait` 最多 0.5 秒，再加兩個 20 毫秒的輪詢間隔（`host/src/mcp/stdio.rs` 的 `KILL_WAIT`、`POLL`）。 */
export const HOST_LADDER_TAIL_MS = 540;

/** 收一對時最多等宿主多久（`startCliPair` 的 `hostStopMs`），要長過它的梯度；過了就照回報檔強制收。 */
export const SERVE_HOST_STOP_MS = 2_000;

/** serve 結束時一對還沒收完（收尾逾時強制結束這類），當場收掉時印的那一行。 */
export const PAIR_KILLED_ON_EXIT =
  '[組合行程] serve 結束時一對還沒收完，當場 SIGKILL 組合行程那一組、宿主回報的 MCP server 那幾組與宿主、刪掉暫存目錄';

export interface ServeCompositionInput {
  readonly argv: readonly string[];
  readonly invocation: ServeInvocation;
  readonly launch: CompositionLaunch;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  /** serve 交出之後橋斷時結束這個行程；呼叫之後不再回來。交出之前斷的不叫它，是啟動失敗。 */
  readonly exit: (code: number) => void;
  /** 只給測試用：換掉起一對的那一支。 */
  readonly start?: typeof startCliPair;
}

/**
 * 組合行程的位置：`NEXUS_COMPOSITION_BIN` 優先，否則設定列 `supervisorBinary` 旁邊的 `nexus-composition`；
 * 兩者都沒有回 `undefined`，交給 `startCliPair` 往上找監督行程。
 */
export function compositionBinary(
  launch: CompositionLaunch,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const fromEnv = env[COMPOSITION_BIN_ENV];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  return launch.supervisorBinary === undefined
    ? undefined
    : join(dirname(launch.supervisorBinary), COMPOSITION_BINARY_NAME);
}

/**
 * 起 serve 加一對；`--help` 時回 `undefined`（只印用法，不起一對）。
 *
 * @throws serve 起不來；組合行程或宿主找不到、起不來，或 `hello`／`ready`／`bound` 等不到（`startCliPair`）；serve 交出之前橋就斷了。
 * 拋出時一對已經收掉。
 */
export async function startServeComposition(
  input: ServeCompositionInput,
): Promise<RunningServe | undefined> {
  const { argv, invocation, launch, env, cwd } = input;
  let sessionLogRoot: string | undefined;
  try {
    sessionLogRoot = resolveSessionLogDir(invocation, cwd, env);
  } catch {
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
  const binary = compositionBinary(launch, env);
  const start = input.start ?? startCliPair;
  let pair: Awaited<ReturnType<typeof startCliPair>> | undefined;
  let running: RunningServe | undefined;
  // serve 交出之前橋斷了的退出碼：那時沒有東西可結束，判成啟動失敗。
  let lost: number | undefined;
  const failIfLost = (): void => {
    if (lost === undefined) return;
    throw new Error(`組合行程的橋在 serve 起好之前就斷了（代碼 ${String(lost)}）`);
  };

  const beforeListen: ServeCompositionMode['beforeListen'] = async ({ tree, warn }) => {
    try {
      pair = await start({
        tree,
        threadId: SERVE_THREAD_LABEL,
        env,
        hostPlugins,
        links,
        stopMs: SERVE_PAIR_STOP_MS,
        hostStopMs: SERVE_HOST_STOP_MS,
        mcpStopGraceMs: SERVE_MCP_STOP_GRACE_MS,
        ...(binary !== undefined && { binary }),
        ...(sessionLogRoot !== undefined && { sessionLogRoot }),
        log: warn,
        exit: async (code) => {
          if (running === undefined) {
            lost ??= code;
            return;
          }
          running.warn(`[組合行程] 橋斷了，serve 結束（${String(code)}）`);
          await Promise.race([
            running.close({ drain: false }).catch(() => undefined),
            new Promise<void>((resolve) => setTimeout(resolve, PAIR_EXIT_CLOSE_MS).unref()),
          ]);
          input.exit(code);
        },
      });
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\nmacOS 原生 serve 要 nexus-composition 與 nexus-host（docs/operations.md〈行程模型：single 與 per-thread〉）；沒編好就明講 --process-model single`,
        { cause: error },
      );
    }
    const started = pair;
    process.once('exit', () => {
      if (started.kill()) writeSync(2, `${PAIR_KILLED_ON_EXIT}\n`);
    });
    // 關掉終端視窗：沒有 handler 時 Node 被 SIGHUP 直接殺掉、`exit` 不發，一對的暫存目錄會留下；改走跟 SIGTERM 同一條收尾。
    process.on('SIGHUP', () => process.emit('SIGTERM', 'SIGTERM'));
    failIfLost();
  };

  let served: RunningServe | undefined;
  try {
    served = await runServe({
      argv,
      env,
      cwd,
      composition: {
        hostBridge: links.mcp.bridge(ABSENT_HOST_BRIDGE),
        ...(links.sessionLog !== undefined && { sessionLog: links.sessionLog }),
        beforeListen,
      },
    });
    if (served !== undefined && lost !== undefined) {
      await served.close({ drain: false }).catch(() => undefined);
      failIfLost();
    }
  } catch (error) {
    await pair?.close();
    throw error;
  }
  // `--help`：回呼沒跑過，沒有一對要收。
  if (served === undefined) return undefined;
  running = served;
  const handed = served;
  return {
    ...handed,
    close: async (options) => {
      try {
        await handed.close(options);
      } finally {
        await pair?.close();
      }
    },
  };
}
