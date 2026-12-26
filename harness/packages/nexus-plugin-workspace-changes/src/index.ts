/**
 * 每一輪改了工作區哪些檔（[#443](https://github.com/DemianLi/nexus-agent/issues/443)），照 dsh
 * `@deepseek-ai/dsh-workspace-changes`（`packages/deliverables/workspace-changes`，`ddefc45`）。
 *
 * 工作區在 git repo 裡時，輪開始與收尾各拍一次工作樹快照，兩棵樹比出這一輪改了什麼——連檔案工具以外的改動
 * （使用者自己改的、`submit_record` 寫的、MCP 工具在外面改的）都在。
 * 檔案工具（`write_file`、`edit_file`、`delete`、`copy_file`）改一個檔之前，另外把那個檔整份複製一份，每一輪每個路徑只複製
 * 第一次、收尾時再複製一次，快照蓋不到的路徑（被忽略的、repo 外的）用這兩份比；不在 repo 裡、或沒有 git 時，
 * 只有這兩份。有改的話，root 日誌寫一顆 `workspace/changes`，摘要與逐檔比較留在記錄器裡，經
 * {@link WorkspaceChanges} 服務到會話結束。模型看不到任何東西：這一條只寫日誌，web 讀。
 *
 * `copy_file` 成功時，`tool/result` 的 `meta` 帶來源、位元組數與 sha256，列出目的地時一起帶上（`copiedFrom`，#2289）。
 * 子代理的 `copy_file` 寫在子代理自己的日誌，從那裡讀，同樣帶上。
 * 背景子代理改的檔算進主對話收到它結算通知的那一輪，見 `recorder.ts` 檔頭〈背景子代理的改動〉。
 *
 * ## 掛法：出貨清單的 serve 專屬層，一列（新契約 `v2`）；不合格由工作區根缺席表達
 *
 * - dsh 由 web-app bundle 出廠掛（`packages/bundle/web-app/cordis.patch.yml:300`），終端機那側不掛；我們同樣
 *   只在 serve 掛，做法是 `harness/apps/harness/cordis.serve.yml`（疊在 `cordis.yml` 之上的 serve 專屬出貨層，
 *   [#669](https://github.com/DemianLi/nexus-agent/issues/669)），CLI 不載那一層，沒有人讀摘要。
 * - dsh 的 `eligible` 看會話 header 的 `cwd`，沒有就不記（`src/index.ts:58-61`）；我們的「沒有工作區」＝沒給 `--workspace`，
 *   組裝點只在有根的時候經 host 服務交 {@link WORKSPACE_ROOT_SERVICE}。**每條 thread 組的時候讀它，沒有就這條 thread 什麼都不接**
 *   （不接會話、不建記錄器），服務對那條 thread 一律答沒有紀錄。
 * - `apply` 每次掛上這一列跑一次，不是每條 thread 一次：服務與三位監聽者跟著那一次掛，記錄器與 git 啟動器逐條 thread，
 *   監聽者靠呼叫帶的 thread id（就是 root 日誌的 `sessionId`）找回自己那一份。
 * - dsh 跳過子代理的會話；我們在 `thread.join` 只替 root 那一份建記錄器，子代理那一份只讀它的 `tool/result`（見偏離 5：子代理改的檔算進 root 這一輪）。
 *
 * ## 與 dsh 的偏離
 *
 * 1. **git 由組裝點注入的 {@link GIT_STARTER_SERVICE} 起**。環境淨化、逾時、輸出上限、找執行檔見 `git.ts` 檔頭。
 * 2. **事件不帶 `turn`**，時序因此另有要求；接上時重播的舊輪不拍快照。見 `recorder.ts` 檔頭。
 * 3. **擷取的工具換成我們基座的那三個**，見 `capture.ts` 的 `mutationPath`。`delete` 是 dsh 沒有的工具。
 * 4. **擷取的位置**：擷取在 `tools/execute`（核准之後、本體之前），路徑由參數算（`capture.ts` 的 {@link mutationPath}）；
 *    `tools/pre-execute` 只等排著的工作；正常收尾聽 `agent/turn-stopping`；會話事件走 `thread.join` 的 `observe`。
 * 5. **子代理改的檔算進 root 這一輪**。dsh 不記子代理的會話（`eligible`），這一點照做：事件與摘要只在 root。
 *    dsh 的主路徑是 git 快照，子代理在這一輪裡改的檔本來就會出現在 root 的摘要裡；只有快照蓋不到的路徑、
 *    與「沒有 git」那條模式漏掉它們。所以子代理的檔案工具呼叫也在本體前擷取，記在 root 的記錄器上——
 *    結果在每一條路上都與 dsh 主路徑一樣。
 * 6. **Config 多兩格資料**（[#459](https://github.com/DemianLi/nexus-agent/issues/459)）。dsh 的 `Config` 只有五個
 *    上限（`src/index.ts:50-56`，`ddefc45`），我們逐格照抄，另外多了 `tempRoot`、`git` 兩格：
 *    - `tempRoot`：dsh 寫死 `tmpdir()`（`src/index.ts:134`）。
 *    - `git`：dsh 經 `subprocess` 能力找執行檔（`src/index.ts:74`），我們沒有那個服務（偏離 1），所以「用哪一個
 *      執行檔／當成沒有 git」攤成資料。
 * 7. **`info` 走 `log` handle、`warn` 走 `thread.logger`**。dsh 講話走 `ctx.logger`（`src/index.ts:123`、`:136`）；`log` handle
 *    只有 `info`，所以「失敗 `warn`」交給這條 thread 的 `logger.warn`。「沒有 git 每條 thread 只講一次 `info`、每一次失敗 `warn`」
 *    照抄。兩道測試縫是函式不是資料，**不進 Config**，走 {@link createWorkspaceChangesPlugin}。
 *
 * @module
 */

