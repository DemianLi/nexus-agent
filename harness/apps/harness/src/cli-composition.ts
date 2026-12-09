/**
 * CLI 的組合模式（`--composition`）：CLI 自己扮監督行程那一側，起一個 `nexus-composition`，CLI 的 Node 行程自己當葉子。
 *
 * 跟 serve 的 `--composition` 走同一條組裝路：葉子的根是 `createLeafRoot`，掛列走 `createKernelLeaf` 經橋送進內核，
 * 橋與葉子這一側是 `startPairLeaf`，期望樹檔與組合行程的協定框都是監督行程用的那一份。不經 Cordis 樹。
 *
 * 日誌與 MCP 照今天：不帶 `--session-log-root`、`--host-socket`，會話日誌由這個 Node 行程寫，沒有宿主，MCP 的列也沒有。
 *
 * **存活**（#2568）：CLI 結束時關組合行程的 stdin，它收到 EOF 先卸葉子的整棵樹再結束；CLI 被殺，stdin 跟著斷，結果一樣。
 * 組合行程先死：橋斷，{@link startPairLeaf} 以 {@link BRIDGE_LOST_EXIT_CODE} 結束 CLI，不等這一輪。
 *
 * 理由與行程模型見 docs/operations.md〈CLI 的行程模型〉。
 *
 * @module
 */

import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { createKernelLeaf } from './kernel-leaf-host.js';
import { writeKernelTreeFile } from './kernel-tree.js';
import type { LeafTree } from './leaf-tree.js';
import { startPairLeaf } from './pair-leaf.js';
import { COMPOSITION_BINARY_NAME, findSupervisorBinary } from './process-launcher.js';
import {
  decodeConversationReport,
  encodeConversationCommand,
  frame,
  PROTOCOL_VERSION,
  takeFrames,
} from './supervisor-protocol.js';
import type { ConversationCommand, ConversationReport } from './supervisor-protocol.js';

/** 組合行程環境變數：指到 `nexus-composition` 的路徑；沒設就找監督行程旁邊那一支。 */
export const COMPOSITION_BIN_ENV = 'NEXUS_COMPOSITION_BIN';

/** 從起組合行程到綁好 thread，最多等多久。 */
export const COMPOSITION_STARTUP_MS = 30_000;
/** 關 stdin 之後最多等組合行程卸完樹、結束多久，過了就 SIGKILL。 */
export const COMPOSITION_STOP_MS = 15_000;

/** 橋斷了時 CLI 不等這一輪收完：內核沒了，這一輪的工具不會再有人接。 */
const NO_GRACE_MS = 0;

export interface CliPairOptions {
  /** 葉子薄層把列掛進去的那棵樹。 */
  readonly tree: LeafTree;
  /** 綁定的 thread。 */
  readonly threadId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly log: (line: string) => void;
  /** 橋斷了、連不上橋時結束這個行程；呼叫之後不再回來。測試換成記錄。 */
  readonly exit: (code: number) => void | Promise<void>;
  /** `nexus-composition` 的路徑；省略就照 {@link resolveCompositionBinary}。 */
  readonly binary?: string;
  /** 起到綁好最多等多久；省略就是 {@link COMPOSITION_STARTUP_MS}。測試縮短它。 */
  readonly startupMs?: number;
  /** 關 stdin 之後最多等多久；省略就是 {@link COMPOSITION_STOP_MS}。測試縮短它。 */
  readonly stopMs?: number;
}

export interface CliPair {
  /** 關 stdin、等組合行程收完；超時 SIGKILL。叫幾次都一樣。 */
  close(): Promise<void>;
}

/**
 * 找 `nexus-composition`：環境變數優先，否則監督行程旁邊（跟 serve 的啟動器同一個位置）。
 *
 * @throws 兩條路都找不到。
 */
export function resolveCompositionBinary(env: NodeJS.ProcessEnv): string {
  const fromEnv = env[COMPOSITION_BIN_ENV];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  const supervisor = findSupervisorBinary();
  if (supervisor === undefined) {
    throw new Error(
      `找不到組合行程：${COMPOSITION_BIN_ENV} 沒設，也找不到監督行程（它旁邊才有 ${COMPOSITION_BINARY_NAME}）`,
    );
  }
  return join(dirname(supervisor), COMPOSITION_BINARY_NAME);
}

