/**
 * 對話行程的入口：
 * 監督行程每條 thread 起一個，`node conversation-process.js --socket <path> [--host-socket <path>] [serve 的旗標…]`。
 *
 * - wire 只聽 `--socket` 那個 Unix socket，驗證用 {@link openPeerSocketAuth}：socket 所在目錄要是自己的、權限 0700，否則起不來。
 * - 控制面在 stdin／stdout（`conversation-control.ts`）。**stdout 只有框**：serve 的日誌交 stderr，起動期間與之後任何人寫
 *   `process.stdout` 也轉到 stderr，控制面拿的是轉之前那一支。
 * - stdin 讀到 EOF 跟 `SIGTERM` 走同一條收尾、回 0。
 * - 監督行程有起宿主時多帶 `--host-socket <path>`：組裝之前建好宿主服務的門面交給 serve，收到控制通道 `hello` 帶的 token 之後才連宿主、
 *   接上門面（`host-client.ts`）；stdin 讀到 EOF 時關掉，訊號那條不關（連線與計時器都 `unref`，不擋結束）。
 * - 模型請求的並行閘經監督行程數全機（`supervisor-request-gate.ts`）：serve 起動時建、交給控制面，上限照監督行程 `hello` 給的。
 *
 * @module
 */

import { ABSENT_HOST_BRIDGE, type HostBridge, type HostClient } from '@nexus/host-bridge';
import type { HostCaller } from '@nexus/plugin-mcp';

import { APPROVAL_CALLS_IN_FLIGHT } from './composition-approval.js';
import { createCompositionMcpLink } from './composition-mcp-bridge.js';
import { createSessionLogHandles, createSessionLogLink } from './composition-session-store.js';
import { ConversationControl } from './conversation-control.js';
import { connectHost, createConversationHostBridge, parseHostSocketArg } from './host-client.js';
import { createKernelLeaf } from './kernel-leaf-host.js';
import { SupervisorRequestGate } from './supervisor-request-gate.js';
import { startPairLeaf } from './pair-leaf.js';
import { openPeerSocketAuth } from './peer-socket-auth.js';
import { installServeProcessLifecycle, runServe } from './serve-run.js';
import { claimStdoutForFrames } from './stdout-frames.js';

/** 控制面多久問一次閒不閒。 */
const POLL_MS = 1_000;
/** 綁定之後多久送一次心跳。 */
const HEARTBEAT_MS = 1_000;

/** 結束前最多等 serve 收尾多久；橋斷後的結束走這條（{@link startPairLeaf}）。 */
const PAIR_EXIT_CLOSE_MS = 5_000;

export function parseConversationArgs(argv: readonly string[]): {
  readonly socketPath: string;
  readonly pairSocketPath?: string;
  readonly kernel?: true;
  readonly compositionSessionLog?: true;
  readonly serveArgv: readonly string[];
} {
  const index = argv.indexOf('--socket');
  const socketPath = index === -1 ? undefined : argv[index + 1];
  if (socketPath === undefined || socketPath.startsWith('--')) {
    throw new Error('對話行程要 --socket <path>');
  }
  const afterSocket = [...argv.slice(0, index), ...argv.slice(index + 2)];
  const kernel = afterSocket.includes('--kernel');
  const compositionSessionLog = afterSocket.includes('--composition-session-log');
  const rest = afterSocket.filter(
    (arg) => arg !== '--kernel' && arg !== '--composition-session-log',
  );
  const pairIndex = rest.indexOf('--pair-socket');
  if (pairIndex === -1) {
    if (kernel) throw new Error('--kernel 要跟 --pair-socket 一起給');
    if (compositionSessionLog) {
      throw new Error('--composition-session-log 要跟 --pair-socket 一起給');
    }
    return { socketPath, serveArgv: rest };
  }
  const pairSocketPath = rest[pairIndex + 1];
  if (pairSocketPath === undefined || pairSocketPath.startsWith('--')) {
    throw new Error('--pair-socket 要給路徑');
  }
  return {
    socketPath,
    pairSocketPath,
    ...(kernel && { kernel: true as const }),
    ...(compositionSessionLog && { compositionSessionLog: true as const }),
    serveArgv: [...rest.slice(0, pairIndex), ...rest.slice(pairIndex + 2)],
  };
}