import { tmpdir } from 'node:os';

import { WORKSPACE_CHANGES_SERVICE, WORKSPACE_ROOT_SERVICE } from '@nexus/fs';
import {
  defineHandle,
  defineManifestV2,
  definePluginV2,
  defineProvide,
  defineSubscribes,
  defineHooks,
} from '@nexus/sdk/v2';
import type { EventsHandle } from '@nexus/sdk/v2';
import { foldTurn, initialTurnFold } from '@nexus/session';
import type { SessionLog, SessionSubject } from '@nexus/session';
import { GIT_STARTER_SERVICE } from '@nexus/subprocess';
import type { Events, PipelineExecution } from '@nexus/tool-result';
import type { ToolRegistry, ToolThread } from '@nexus/tools';
import { z } from 'zod';

import type { WorkspaceChangesSummary, WorkspaceFileDiff } from './types.js';

import { copyMetaOf, mutationPath } from './capture.js';
import { GitRunner, resolveGitExecutable } from './git.js';
import type { GitStarter } from './git.js';
import { TurnRecorder } from './recorder.js';

export { mutationPath } from './capture.js';
export { directGitStarter } from './git.js';
export { GIT_STARTER_SERVICE, WORKSPACE_CHANGES_SERVICE };
export type { GitOutcome, GitStarter, GitStartFailure } from './git.js';
export { TurnRecorder } from './recorder.js';

/** {@link WorkspaceChanges} 的契約版本。 */
export const WORKSPACE_CHANGES_CONTRACT_VERSION = '1.0.0';

/** 上限，照 dsh 的 Config。 */
export interface WorkspaceChangesLimits {
  /** 一次 git 指令可以跑幾毫秒，超過就放棄這一輪的紀錄。 */
  readonly timeoutMs: number;
  /** 每次指令保留多少位元組的 git 輸出；比較清單更大時放棄這一輪的紀錄。 */
  readonly outputMaxBytes: number;
  /** 一份摘要最多帶幾個檔；`total` 照樣報完整的數目。 */
  readonly maxFiles: number;
  /**
   * 一份副本、以及比較時從快照讀的一個檔的位元組上限（含）。更大的檔沒有比較；檔案工具擷取的那種也列出來但
   * 沒有行數。
   */
  readonly maxFileBytes: number;
  /** 逐行比較可以跑幾毫秒，超過就退成整檔替換。 */
  readonly diffTimeoutMs: number;
}

/**
 * 上限的預設值，照 dsh `workspace-changes` 的 Config 預設（`src/index.ts:50-56`，`ddefc45`）。
 *
 * {@link workspaceChangesConfigSchema} 的 `.default()` 逐格讀這裡，所以預設值只有這一個出處。
 */
export const WORKSPACE_CHANGES_LIMITS: WorkspaceChangesLimits = {
  timeoutMs: 30_000,
  outputMaxBytes: 8 * 1024 * 1024,
  maxFiles: 500,
  maxFileBytes: 2 * 1024 * 1024,
  diffTimeoutMs: 100,
};

