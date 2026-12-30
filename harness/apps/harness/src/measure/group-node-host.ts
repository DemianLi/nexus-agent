/**
 * 量具：一個 Node 行程放 k 格對話，每一格是現成的 `runServe`（`conversation` 模式）＋ `ConversationControl` ＋ `startPairLeaf`，
 * 各接一個真的 `nexus-composition`。一格怎麼接照 `conversation-process.ts` 的 `main()`，不同的只有這幾處：
 *
 * - 控制通道不是 stdin／stdout，每格一條 Unix socket（`ctl`），對面是扮演監督行程的 `group-node-driver.ts`。
 * - `exit` 不 `process.exit`，只收那一格。收尾上限沿用產品的 5 秒：到了就回報逾時，但東西還留在行程裡，沒有別的辦法硬收。
 * - 致命例外整個行程只有一份：任何一格的 unhandled rejection 照產品的 fail-loud 以 1 結束。
 *
 * 指令走 IPC，由 `group-node-driver.ts` 送。
 *
 * @module
 */

import { createRequire, syncBuiltinESMExports } from 'node:module';
import { createConnection } from 'node:net';
import type { Socket } from 'node:net';
import { totalmem } from 'node:os';
import { PerformanceObserver, monitorEventLoopDelay, performance } from 'node:perf_hooks';
import v8 from 'node:v8';
import vm from 'node:vm';

import {
  ABSENT_HOST_BRIDGE,
  PairClient,
  type HostBridge,
  type HostClient,
} from '@nexus/host-bridge';
import type { HostCaller } from '@nexus/plugin-mcp';

import { APPROVAL_CALLS_IN_FLIGHT } from '../composition-approval.js';
import { createCompositionMcpLink } from '../composition-mcp-bridge.js';
import { createSessionLogLink } from '../composition-session-store.js';
import { ConversationControl } from '../conversation-control.js';
import { connectHost, createConversationHostBridge, parseHostSocketArg } from '../host-client.js';
import { createKernelLeaf } from '../kernel-leaf-host.js';
import { startPairLeaf } from '../pair-leaf.js';
import { openPeerSocketAuth } from '../peer-socket-auth.js';
import { runServe } from '../serve-run.js';
import { defaultLogBudgetBytes } from '../session-log-budget.js';
import { SupervisorRequestGate } from '../supervisor-request-gate.js';

const POLL_MS = 1_000;
const HEARTBEAT_MS = 1_000;
const CLOSE_LIMIT_MS = 5_000;

type Command =
  | {
      readonly op: 'open';
      readonly id: number;
      readonly slot: number;
      readonly ctl: string;
      readonly argv: string[];
    }
  | {
      readonly op: 'stats' | 'gc' | 'eld-start' | 'eld-read' | 'gc-start' | 'gc-read';
      readonly id: number;
    }
  | { readonly op: 'block'; readonly id: number; readonly ms: number };

const say = (message: Record<string, unknown>): void => void process.send?.(message);

/**
 * 同 `conversation-process.ts` 的 `parseConversationArgs`。不 import 那一支：兩個入口共用它，打包就把它搬進 chunk，
 * 它的 `import.meta.main` 永遠不成立，對照那一臂的對話行程一起來就結束。
 */
function parseArgs(argv: readonly string[]) {
  const valueOf = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index === -1 ? undefined : argv[index + 1];
  };
  const socketPath = valueOf('--socket');
  if (socketPath === undefined) throw new Error('要 --socket');
  const kernel = argv.includes('--kernel') ? (true as const) : undefined;
  const compositionSessionLog = argv.includes('--composition-session-log');
  const serveArgv = argv.filter(
    (arg, index) =>
      !['--socket', '--pair-socket', '--kernel', '--composition-session-log'].includes(arg) &&
      !['--socket', '--pair-socket'].includes(argv[index - 1] ?? ''),
  );
  return {
    socketPath,
    pairSocketPath: valueOf('--pair-socket'),
    kernel,
    compositionSessionLog,
    serveArgv,
  };
}

/** 同 `conversation-process.ts` 沒有匯出的 `lateMounting`。 */
function lateMounting(bridge: HostBridge): HostBridge {
  const marked: HostBridge & Pick<HostCaller, 'lateMount'> = {
    call: (service, method, payload, options) => bridge.call(service, method, payload, options),
    onReady: (listener) => bridge.onReady(listener),
    onEvent: (service, listener) => bridge.onEvent(service, listener),
    lateMount: true,
  };
  return marked;
}

const connected = (path: string): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });

