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

/** 起組合行程到綁好 thread 的每一步（`hello`、`ready`、`bound`）各最多等多久；不是三步加起來的上限。 */
export const COMPOSITION_STARTUP_MS = 30_000;
/** 關 stdin 之後最多等組合行程卸完樹、結束多久，過了就 SIGKILL。 */
export const COMPOSITION_STOP_MS = 15_000;

const NO_GRACE_MS = 0;

export interface CliPairOptions {
  /** 葉子薄層把列掛進去的那棵樹。 */
  readonly tree: LeafTree;
  readonly threadId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly log: (line: string) => void;
  /** 橋斷了、連不上橋時結束這個行程；呼叫之後不再回來。 */
  readonly exit: (code: number) => void | Promise<void>;
  /** `nexus-composition` 的路徑；省略就照 {@link resolveCompositionBinary}。 */
  readonly binary?: string;
  /** 起到綁好每一步最多等多久；省略就是 {@link COMPOSITION_STARTUP_MS}。 */
  readonly startupMs?: number;
  /** 關 stdin 之後最多等多久；省略就是 {@link COMPOSITION_STOP_MS}。 */
  readonly stopMs?: number;
}

export interface CliPair {
  /** 關 stdin、等組合行程收完；超時 SIGKILL。叫幾次都一樣。叫過之後橋斷不再呼叫 `log`、`exit`。 */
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
 * @throws 起不來、`hello`／`ready`／`bound` 任一步在 `startupMs` 內等不到，或組合行程在綁好之前結束——訊息附組合行程的 stderr。
 */
export async function startCliPair(options: CliPairOptions): Promise<CliPair> {
  const { tree, threadId, env, log } = options;
  const startupMs = options.startupMs ?? COMPOSITION_STARTUP_MS;
  const stopMs = options.stopMs ?? COMPOSITION_STOP_MS;
  const binary = options.binary ?? resolveCompositionBinary(env);
  const dir = mkdtempSync(join(tmpdir(), 'nxc-'));
  const treeFile = join(dir, 'tree.json');
  writeKernelTreeFile(treeFile);
  const pairSocket = join(dir, 'pair.sock');
  const child: ChildProcessWithoutNullStreams = spawn(
    binary,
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
        isIdle: () => closing !== undefined,
        stopAdmission: () => undefined,
      },
      kernel: (report, commit, take) =>
        createKernelLeaf(tree, report, commit, quiet(log), undefined, take),
      log: quiet(log),
      exit: quiet((code) => {
        rmSync(dir, { recursive: true, force: true });
        return options.exit(code);
      }),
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