/**
 * 設定，**全是資料**：五個上限逐格照 dsh 的 `Config`，另外兩格見檔頭偏離 6。
 *
 * 上限的合法性**不在這裡驗**，在 {@link createWorkspaceChangesPlugin} 的 `apply` 裡驗，照 dsh
 * （`src/index.ts:95-100`，`ddefc45`）——訊息原文照抄，而 schema 驗的話那句話就換了出處。
 *
 * **有一種攔不住：`NaN`**。zod 4 的 `z.number()` 自己就不收它，所以那一種在 `apply` 之前就被
 * 載體擋下、訊息是 schema 的。dsh 的載體（schemastery）收 NaN，所以那句話在它那邊管得到四種。
 * 載入一樣失敗，差的只有訊息出處；絆索見 `index.test.ts` 上限那一條。
 */
export const workspaceChangesConfigSchema = z.strictObject({
  timeoutMs: z.number().default(WORKSPACE_CHANGES_LIMITS.timeoutMs),
  outputMaxBytes: z.number().default(WORKSPACE_CHANGES_LIMITS.outputMaxBytes),
  maxFiles: z.number().default(WORKSPACE_CHANGES_LIMITS.maxFiles),
  maxFileBytes: z.number().default(WORKSPACE_CHANGES_LIMITS.maxFileBytes),
  diffTimeoutMs: z.number().default(WORKSPACE_CHANGES_LIMITS.diffTimeoutMs),
  /** 每份會話的暫存目錄建在哪裡，省略是 `os.tmpdir()`。 */
  tempRoot: z.string().optional(),
  /**
   * git 執行檔。省略是在 `PATH` 裡找（見 `git.ts` 的 `resolveGitExecutable`）；`null` 是當成沒有 git，
   * 行為同 dsh 在沒有 git 的 Host 上。
   */
  git: z.string().nullable().optional(),
});

/** 驗過的設定。 */
export type WorkspaceChangesConfig = z.infer<typeof workspaceChangesConfigSchema>;

/**
 * 講話的地方。
 *
 * 不是部署協作者，是**測試縫**：生產路徑一次都沒有傳過它們，走的是 `log` handle 與 `thread.logger`。它們是函式，
 * 所以不進 Config——見檔頭偏離 7。
 */
export interface WorkspaceChangesSeams {
  /** 失敗往哪裡講，省略是這條 thread 的 `logger.warn`。 */
  readonly warn?: (message: string) => void;
  /** 「沒有 git」這類一次性的消息往哪裡講，省略是 `log.info`。 */
  readonly info?: (message: string) => void;
}

/** 一條 thread 的改動紀錄，兩條路由讀它。 */
export interface WorkspaceChangesReader {
  /**
   * 一顆 `workspace/changes` 宣告的摘要。
   * @param seq - 那顆事件在 root 日誌裡的 `seq`。
   * @returns 摘要；會話已經收掉、或這條 thread 從沒記過時是 `undefined`。
   */
  summary(seq: number): WorkspaceChangesSummary | undefined;
  /**
   * 一個列出的檔在這一輪開始與結束時的比較。
   * @param seq - 那顆事件的 `seq`。
   * @param index - 它在摘要 `files` 裡的位置。
   * @param signal - 取消讀取。
   * @returns 比較；會話已經收掉、這條 thread 從沒記過、或沒有那個位置時是 `undefined`。
   * @throws 會話還活著時讀檔失敗。
   */
  diff(seq: number, index: number, signal: AbortSignal): Promise<WorkspaceFileDiff | undefined>;
}

/** 提供出去的服務：整個行程一份，用 root 日誌指名 thread。 */
export interface WorkspaceChanges {
  /**
   * @param log - 那條 thread 的 root 日誌。
   * @returns 那條 thread 的紀錄；晚綁，記錄器還沒出生或已經收掉時兩顆方法都回 `undefined`。
   */
  serviceFor(log: SessionLog): WorkspaceChangesReader;
}

declare module '@nexus/core' {
  interface NexusServices {
    /** 改動紀錄。見 {@link WORKSPACE_CHANGES_SERVICE}。 */
    workspaceChanges: WorkspaceChanges;
  }
}

/** 樹上那一列的插件名。 */
export const name = 'workspace-changes';