/**
 * 起一對：起組合行程、這個行程連橋當葉子、綁 thread；回來時橋上已經 `attach`，之後讀清單的 `v2` 列經橋送進內核。
 *
 * @throws 起不來、30 秒內沒綁好，或組合行程在綁好之前結束——訊息附組合行程的 stderr。
 */
export async function startCliPair(options: CliPairOptions): Promise<CliPair> {
  const { tree, threadId, env, log } = options;
  const startupMs = options.startupMs ?? COMPOSITION_STARTUP_MS;
  const stopMs = options.stopMs ?? COMPOSITION_STOP_MS;
  const dir = mkdtempSync(join(tmpdir(), 'nxc-'));
  const treeFile = join(dir, 'tree.json');
  writeKernelTreeFile(treeFile);
  const pairSocket = join(dir, 'pair.sock');
  const child: ChildProcessWithoutNullStreams = spawn(
    options.binary ?? resolveCompositionBinary(env),
    [
      '--socket',
      join(dir, 'front.sock'),
      '--pair-socket',
      pairSocket,
      '--leaf-socket',
      join(dir, 'leaf.sock'),
      '--tree',
      treeFile,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'], env },
  );
  const stderr: string[] = [];
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')));
  const reports: ConversationReport['type'][] = [];
  let pending: Buffer = Buffer.alloc(0);
  child.stdout.on('data', (chunk: Buffer) => {
    const taken = takeFrames(Buffer.concat([pending, chunk]));
    pending = taken.rest;
    for (const payload of taken.frames) reports.push(decodeConversationReport(payload).type);
  });
  const exited = new Promise<number | null>((resolve) => {
    child.once('error', (error) => {
      stderr.push(error.message);
      resolve(null);
    });
    child.once('exit', (code) => resolve(code));
  });
  let stopped = false;
  // 自己關的收尾：橋斷與卸樹是預期的，不是故障，不出聲、不結束行程。
  let closing: Promise<void> | undefined;
  const quiet =
    <A extends unknown[]>(run: (...args: A) => void | Promise<void>) =>
    (...args: A): void | Promise<void> =>
      closing === undefined ? run(...args) : undefined;
  void exited.then(() => {
    stopped = true;
  });
  const send = (command: ConversationCommand): void => {
    child.stdin.write(frame(encodeConversationCommand(command)));
  };
  const stop = async (): Promise<void> => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), stopMs);
    try {
      await exited;
    } finally {
      clearTimeout(timer);
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const diagnose = (): string => stderr.join('').trim();
  const until = async (what: string, seen: (type: ConversationReport['type']) => boolean) => {
    const deadline = Date.now() + startupMs;
    while (!reports.some(seen)) {
      if (stopped) throw new Error(`組合行程在${what}之前結束了：${diagnose()}`);
      if (Date.now() > deadline) throw new Error(`等不到${what}：${diagnose()}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  // 對監督行程這一側：`bind` 之後葉子的 `attach` 走到這裡，這個行程什麼都不用等，答應就是了。
  let attached = false;
  try {
    send({ type: 'hello', version: PROTOCOL_VERSION, token: 'cli', modelRequests: 0 });
    await until('組合行程的 hello', (type) => type === 'hello');
    send({ type: 'leaf', pid: process.pid });
    await startPairLeaf({
      socketPath: pairSocket,
      control: {
        bind: () => {
          attached = true;
          return Promise.resolve({ ok: true });
        },
        get attached() {
          return attached;
        },
        // 自己收尾時橋斷是預期的：回閒著，橋斷的處理不排計時器等這一輪（排了會讓行程多撐 0.5 秒才結束）。
        isIdle: () => closing !== undefined,
        stopAdmission: () => undefined,
      },
      kernel: (report, commit, take) =>
        createKernelLeaf(tree, report, commit, quiet(log), undefined, take),
      log: quiet(log),
      exit: quiet(options.exit),
      graceMs: NO_GRACE_MS,
    });
    await until('組合行程的 ready', (type) => type === 'ready');
    send({ type: 'bind', threadId });
    await until('組合行程的 bound', (type) => type === 'bound');
  } catch (error) {
    await stop();
    throw error;
  }
  return { close: () => (closing ??= stop()) };
}