async function openSlot(slot: number, ctl: string, argv: readonly string[]): Promise<void> {
  const channel = await connected(ctl);
  const log = (line: string): void => console.error(`[格 ${String(slot)}] ${line}`);
  channel.on('error', (error) => log(`控制通道：${error.message}`));
  const {
    socketPath,
    pairSocketPath,
    kernel,
    compositionSessionLog,
    serveArgv: rest,
  } = parseArgs(argv);
  const { hostSocket, rest: serveArgv } = parseHostSocketArg(rest);
  const auth = await openPeerSocketAuth(socketPath);
  const hostBridge = createConversationHostBridge(hostSocket);
  const mcp = kernel === undefined ? undefined : createCompositionMcpLink();
  const bridge =
    mcp === undefined ? hostBridge?.bridge : mcp.bridge(hostBridge?.bridge ?? ABSENT_HOST_BRIDGE);
  const serveHostBridge = bridge === undefined ? undefined : lateMounting(bridge);
  const bound: { control?: ConversationControl } = {};
  const sessionLog = compositionSessionLog ? createSessionLogLink() : undefined;
  const approval: { link?: ReturnType<typeof createSessionLogLink> } = {};
  const gate: { current?: SupervisorRequestGate } = {};
  const running = await runServe({
    argv: serveArgv,
    log,
    conversation: {
      socketPath,
      auth,
      boundThread: () => bound.control?.boundThread,
      onTurn: (threadId, phase) => bound.control?.turn(threadId, phase),
      ...(serveHostBridge !== undefined && { hostBridge: serveHostBridge }),
      ...(kernel !== undefined && { kernel }),
      ...(sessionLog !== undefined && { sessionLog }),
      ...(pairSocketPath !== undefined && {
        approval: () => (approval.link ??= createSessionLogLink(APPROVAL_CALLS_IN_FLIGHT)),
      }),
      requestGate: (warn) => (gate.current = new SupervisorRequestGate(warn)),
    },
  });
  if (running?.conversationHandler === undefined) throw new Error('runServe 沒有交出 handler');
  let host: HostClient | undefined;
  let pair: PairClient | undefined;
  let closing: Promise<void> | undefined;
  const closeSlot = (why: string, drain: boolean): Promise<void> =>
    (closing ??= (async () => {
      const t0 = performance.now();
      control.close();
      host?.close();
      let failure: string | undefined;
      const done = running.close({ drain }).then(
        () => true,
        (error: unknown) => {
          failure = error instanceof Error ? error.message : String(error);
          return true;
        },
      );
      const limit = new Promise<false>((resolve) => {
        setTimeout(() => resolve(false), CLOSE_LIMIT_MS).unref();
      });
      const settled = await Promise.race([done, limit]);
      keepDispatcher();
      // 產品靠行程結束關橋；這裡行程還在，要自己關，不然組合行程看不到葉子走了。
      pair?.close();
      channel.destroy();
      say({ event: 'slot-closed', slot, why, settled, ms: performance.now() - t0, failure });
      if (!settled) {
        void done.then(() => {
          keepDispatcher();
          say({ event: 'slot-late', slot, ms: performance.now() - t0 });
        });
      }
    })());
  const control: ConversationControl = new ConversationControl({
    input: channel,
    output: channel,
    handler: running.conversationHandler,
    now: Date.now,
    pollMs: POLL_MS,
    heartbeatMs: HEARTBEAT_MS,
    onEnd: () => void closeSlot('eof', true),
    warn: log,
    ...(gate.current !== undefined && { requestGate: gate.current }),
    onHostToken: (token) => {
      host = connectHost({ hostSocket, token, log, bridge: hostBridge });
    },
  });
  bound.control = control;
  control.ready();
  const kernelTree = running.kernelTree;
  await startPairLeaf({
    socketPath: pairSocketPath,
    control,
    ...(sessionLog !== undefined && { sessionLog }),
    ...(approval.link !== undefined && { approval: approval.link }),
    ...(mcp !== undefined && { mcp }),
    ...(kernelTree !== undefined && {
      kernel: (report, commit, take) =>
        createKernelLeaf(kernelTree, report, commit, log, undefined, take),
    }),
    connect: async (options) => (pair = await PairClient.connect(options)),
    log,
    exit: (code) => closeSlot(`exit ${String(code)}`, false),
  });
}

/**
 * `installGlobalProxy`（`nexus-core/src/http-proxy/install.ts`）以「一個行程只裝一次」為前提：第二格起各換一個全域派送器，
 * 關的時候還原成自己裝之前的那一個，那一個可能已經跟著別格關掉。`GN_DISPATCHER=shared` 時每次開關之後都放回第一格之前的那一個，
 * 讓放掉幾格之後還量得下去；沒設就是產品原樣。
 */
const undici = createRequire(
  new URL('../../../../packages/nexus-core/package.json', import.meta.url),
)('undici') as { getGlobalDispatcher(): unknown; setGlobalDispatcher(next: unknown): void };
const firstDispatcher = undici.getGlobalDispatcher();
function keepDispatcher(): void {
  if (process.env.GN_DISPATCHER === 'shared') undici.setGlobalDispatcher(firstDispatcher);
}

const eld = monitorEventLoopDelay({ resolution: 10 });