/** 樹上宣告用的設定。 */
export const Config = workspaceChangesConfigSchema;

export type WorkspaceChangesToolsHandle = Pick<ToolRegistry, 'threadSource'>;

const tools = defineHandle<WorkspaceChangesToolsHandle>()('tools', '^2.7.0');

const provided = defineProvide<WorkspaceChanges>()(
  WORKSPACE_CHANGES_SERVICE,
  WORKSPACE_CHANGES_CONTRACT_VERSION,
);

const subscribes = defineSubscribes<Events>()(
  'tools/pre-execute',
  'tools/execute',
  'agent/turn-stopping',
);

export const manifest = defineManifestV2({
  id: name,
  version: '0.7.0',
  owner: '平台團隊',
  contract: 'v2',
  hooks: defineHooks('tools/pre-execute', 'tools/execute', 'agent/turn-stopping'),
  provides: [provided],
  consumes: [tools],
  config: Config,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  subscribes,
});

/** {@link mountWorkspaceChanges} 讀的宿主服務：`threadSource` 要先宣告，`thread.services.get` 才給。 */
export const WORKSPACE_CHANGES_HOST_SERVICES = [
  WORKSPACE_ROOT_SERVICE,
  GIT_STARTER_SERVICE,
] as const;

/** 行程級的那張表：thread id（root 日誌的 `sessionId`）→ 那條 thread 的記錄器。 */
type Recorders = Map<string, TurnRecorder>;

/**
 * 掛在一條 thread 上，每條 thread 各跑一次：有工作區根才接會話。
 *
 * @param thread - 這條 thread 的組裝。
 * @param config - 驗過的設定。
 * @param recorders - 行程級的那張表，監聽者與服務靠它找這條 thread 的記錄器。
 * @param seams - 兩道測試縫，生產路徑是空的。
 * @param log - 沒給 `info` 縫時往哪裡講。
 * @throws 宿主的 `ToolThread` 沒有 `join`、`onDispose`。
 */
