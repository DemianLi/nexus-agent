/**
 * per-thread 前台的入口（設計 https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/supervisor-1947-design-2026-11-03.md §3-2、§四）：
 * 監督行程起一個，`node front-process.js [serve 的旗標…]`，由 `process-launcher.ts` 組好參數。
 *
 * - 跟一般的 serve 一樣聽 port 或 `--unix-socket`、帶登入、網頁與營運端點，拿 home 鎖；指名 thread 的 wire 請求轉給對話行程（`front-wire.ts`）。
 * - 控制面在 stdin／stdout（`supervisor-client.ts`）。**stdout 只有框**：serve 的日誌與網址交 stderr，同 `conversation-process.ts`。
 * - `runServe` 拋錯（serve 起好之前就失敗，設定或環境錯）：照 single 的寫法把錯印在 stderr，以 {@link FRONT_EXIT_START} 結束；
 *   監督行程看這個碼，第一個結束的前台就以它結束時整台停機，不一直重起它（#3851）。
 * - stdin 讀到 EOF（監督行程走了）跟 `SIGTERM` 走同一條收尾。監督行程要停機時先送 `stop-admission`，這裡停收新的請求、走完收尾時間窗、關掉 listener 與下行才回答；
 *   serve 還沒起好就收到的，直接回答。
 *
 * @module
 */

import { FrontDownlinks } from './front-downlinks.js';
import { FrontFeed } from './front-feed.js';
import { FrontPluginBindings } from './front-plugins.js';
import { FrontPluginFailures } from './front-plugin-failures.js';
import { FrontForwarder } from './front-forward.js';
import { FrontTurnFailures } from './front-turn-failures.js';
import { takeFrontArgv } from './process-launcher.js';
import { installServeProcessLifecycle, runServe } from './serve-run.js';
import { claimStdoutForFrames } from './stdout-frames.js';
import { SupervisorClient } from './supervisor-client.js';
import { FRONT_EXIT_START } from './supervisor-protocol.js';

async function main(): Promise<void> {
  const frames = claimStdoutForFrames();

  const lifecycle = installServeProcessLifecycle();
  const forwarder = new FrontForwarder();
  const warn = (message: string): void => console.error(message);
  const feed = new FrontFeed({ forwarder, warn });
  const plugins = new FrontPluginBindings({ forwarder, warn });
  const turnFailures = new FrontTurnFailures({ forwarder, warn });
  const pluginFailures = new FrontPluginFailures({ forwarder, warn });
  let stopAdmission: (() => Promise<void>) | undefined;
  const downlinks = new FrontDownlinks({ socketOf: (threadId) => supervisor.socketOf(threadId) });
  const supervisor: SupervisorClient = new SupervisorClient({
    input: process.stdin,
    output: frames,
    onUp: (threadId, socket) => {
      feed.up(threadId, socket);
      plugins.up(threadId, socket);
      turnFailures.up(threadId, socket);
      pluginFailures.up(threadId, socket);
    },
    onDown: (threadId, cause, socket) => {
      feed.down(threadId);
      plugins.down(threadId);
      turnFailures.down(threadId);
      pluginFailures.down(threadId, cause);
      if (socket === undefined) return;
      downlinks.down(socket, cause);
      forwarder.forget(socket);
    },
    onStopAdmission: () => stopAdmission?.(),
    warn,
  });
  process.stdin.once('end', () => lifecycle.stop());
  const { argv, recordApprovals } = takeFrontArgv(process.argv.slice(2));
  try {
    const running = await runServe({
      argv,
      front: {
        supervisor,
        forwarder,
        downlinks,
        feed,
        plugins,
        turnFailures,
        pluginFailures,
        recordApprovals,
      },
    });
    if (running === undefined) {
      lifecycle.uninstall();
      return;
    }
    supervisor.ready();
    stopAdmission = () => running.closeListener();
    lifecycle.attach({
      ...running,
      close: async (options) => {
        try {
          await running.close(options);
        } finally {
          feed.close();
          plugins.close();
          turnFailures.close();
          pluginFailures.close();
          forwarder.close();
        }
      },
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    // 明講結束：控制通道還在讀 stdin，只設 `exitCode` 行程不會走，監督行程就等不到這個碼。
    process.exit(FRONT_EXIT_START);
  }
}

if (import.meta.main) {
  await main();
}