/**
 * 產品算會話日誌額度的那一刻讀到什麼：`session-log-budget.ts` 的 `readMemory()` 叫 `getHeapStatistics()`，在這裡看著它的回值，不改它。
 * 額度本身產品只在拒收的訊息裡印，打得開的那幾次只有這樣拿得到；算式用產品的 `defaultLogBudgetBytes`。
 */
const heapStatistics = v8.getHeapStatistics;
v8.getHeapStatistics = () => {
  const heap = heapStatistics();
  if (new Error('誰叫的').stack?.includes('readMemory') === true) {
    const constrained = process.constrainedMemory();
    const host = totalmem();
    say({
      event: 'budget',
      at: Date.now(),
      heapLimit: heap.heap_size_limit,
      heapUsed: heap.used_heap_size,
      budgetBytes: defaultLogBudgetBytes({
        memoryLimitBytes: constrained > 0 && constrained < host ? constrained : host,
        rssBytes: process.memoryUsage.rss(),
        heapLimitBytes: heap.heap_size_limit,
        heapUsedBytes: heap.used_heap_size,
      }),
    });
  }
  return heap;
};
syncBuiltinESMExports();

setInterval(() => {
  const { heapUsed, heapTotal, external, arrayBuffers } = process.memoryUsage();
  say({ event: 'sample', at: Date.now(), heapUsed, heapTotal, external, arrayBuffers });
}, 250).unref();

/** GC：Node 的 `gc` 條目，`kind` 1 是小回收、4 是大回收、8 是增量標記的一步、16 是弱回呼。 */
const collected = { count: 0, totalMs: 0, maxMs: 0, major: 0, majorMs: 0, minor: 0, minorMs: 0 };
const note = (entries: readonly { duration: number; detail?: unknown }[]): void => {
  for (const { duration, detail } of entries) {
    collected.count += 1;
    collected.totalMs += duration;
    collected.maxMs = Math.max(collected.maxMs, duration);
    const { kind } = detail as { kind: number };
    if (kind === 4) {
      collected.major += 1;
      collected.majorMs += duration;
    } else if (kind === 1) {
      collected.minor += 1;
      collected.minorMs += duration;
    }
  }
};
const observer = new PerformanceObserver((list) => note(list.getEntries()));
observer.observe({ entryTypes: ['gc'] });

function stats(): Record<string, unknown> {
  const handles: Record<string, number> = {};
  for (const name of process.getActiveResourcesInfo()) handles[name] = (handles[name] ?? 0) + 1;
  const listeners: Record<string, number> = {};
  for (const name of process.eventNames()) listeners[String(name)] = process.listenerCount(name);
  const heap = heapStatistics();
  return {
    heapUsed: heap.used_heap_size,
    heapTotal: heap.total_heap_size,
    heapLimit: heap.heap_size_limit,
    external: heap.external_memory,
    contexts: heap.number_of_native_contexts,
    detached: heap.number_of_detached_contexts,
    handles,
    listeners,
    cpu: process.cpuUsage(),
  };
}

let collect: (() => void) | undefined;
function gc(): void {
  if (collect === undefined) {
    v8.setFlagsFromString('--expose-gc');
    collect = vm.runInNewContext('gc') as () => void;
  }
  collect();
  collect();
}

async function run(command: Command): Promise<unknown> {
  switch (command.op) {
    case 'open':
      return openSlot(command.slot, command.ctl, command.argv).then(keepDispatcher);
    case 'stats':
      return stats();
    case 'gc':
      gc();
      return stats();
    case 'eld-start':
      eld.enable();
      eld.reset();
      return undefined;
    case 'eld-read':
      return { maxMs: eld.max / 1e6, p99Ms: eld.percentile(99) / 1e6 };
    case 'gc-start':
      note(observer.takeRecords());
      for (const key of Object.keys(collected) as (keyof typeof collected)[]) collected[key] = 0;
      return undefined;
    case 'gc-read':
      // 條目排在下一個 tick 才進觀察者。
      await new Promise((resolve) => setImmediate(resolve));
      note(observer.takeRecords());
      return { ...collected };
    case 'block': {
      const until = performance.now() + command.ms;
      while (performance.now() < until);
      return undefined;
    }
  }
}

function fatal(kind: string, error: unknown): void {
  console.error(
    `[致命] ${kind}：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
  );
  process.exit(1);
}
process.on('unhandledRejection', (error) => fatal('unhandledRejection', error));
process.on('uncaughtException', (error) => fatal('uncaughtException', error));
process.on('disconnect', () => process.exit(0));
process.on('message', (command: Command) => {
  run(command).then(
    (result) => say({ id: command.id, ok: true, result }),
    (error: unknown) =>
      say({
        id: command.id,
        ok: false,
        error: error instanceof Error ? (error.stack ?? error.message) : String(error),
      }),
  );
});
say({ event: 'up' });