function mountWorkspaceChanges(
  thread: ToolThread,
  config: WorkspaceChangesConfig,
  recorders: Recorders,
  seams: WorkspaceChangesSeams,
  log: (message: string) => void,
): void {
  const root = thread.services.get(WORKSPACE_ROOT_SERVICE) as string | undefined;
  if (root === undefined) return;
  const { join, onDispose, logger } = thread;
  if (join === undefined || onDispose === undefined) {
    throw new Error('workspace-changes 要宿主的 thread.join()、thread.onDispose()');
  }
  const start = thread.services.get(GIT_STARTER_SERVICE) as GitStarter | undefined;
  const info = seams.info ?? log;
  let runner: Promise<GitRunner | null> | undefined;
  const git = (): Promise<GitRunner | null> => {
    runner ??= (
      config.git === undefined ? resolveGitExecutable() : Promise.resolve(config.git)
    ).then((executable) => {
      if (executable === null || start === undefined) {
        info('workspace-changes: 沒有 git，只列檔案工具的改動');
        return null;
      }
      return new GitRunner(
        executable,
        { timeoutMs: config.timeoutMs, outputMaxBytes: config.outputMaxBytes },
        start,
      );
    });
    return runner;
  };
  const env = {
    tempRoot: config.tempRoot ?? tmpdir(),
    maxFiles: config.maxFiles,
    maxFileBytes: config.maxFileBytes,
    diffTimeoutMs: config.diffTimeoutMs,
    warn: seams.warn ?? ((message: string) => logger.warn(message)),
  };
  const threadRecorders = new Set<TurnRecorder>();
  /** 已經開始收、還沒刪完暫存目錄的那些；組裝收掉時要等它們。 */
  const disposing = new Set<Promise<void>>();
  join((raw) => {
    const subject = raw as SessionSubject;
    // 子代理的會話不建記錄器、不寫事件。只把它的 `tool/result` 交給 root 的記錄器（偏離 5），不推動 root 的輪：
    // 它的 `seq` 屬於子代理自己的日誌。接上時重播的舊事件不收：子代理的日誌沒有 root 的輪界，重播出來的舊複製會被記進
    // root 正在跑的這一輪。
    if (subject.address.kind !== 'root') {
      const joinedAt = subject.log.length;
      const { runId } = subject.address;
      subject.observe((event) => {
        if (event.type !== 'tool/result' || event.seq < joinedAt) return;
        const recorder = recorders.get(subject.rootLog.sessionId);
        const copy = copyMetaOf(event.data.meta);
        const source =
          copy === undefined
            ? undefined
            : { source: copy.source, bytes: copy.bytes, sha256: copy.sha256 };
        if (copy !== undefined) recorder?.copied(copy.destination, source!);
        recorder?.childResult({ runId, callId: event.data.callId }, source);
      });
      return;
    }
    const key = subject.log.sessionId;
    const recorder = new TurnRecorder(subject.log, root, { ...env, git: git() });
    recorders.set(key, recorder);
    threadRecorders.add(recorder);
    // 接上當下已經在的事件（續接的 seed）會先重播一遍。**重播出來的輪不拍快照**：一份有 N 輪的 thread
    // 接上就會跑 N 次 `git add --all`，見 `recorder.ts` 檔頭第 3 點。其餘的照樣推動記錄器——副本只在這個
    // 行程裡產生，重播出來的舊輪一個副本都沒有，補記也列不出東西。
    const joinedAt = subject.log.length;
    // 輪界由輪 fold 回答；**刻意**不處理 `session/end-seed`：停在核准點、serve 重開之後的 `resume`
    // 接的是重啟前那一輪，記錄器的狀態要跨過 seed 才接得回去（`index.turn-shapes.test.ts` 釘著）。
    let turn = initialTurnFold();
    // 背景子代理的會話 id 是 `<root>/<runId>`。
    const settled = (sender: string, seq: number): void =>
      recorder.settlement(sender.slice(key.length + 1), seq);
    subject.observe((event) => {
      const live = event.seq >= joinedAt;
      turn = foldTurn(turn, event);
      if (turn.last.kind === 'open') {
        if (turn.last.logical) recorder.start(live);
        else recorder.resume(live);
      }
      if (turn.closer !== null) recorder.end(turn.interruptRaised);
      switch (event.type) {
        case 'tool/result': {
          recorder.observe(event.seq);
          const copy = copyMetaOf(event.data.meta);
          if (copy !== undefined) {
            recorder.copied(copy.destination, {
              source: copy.source,
              bytes: copy.bytes,
              sha256: copy.sha256,
            });
          }
          break;
        }
        // 結算通知兩種進法：閒著開一輪，正在跑就插進那一輪。
        case 'turn/start':
          if (event.data.kind === 'subagent-settled')
            settled(event.data.senderSessionId, event.seq);
          break;
        case 'user/message':
          if (event.data.source.kind === 'subagent-settled') {
            settled(event.data.source.senderSessionId, event.seq);
          }
          break;
        default:
          break;
      }
    });
    return () => {
      if (recorders.get(key) === recorder) recorders.delete(key);
      threadRecorders.delete(recorder);
      // 會話的收尾是同步的；刪目錄是非同步的，交給組裝的收尾去等（見下面的 `onDispose`）。
      const done = recorder.dispose();
      disposing.add(done);
      void done.finally(() => disposing.delete(done));
    };
  });
  onDispose(async () => {
    const all = [...threadRecorders];
    threadRecorders.clear();
    for (const [key, recorder] of recorders) {
      if (all.includes(recorder)) recorders.delete(key);
    }
    await Promise.all([...all.map((recorder) => recorder.dispose()), ...disposing]);
  });
}

/**
 * 行程級的那一次：登記一個逐條 thread 的來源、掛三位監聽者、回改動紀錄服務。
 *
 * @param seams - 兩道測試縫，生產路徑是空的。
 * @throws 上限不是正的安全整數；宿主的工具接縫沒有 `threadSource`。
 */