/** 標上 `lateMount`（`@nexus/plugin-mcp` 的 `HostCaller`）：這裡的對話活過好幾輪，開對話時沒連上的 MCP 之後補得上。 */
function lateMounting(bridge: HostBridge | undefined): HostBridge | undefined {
  if (bridge === undefined) return undefined;
  const marked: HostBridge & Pick<HostCaller, 'lateMount'> = {
    call: (service, method, payload, options) => bridge.call(service, method, payload, options),
    onReady: (listener) => bridge.onReady(listener),
    onEvent: (service, listener) => bridge.onEvent(service, listener),
    lateMount: true,
  };
  return marked;
}

async function main(): Promise<void> {
  const frames = claimStdoutForFrames();

  const lifecycle = installServeProcessLifecycle();
  try {
    const {
      socketPath,
      pairSocketPath,
      kernel,
      compositionSessionLog,
      serveArgv: rest,
    } = parseConversationArgs(process.argv.slice(2));
    const { hostSocket, rest: serveArgv } = parseHostSocketArg(rest);
    const auth = await openPeerSocketAuth(socketPath);
    const hostBridge = createConversationHostBridge(hostSocket);
    const logHandles = createSessionLogHandles();
    const mcp = kernel === undefined ? undefined : createCompositionMcpLink(logHandles);
    const serveHostBridge = lateMounting(
      mcp === undefined ? hostBridge?.bridge : mcp.bridge(hostBridge?.bridge ?? ABSENT_HOST_BRIDGE),
    );
    // serve 起好之後才有 handler 可以交給控制面；在那之前來的請求看到的是還沒綁。
    const bound: { control?: ConversationControl } = {};
    const sessionLog = compositionSessionLog === undefined ? undefined : createSessionLogLink();
    const approval: { link?: ReturnType<typeof createSessionLogLink> } = {};
    const gate: { current?: SupervisorRequestGate } = {};
    const openApproval = () => (approval.link ??= createSessionLogLink(APPROVAL_CALLS_IN_FLIGHT));
    const running = await runServe({
      argv: serveArgv,
      log: (line) => console.error(line),
      conversation: {
        socketPath,
        auth,
        boundThread: () => bound.control?.boundThread,
        onTurn: (threadId, phase) => bound.control?.turn(threadId, phase),
        ...(serveHostBridge !== undefined && { hostBridge: serveHostBridge }),
        ...(kernel !== undefined && { kernel }),
        ...(sessionLog !== undefined && { sessionLog, logHandles }),
        ...(pairSocketPath !== undefined && { approval: openApproval }),
        requestGate: (warn) => (gate.current = new SupervisorRequestGate(warn)),
      },
    });
    if (running?.conversationHandler === undefined) {
      lifecycle.uninstall();
      return;
    }
    lifecycle.attach(running);
    let host: HostClient | undefined;
    const control = new ConversationControl({
      input: process.stdin,
      output: frames,
      handler: running.conversationHandler,
      now: Date.now,
      pollMs: POLL_MS,
      heartbeatMs: HEARTBEAT_MS,
      onEnd: () => {
        host?.close();
        lifecycle.stop();
      },
      warn: (message) => console.error(message),
      ...(gate.current !== undefined && { requestGate: gate.current }),
      onHostToken: (token) => {
        host = connectHost({
          hostSocket,
          token,
          log: (line) => console.error(line),
          bridge: hostBridge,
        });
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
          createKernelLeaf(
            kernelTree,
            report,
            commit,
            (line) => console.error(line),
            undefined,
            take,
          ),
      }),
      log: (line) => console.error(line),
      exit: async (code) => {
        control.close();
        await Promise.race([
          running.close({ drain: false }).catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, PAIR_EXIT_CLOSE_MS).unref()),
        ]);
        process.exit(code);
      },
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