export function createWorkspaceChangesPlugin(seams: WorkspaceChangesSeams = {}) {
  return definePluginV2({
    manifest,
    apply(handles, config, signal) {
      for (const field of [
        'timeoutMs',
        'outputMaxBytes',
        'maxFiles',
        'maxFileBytes',
        'diffTimeoutMs',
      ] as const) {
        const value = config[field];
        if (!Number.isSafeInteger(value) || value < 1) {
          throw new Error(`workspace-changes requires a positive integer ${field}`);
        }
      }
      const recorders: Recorders = new Map();
      const result = {
        [WORKSPACE_CHANGES_SERVICE]: {
          serviceFor: (log: SessionLog): WorkspaceChangesReader => ({
            summary: (seq) => recorders.get(log.sessionId)?.summary(seq),
            diff: (seq, index, abort) =>
              recorders.get(log.sessionId)?.diff(seq, index, abort) ?? Promise.resolve(undefined),
          }),
        } satisfies WorkspaceChanges,
      };
      if (signal.aborted) return result;
      const tools = handles.tools;
      if (tools.threadSource === undefined) {
        throw new Error('workspace-changes 要宿主的 tools.threadSource()，這個宿主沒有提供');
      }
      tools.threadSource(
        (thread) =>
          mountWorkspaceChanges(thread, config, recorders, seams, (message) =>
            handles.log.info(message),
          ),
        { services: WORKSPACE_CHANGES_HOST_SERVICES },
      );
      listenWorkspaceChanges(handles.events, recorders);
      return result;
    },
  });
}

/**
 * 掛三位監聽者：工具跑之前等排著的工作、本體跑之前擷取、這一輪要停時在輪內記錄。這三顆是整個行程掛一次、服務好幾條
 * thread，所以按呼叫帶的 thread id 找記錄器；認得出呼叫者（root 或子代理）才記到那條 thread 的 root 記錄器上（見檔頭偏離 5）。
 */
function listenWorkspaceChanges(
  events: EventsHandle<Events, (typeof subscribes)[number]>,
  recorders: ReadonlyMap<string, TurnRecorder>,
): void {
  const recorderOf = (thread: string | undefined): TurnRecorder | undefined =>
    thread === undefined ? undefined : recorders.get(thread);
  const recorderFor = (exec: PipelineExecution): TurnRecorder | undefined => {
    const { agent, thread } = exec;
    if (agent === undefined) return undefined;
    const own = recorderOf(thread);
    if (own !== undefined || agent.kind !== 'subagent') return own;
    const suffix = `/${agent.runId}`;
    return thread?.endsWith(suffix) ? recorderOf(thread.slice(0, -suffix.length)) : undefined;
  };
  // 每一顆工具都先等排著的工作，不只檔案工具：shell 這類工具也會改檔，不能搶在還沒落定的擷取前面。
  events.on('tools/pre-execute', async (exec, next) => {
    await recorderFor(exec)?.settled();
    return next();
  });
  // 擷取在核准之後、本體之前：被拒絕或被擋下的呼叫不擷取。`mutationPath` 算不出路徑的呼叫（不是檔案工具）不擷取、
  // 不 await，同步往內交。
  events.on('tools/execute', (exec, next) => {
    const recorder = recorderFor(exec);
    if (recorder === undefined || mutationPath(exec.name, exec.args) === undefined) return next();
    const { agent, callId } = exec;
    recorder.capture(
      exec.name,
      exec.args,
      agent?.kind === 'subagent' ? { runId: agent.runId, callId } : undefined,
    );
    return recorder.settled().then(next);
  });
  events.on('agent/turn-stopping', (payload) => recorderOf(payload.threadId)?.stopping());
}

/** 樹上的插件，不帶測試縫。 */
export const plugin = createWorkspaceChangesPlugin();

export const apply = plugin.apply;

declare module '@nexus/core' {
  interface SessionEventMap {
    /**
     * 一輪改了工作區的檔，**摘要留在 server 上**，這一顆只是指標：摘要與逐檔比較由
     * `@nexus/plugin-workspace-changes` 保管，web 拿這一顆的 `seq` 去兩條路由要，會話結束就沒了。
     *
     * 照 dsh 的同名事件（`packages/deliverables/workspace-changes/src/types.ts`，`ddefc45`）。只寫在 root 那一份
     * （dsh 不記子代理的會話）。同一輪可能有不只一顆：後寫的取代先寫的。
     *
     * ## 對 dsh 的偏離：沒有 `turn`
     *
     * 同 `deliverables/presented`：這一筆屬於哪一輪由 `seq` 推，往前找最近一顆開邏輯輪的 `turn/start`（`@nexus/core` 的 `isLogicalTurnStart`）
     * （[#443](https://github.com/DemianLi/nexus-agent/issues/443) 第二則決議）。**所以它一定落在它那一輪的
     * `turn/start` 之後、下一輪的之前**，記錄器為此在輪內記，見那個套件的 `recorder.ts`。
     *
     * 資料是空的，所以進遙測也沒有東西外洩——檔名與內容都不在日誌上。
     */
    'workspace/changes': Record<string, never>;
  }
}
