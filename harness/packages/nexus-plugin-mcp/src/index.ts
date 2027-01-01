/**
 * `@nexus/plugin-mcp`——把一台外部 MCP server 的工具接進 agent。
 *
 * **新插件契約**（`@nexus/sdk/v2`，`contract: 'v2'`），具名匯出 `manifest`／`plugin`／`apply`，**沒有 default**。**一列對一台 server**：
 * 同一顆插件掛多列是合法的，`serverName: 'github'` 與 `serverName: 'linear'` 兩列的工具各在 `mcp__github__*` 與 `mcp__linear__*`
 * 底下。同一條 thread 上兩列用同一個 `serverName`，後來那一列在連線之前就拋（{@link mountServer}）。
 *
 * 連線用 `@modelcontextprotocol/client` 的 SDK client；連線、重連監督、一次呼叫怎麼做與連線池在 `@nexus/mcp-pool`
 * （`connection.ts`、`supervisor.ts`、`tool-call.ts`、`pool.ts`）。每顆工具是一個
 * `NexusTool`，`parameters` 是 server 給的 `inputSchema` 原樣（`rawParameters: true`）。
 */

import type { Tool } from '@modelcontextprotocol/client';
import { CHANNEL_SERVICE } from '@nexus/approval-channel';
import type { ApprovalChannel } from '@nexus/approval-channel';
import { defineHandle, defineManifestV2, definePluginV2, defineHooks } from '@nexus/sdk/v2';
import {
  FIRST_CONNECT_WAIT_MS,
  MCP_CREDENTIALS_SERVICE,
  MCP_GUARD_SERVICE,
  MCP_HOST_BRIDGE_SERVICE,
  MCP_HOST_ROW_SERVICE,
  MCP_PLUGIN_NAME,
  MCP_POOL_SERVICE,
  MCP_SANDBOX_SERVICE,
  MCP_SERVER_STATE_SOURCE,
} from '@nexus/tools';
import type {
  HostInterfaceHandle,
  NexusTool,
  NexusToolResult,
  ToolAdmission,
  ToolRegistry,
  ToolThread,
} from '@nexus/tools';
import { z } from 'zod';
import { SERVER_NAME_PATTERN, publicToolName } from './names.js';
import { mcpApprovalRules, mcpApprovalSchema, unknownExempt, unlisted } from './approval.js';
import {
  attemptsOn,
  callFailureOf,
  closeGeneration,
  envValueSchema,
  headerValueSchema,
  hideInvalidHeaderNames,
  isRequestTimeout,
  isSessionExpired,
  MCP_HTTP_URL_PATTERN,
  McpCallFailure,
  mcpFailureResult,
  McpHeaderNameError,
  McpUnreachableError,
  probeLiveness,
  reconnectSchema,
  resolveCredentials,
  Supervisor,
} from '@nexus/mcp-pool';
import type {
  Acquired,
  Generation,
  McpConnectionPool,
  McpCredentials,
  ReconnectPolicy,
  Redactor,
  RequestOptions,
  ResolvedCredentials,
  SdkClient,
} from '@nexus/mcp-pool';
import { asAbort, ensureHub } from './hub.js';
import {
  DEFAULT_RECONNECT_WAIT_MS,
  HOST_CODES,
  HostMcpClient,
  HostNotConnected,
  MAX_TIMER_MS,
} from './host-pool.js';
import type { HostCaller } from './host-pool.js';
import type { McpResourceRequest, McpSource } from './hub.js';
import { McpRounds, McpServerRow } from './rounds.js';
import type { McpConnection, McpRetry } from './rounds.js';
import { countSentences } from './sentence.js';

export { publicToolName, SERVER_NAME_PATTERN } from './names.js';
export { RESOURCE_TOOL_NAMES, UNTRUSTED_CONTENT_PROMPT } from './hub.js';
export { reconnectSchema } from '@nexus/mcp-pool';
export { approvalReason, mcpApprovalSchema } from './approval.js';
export type { McpApproval } from './approval.js';
export type { McpCredentialUse, McpCredentials, ReconnectPolicy } from '@nexus/mcp-pool';
export {
  FIRST_CONNECT_WAIT_MS,
  MCP_CREDENTIALS_SERVICE,
  MCP_GUARD_SERVICE,
  MCP_HOST_BRIDGE_SERVICE,
  MCP_HOST_ROW_SERVICE,
  MCP_POOL_SERVICE,
  MCP_SANDBOX_SERVICE,
};
export {
  DEFAULT_RECONNECT_WAIT_MS,
  HOST_CODES,
  HostMcpClient,
  MCP_HOST_SERVICE,
} from './host-pool.js';
export type { HostCaller, HostOpenOptions } from './host-pool.js';
export { ROUND_WAIT_MS } from './rounds.js';

/** 帶出處標頭的 server 指引預設上限（UTF-8 位元組），照 dsh 的 `maxInstructionBytes`。 */
export const DEFAULT_MAX_INSTRUCTION_BYTES = 32_768;

/** 一次 `tools/call` 的預設逾時，照 dsh 的 `toolCallTimeoutMs`。 */
export const DEFAULT_TOOL_CALL_TIMEOUT_MS = 60_000;

/** 呼叫被放棄之後等探活回應的預設窗口，見 {@link McpConfig.livenessTimeoutMs}。 */
export const DEFAULT_LIVENESS_TIMEOUT_MS = 15_000;

/** {@link McpConfig.livenessTimeoutMs} 的上限：SDK 直接交給 `setTimeout`，超過就溢位成約 1 毫秒，呼叫一逾時就判定卡死。 */
export const MAX_LIVENESS_TIMEOUT_MS = 2_147_483_647;

/**
 * {@link MCP_HOST_ROW_SERVICE} 收到的東西：這一列連線用的設定與解析好的憑證。設定在沒標 `sandboxedByHost` 時已經照沙箱包過；
 * 標了 `sandboxedByHost: true` 的宿主列只送名字、沙箱與守衛由宿主包（組合模式），收到的是沒包過的設定，走不了宿主就不連線。
 */
export type McpHostRowBuilder = ((
  config: McpConfig,
  credentials: ResolvedCredentials,
) => { readonly serverName: string } & Readonly<Record<string, unknown>>) & {
  readonly sandboxedByHost?: true;
};

/** {@link MCP_SANDBOX_SERVICE} 收到的東西。 */
export interface McpSandboxRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string | undefined;
  readonly readable: readonly string[];
  readonly writable: readonly string[];
  /** 這條 connection 自己設的 `PATH`，找 `command` 用。 */
  readonly path?: string | undefined;
}

/** 見 {@link MCP_SANDBOX_SERVICE}。 */
export type McpSandboxWrapper = (
  request: McpSandboxRequest,
) => Promise<{ readonly command: string; readonly args: readonly string[] }>;

/** {@link MCP_GUARD_SERVICE} 收到的東西。 */
export type McpGuardRequest = Pick<McpSandboxRequest, 'command' | 'args' | 'cwd' | 'path'>;

/** 見 {@link MCP_GUARD_SERVICE}。 */
export type McpGuardWrapper = (
  request: McpGuardRequest,
) => Promise<{ readonly command: string; readonly args: readonly string[] } | undefined>;

declare module '@nexus/core' {
  interface NexusServices {
    [MCP_SANDBOX_SERVICE]: McpSandboxWrapper;
    [MCP_GUARD_SERVICE]: McpGuardWrapper;
  }
}

/** 以子行程方式啟動的 MCP server。 */
export const mcpStdioConnectionSchema = z.strictObject({
  transport: z.literal('stdio'),
  /** 要執行的程式。 */
  command: z.string().min(1),
  /** 傳給它的參數。 */
  args: z.array(z.string()).optional(),
  /**
   * 額外的環境變數，**疊在清洗過的父環境上**（#726，照 dsh）：子行程拿到的是這個行程的環境扣掉名字像憑證的
   * （`/KEY|PASSWORD|SECRET|TOKEN/i`）與 `NEXUS_*`，再疊這一格。所以語系、代理、CA 這類不必逐個填；要交給
   * server 的憑證（例如 `GITHUB_TOKEN`）得明著寫在這裡，同名時這一格的值蓋過父環境的。
   *
   * 值可以是字串，或 `{ credential: <名字> }`：建連線那一刻向宿主的憑證服務要值、代入（[#1989](https://github.com/DemianLi/nexus-agent/issues/1989)，
   * 見 `@nexus/mcp-pool` 的 `credentials.ts`）。秘密寫成引用，設定裡只有名字。
   */
  env: z.record(z.string(), envValueSchema).optional(),
  /** 子行程的工作目錄。 */
  cwd: z.string().optional(),
  /**
   * 要套沙箱：這個鍵存在就套，`{}` 也算（[#1946](https://github.com/DemianLi/nexus-agent/issues/1946)）。不寫就不套沙箱。
   * 連不到網路、讀不到這裡沒列的檔；系統目錄、`command`、`cwd` 由宿主補。不看會話模式。沙箱不可用時不連線。
   */
  sandbox: z
    .strictObject({
      /** 另外讀得到的路徑，例如 server 的程式碼。 */
      readable: z.array(z.string().min(1)).optional(),
      /** 寫得進去的路徑。 */
      writable: z.array(z.string().min(1)).optional(),
    })
    .optional(),
});

/** 走 Streamable HTTP 的 MCP server。 */
export const mcpHttpConnectionSchema = z.strictObject({
  transport: z.literal('http'),
  /**
   * server 的網址，照 `MCP_HTTP_URL_PATTERN`。用 pattern 而不用 refine，JSON Schema 才完整表達得出來。錯誤訊息是固定字串，
   * 不回填網址（帳密與 query 裡的 token 不能經設定錯誤外流）。
   */
  url: z
    .string()
    .regex(
      MCP_HTTP_URL_PATTERN,
      'url 必須是不帶帳密（user:password@）的 http(s) 網址；授權請放 headers',
    ),
  /**
   * 額外的標頭，例如授權用的。值可以是字串，或 `{ credential: <名字>, prefix?: <前綴> }`：建連線時代入成 `<前綴><值>`
   * （例如 `{ credential: MCP_TOKEN, prefix: 'Bearer ' }`），同 `env`。
   *
   * 名稱不合法不在這裡擋（連線時才擋，壞的只有這一台）；值驗不過時的 issue 不帶不合法的名稱。
   */
  headers: z.record(z.string(), headerValueSchema).check(hideInvalidHeaderNames).optional(),
});

/**
 * 怎麼連上它。
 *
 * **判別式聯集，不是一般聯集**：`transport` 選定分支之後，錯誤訊息指得到是哪一格打錯；
 * 一般聯集會把兩個分支的抱怨一起印出來，而其中一半必然是無關的。
 */
export const mcpConnectionSchema = z.discriminatedUnion('transport', [
  mcpStdioConnectionSchema,
  mcpHttpConnectionSchema,
]);

/** 以子行程方式啟動的 MCP server。 */
export type McpStdioConnection = z.infer<typeof mcpStdioConnectionSchema>;

/** 走 Streamable HTTP 的 MCP server。 */
export type McpHttpConnection = z.infer<typeof mcpHttpConnectionSchema>;

/** 這個 plugin 的設定。 */
export const mcpConfigSchema = z.strictObject({
  /**
   * 這一台 server 的命名空間，會成為工具名的一段。
   *
   * 形狀照 dsh：`[A-Za-z0-9_-]{1,32}`。它會成為工具名的一段（`mcp__<serverName>__…`），
   * 而供應商的 function name 契約不收其他字元。
   */
  serverName: z.string().regex(SERVER_NAME_PATTERN, 'serverName 只能是 1 到 32 個 [A-Za-z0-9_-]'),
  /** 怎麼連上它。 */
  connection: mcpConnectionSchema,
  /** 一次 `tools/call` 的逾時。省略即 {@link DEFAULT_TOOL_CALL_TIMEOUT_MS}。 */
  toolCallTimeoutMs: z.number().int().positive().default(DEFAULT_TOOL_CALL_TIMEOUT_MS),
  /**
   * HTTP 的一次連線嘗試（從開始連到列完工具）最久幾毫秒，到了算那次失敗、照 `reconnect` 退避。省略即宿主的預設 30000。
   * **只有宿主連時看它**（`per-thread` 的 serve，與帶 `--composition` 的 CLI）；`single` 與不帶 `--composition` 的 CLI 由 SDK 自己的 60 秒
   * 逾時管，stdio 固定 30 秒。
   */
  connectTimeoutMs: z.number().int().positive().max(MAX_LIVENESS_TIMEOUT_MS).optional(),
  /**
   * 呼叫時沒有活著的連線，最多等重連幾毫秒。使用者的一句話，同一台只等這麼久一次；不含工具的執行時限。
   * 宿主剛重啟、對話要重新接上宿主的時間也算在內。HTTP 建立連線（TCP 與 TLS）最久等它的一半，最少 1 秒。
   * **只有宿主連時看它**，同 {@link McpConfig.connectTimeoutMs}。
   */
  reconnectWaitMs: z
    .number()
    .int()
    .positive()
    .max(MAX_LIVENESS_TIMEOUT_MS)
    .default(DEFAULT_RECONNECT_WAIT_MS),
  /**
   * stdio 的呼叫逾時、被停止或送不出去（只有經宿主連的）之後，等探活回應多久（毫秒）；沒回應就判定 server 卡死，收掉重連。省略即
   * {@link DEFAULT_LIVENESS_TIMEOUT_MS}。一次只處理一個請求的 server，把它調到比最長的呼叫還久。
   */
  livenessTimeoutMs: z
    .number()
    .int()
    .positive()
    .max(MAX_LIVENESS_TIMEOUT_MS)
    .default(DEFAULT_LIVENESS_TIMEOUT_MS),
  /**
   * 掛上那一刻連不上、列不出工具、或工具註冊不上時，要不要讓這一列失敗。照 dsh 的 `failOnStartupError`，**預設
   * `false`**：那一列照樣掛上、這台伺服器沒有工具、交出一則警告。寫 `true` 就在 `apply` 裡拋——清單上的可少掛列
   * 因此掉了（啟動時的警告指名它），手搭清單則整個載入失敗（dsh `packages/mcp/mcp-client/src/index.ts:194-202`，
   * `477b4f4`）。組合模式下這顆插件屬於擋得住工具的列，但server 起不來（連不上、逾時、憑證或沙箱包不起來、列不出工具）
   * 而掉的不擋對話：拋的是 `McpUnreachableError`。server 活著、註冊不上（撞名、登記閘門）的照樣擋。
   */
  failOnStartupError: z.boolean().default(false),
  /**
   * server 指引（`initialize` 回的 `instructions`）連同出處標頭 `### MCP server: <name>` 的 UTF-8 位元組上限，
   * 照 dsh 的 `maxInstructionBytes`，預設 {@link DEFAULT_MAX_INSTRUCTION_BYTES}。**超過就算這一列連線失敗**（走
   * `failOnStartupError` 那條：預設撤掉工具、收連線、交出警告，寫 `true` 就拋），不截斷——截一半的指引比沒有更糟。
   */
  maxInstructionBytes: z.number().int().positive().default(DEFAULT_MAX_INSTRUCTION_BYTES),
  /**
   * 連線掉了之後的自動重連（[#1099](https://github.com/DemianLi/nexus-agent/issues/1099)），欄位與預設照 dsh 的
   * `reconnect`：`enabled`（`true`）、`initialDelayMs`（500，每次連續失敗加倍）、`maxDelayMs`（30000，退避上限，也是穩定多久
   * 之後失敗次數歸零）、`maxAttempts`（10）。掛上之後才掉的線照這份重連；掛上那一刻就連不上的列，serve（有連線池）照同一份在背景
   * 重試，CLI 不重連（見 `@nexus/mcp-pool` 的 `supervisor.ts` 檔頭偏離 5）。
   */
  reconnect: reconnectSchema.default(() => reconnectSchema.parse({})),
  /**
   * 要不要接住 server 執行到一半的反問（elicitation，[#1098](https://github.com/DemianLi/nexus-agent/issues/1098)）。**超出 dsh**：
   * dsh 的 client 宣告的 capabilities 是 `{}`（`packages/mcp/mcp-client/src/connection.ts:261`，`5badb15009`），沒有這個功能。
   *
   * `true`（預設）**不等於一定開**：只有這次組裝有人可以回答（`channel.kind === 'human'`，同 `ask_user_question`）才開，其餘照舊關著，
   * 那次呼叫落成普通的工具錯誤。**連線建起來時決定、不留到呼叫時**——新協定把這個 client 能力帶在每次呼叫的 `_meta` 裡，值在
   * 每一代連上、建這一代的工具呼叫時就定了（`tool-call.ts` 的 `toolCallOf`）。serve 的連線池因此把實際的旗標放進鍵（[#1677](https://github.com/DemianLi/nexus-agent/issues/1677)），旗標不同的組裝不共用連線。
   * 寫 `false` 是明著關掉。
   */
  elicitation: z.boolean().default(true),
  /**
   * 哪些工具要先讓人核准（[#1622](https://github.com/DemianLi/nexus-agent/issues/1622)），形狀見 [`approval.ts`](./approval.ts)。
   * **省略即 `{ default: ask }`：整台都問**。唯讀的 server 寫 `{ default: allow }`；`default: ask` 時用 `exempt` 列免問的工具
   * （server 自己公告的名字）。
   */
  approval: mcpApprovalSchema.default(() => mcpApprovalSchema.parse({})),
  /**
   * 哪些工具重做一次也沒關係：server 自己公告的名字，精確比對。省略即都不能。只記錄，不影響任何呼叫，也不影響要不要核准。
   */
  repeatable: z.array(z.string().min(1)).optional(),
});

/** 驗過的設定。 */
export type McpConfig = z.infer<typeof mcpConfigSchema>;

/** 一列 mcp 的 config 輸入面（`mcpConfigSchema` 解析之前）：清單與測試照這個形狀寫。 */
export type McpPluginOptions = z.input<typeof mcpConfigSchema>;

/** `thread.shared` 上放已預留的 `serverName` 的那一格。 */
const SERVERS = Symbol('mcp:servers');

/**
 * 在一條 thread 上掛一台 server。
 *
 * async 的，裡面做五件事：預留這台伺服器的名字、包裝 command（宣告了 `sandbox` 包進沙箱，其餘 stdio 交給 guard）、連上 server、
 * `tools/list` 拿工具、逐個註冊。五件事**都在組這條 thread 時**；per-thread 下沒連上的那一台，之後每輪開頭再試（`rounds.ts`）。
 *
 * **失敗分兩類**（[#751](https://github.com/DemianLi/nexus-agent/issues/751)）：
 *
 * - **同一條 thread 上同一個 `serverName` 掛兩次**：不管 {@link McpConfig.failOnStartupError}，後來那一列在連線之前就拋。
 *   名字預留在 `thread.shared`，那一列收掉（或在組裝裡失敗）時釋放。
 * - **套不上沙箱、連不上、列不出工具、工具註冊不上**：預設收住——撤掉這一列已經註冊的工具、收掉連線、經 `thread.logger`
 *   交出一則警告，那一列照樣掛上、這台伺服器沒有工具。寫 `failOnStartupError: true` 才拋。
 *
 * **掛上那一刻就連不上的列**：per-thread（宿主門面標了 `lateMount`）每輪開頭再試，連上就從那一輪起補上工具，憑證每次再試都重新解，核准閘門掛載時就先登記。
 * `single` 與 CLI 補不了：`single` 有連線池（`@nexus/mcp-pool` 的 `pool.ts`，[#1677](https://github.com/DemianLi/nexus-agent/issues/1677)）在背景重試，連上之後組的 thread 有工具，
 * 之前組好的沒有；CLI 不在背景重試首連。
 *
 * **掛上之後才掉的線會自動重連**（[#1099](https://github.com/DemianLi/nexus-agent/issues/1099)），見 `@nexus/mcp-pool` 的 `supervisor.ts` 檔頭：
 * 已註冊的工具物件換不掉，所以註冊的物件把呼叫委派給目前這一代連線。
 *
 * **每條 thread 才有的狀態一律活在這裡**：行程級的 {@link apply} 只登記來源；工具、閘門、隱藏規則與 hub 每條
 * thread 各一份。連線在沒有池時（CLI）每條 thread 一份，有池時（serve）向池取用、同一份設定整個行程共用（`pool.ts` 檔頭）。
 *
 * @param thread - 這條 thread。
 * @param declared - 驗過的設定。
 * @param hosts - 宿主介面的 handle（`consumes`，`provider: host`）；沒給或缺席的介面當宿主沒提供。
 * @throws 同一條 thread 上已有一列掛了同一個 `serverName`；寫了 `failOnStartupError: true` 而這一列起不來。
 */
export async function mountServer(
  thread: ToolThread,
  declared: McpConfig,
  hosts: McpHostInterfaces = {},
): Promise<void> {
  const { serverName } = declared;
  // 名字先佔住，在連線之前：重名是設定寫錯，不是伺服器不在，這一列失敗、不收成警告。
  const slots = thread.shared as { [SERVERS]?: Set<string> };
  const reserved = (slots[SERVERS] ??= new Set());
  if (reserved.has(serverName)) {
    throw new Error(
      `MCP 伺服器 "${serverName}" 在這條 thread 上已經有一列掛了，同一個 serverName 不能掛兩次`,
    );
  }
  reserved.add(serverName);
  thread.onDispose(() => {
    reserved.delete(serverName);
  });
  // 門面由 harness 給：thread 組裝時是接著宿主的那一個；啟動時的試組（前台與對話行程都有）給的是不連線的門面，`open` 當場回空清單，只驗這一列的設定。
  const hostBridge = thread.services.get(MCP_HOST_BRIDGE_SERVICE) as HostCaller | undefined;
  const rounds = hostBridge?.lateMount === true ? ensureRounds(thread) : undefined;
  const prepared = await hostRowAndConfig(thread, declared, hosts, hostBridge).catch(
    (error: unknown) => {
      unreachable(thread, declared, new McpUnreachableError(error), rounds, 'broken');
      return undefined;
    },
  );
  if (prepared === undefined) return;
  const { row: hostRow, config, credentialSource } = prepared;
  // 有人可以回答才宣告 elicitation 能力；沒人提供 channel 就是沒有答題者（同 ask-user，#669）。
  const channel = thread.services.get(CHANNEL_SERVICE) as ApprovalChannel | undefined;
  const elicitation = config.elicitation && channel?.kind === 'human';
  // 記句子要掛日誌，只有組裝時掛得上，所以不等憑證解出來。
  const viaHost = hostRow !== undefined && hostBridge !== undefined;
  const sentence = viaHost ? countSentences(thread) : undefined;
  // 憑證引用在連線之前解析（#1989）：解析不了就是這一列連不上，池裡不留東西。每次再試都重新解：憑證可能剛補上或換過。
  const prepare = (): Prepared => {
    let credentials: ResolvedCredentials;
    try {
      credentials = resolveCredentials(config, credentialSource);
    } catch (error) {
      const fixable = refersToCredentials(config) && !(error instanceof McpHeaderNameError);
      throw fixable ? error : new Hopeless(error);
    }
    if (!viaHost || sentence === undefined) return { credentials, throughHost: undefined };
    try {
      const server = hostRow(config, credentials);
      return { credentials, throughHost: { caller: hostBridge, server, sentence } };
    } catch (error) {
      throw new Hopeless(error);
    }
  };
  const open = async (signal?: AbortSignal, prepared = prepare()): Promise<Connected> =>
    connectOne(
      thread.logger,
      config,
      prepared.credentials,
      elicitation,
      prepared.throughHost,
      signal,
    );
  const missed = (error: unknown): void => {
    const hopeless = error instanceof Hopeless;
    unreachable(
      thread,
      config,
      new McpUnreachableError(hopeless ? error.cause : error),
      rounds,
      hopeless ? 'broken' : retryOf(thread, config, open, error),
    );
  };
  let first: Prepared;
  try {
    first = prepare();
  } catch (error) {
    missed(error);
    return;
  }
  // 沒走宿主時：宿主給了連線池（serve，#1677）就向池取用，一份設定整台一份連線；沒給（CLI）照舊這次組裝自己連。
  const pool =
    first.throughHost === undefined ? await hosts[MCP_POOL_SERVICE]?.forThread(thread) : undefined;
  if (pool !== undefined) {
    await applyShared(thread, config, await pool.acquire(config, elicitation, first.credentials));
    return;
  }
  const registered: (() => void)[] = [];
  let connected: Connected | undefined;
  let unregisterSource: () => void;
  try {
    // 首連與重連、池走同一個 `connectGeneration`（#1572 N0516）：`taskSupport: 'required'` 的拒絕與指引上限只寫一處。
    const connection = (connected = await open(undefined, first));
    for (const tool of connection.tools) registered.push(thread.register(tool));
    // 閘門跟工具一起進 `registered`：下面任何一步收住或拋，它跟工具一起撤掉，不留一位擋著不存在的工具的 listener。
    const rules = mcpApprovalRules(serverName, config.approval, connection.rawNameOf);
    if (rules !== undefined) registered.push(thread.gateRules!(rules));
    const row =
      rounds === undefined
        ? undefined
        : new McpServerRow(serverName, thread.logger.warn, connection, config.approval);
    if (row !== undefined) registered.push(rounds!.add(row));
    // 不會再連回來的時候，這一台的工具對模型隱藏：自己連的是放棄重連之後（dsh 此時把工具從註冊表撤掉；我們的註冊表在組裝之後撤了
    // 沒有效果，所以改在每次模型呼叫前把它們從請求的工具清單拿掉，見 `@nexus/mcp-pool` 的 `supervisor.ts` 檔頭偏離 4）；走宿主的由宿主說，
    // 放棄重連不藏，呼叫時會重連。per-thread 讀這一輪開頭定下的，回答到一半不變。
    registered.push(
      thread.admit(
        hiddenAfterGiveUp(
          connection.tools.map(({ name }) => name),
          () => (row === undefined ? connection.hidden() : row.state !== 'available'),
        ),
        {
          name: `mcp-tools-guard:${serverName}`,
        },
      ),
    );
    unregisterSource = ensureHub(thread).add(
      row === undefined ? connection.source : roundSource(row),
    );
  } catch (error) {
    // **模型看到的是整台伺服器的工具或一個都沒有**，照 dsh：註冊到一半撞了，已經註冊的撤掉（撤銷是冪等的，
    // 之後載入器因為別的理由再撤一次也沒事）。
    for (const undo of registered.reverse()) undo();
    // 這裡的資源要自己收：`thread.onDispose` 在 try 之後才登記，還沒有人接得到它。連線已經開了就得收掉，否則這個
    // 子行程會活過整個行程。收住的那條路也一樣：沒有工具就沒有理由留著它。
    await connected?.dispose();
    if (connected !== undefined) unreachable(thread, config, error, rounds, 'broken');
    else missed(error);
    return;
  }

  const { dispose } = connected;
  thread.onDispose(async () => {
    unregisterSource();
    // 取消待跑的重連、等進行中的那次收斂、收掉 client，整段一個期限（#1543）。收 client 在監督者的 `release` 裡，算在同一個期限內；
    // 期限到了還在握手的嘗試，見 `@nexus/mcp-pool` 的 `supervisor.ts` 偏離 6。
    await dispose();
  });
}

/** `thread.shared` 上放 {@link McpRounds} 的那一格。 */
const ROUNDS = Symbol('mcp:rounds');

/** 取這條 thread 的 {@link McpRounds}；第一次叫就建：掛每輪開頭那一位，並從主對話的日誌推出講過什麼。每條 thread 只有一位。 */
function ensureRounds(thread: ToolThread): McpRounds {
  const shared = thread.shared as { [ROUNDS]?: McpRounds };
  const existing = shared[ROUNDS];
  if (existing !== undefined) return existing;
  const rounds = new McpRounds();
  thread.round!(MCP_SERVER_STATE_SOURCE, (round) => rounds.begin(round));
  thread.join?.((subject) => {
    // 子代理的日誌也接：狀態訊息只寫在 root，那裡沒有這種記號。
    (subject as ObservedSubject).observe((event) => {
      rounds.observe(event);
    });
  });
  shared[ROUNDS] = rounds;
  thread.onDispose(() => {
    if (shared[ROUNDS] === rounds) delete shared[ROUNDS];
  });
  return rounds;
}

/** `thread.shared` 上記著 {@link gateLate} 掛過了的那一格。 */
const LATE_GATE = Symbol('mcp:late-gate');

/**
 * 有還沒連上、要問人的台時，掛一位照當下重算的核准閘門（{@link McpRounds.gateRules}），每條 thread 一位。登記只在組裝時做得到，而名字是誰的要到
 * 工具補上才知道。每一台都連著的對話不掛：它們各有自己的規則。
 */
function gateLate(thread: ToolThread, rounds: McpRounds): void {
  const shared = thread.shared as { [LATE_GATE]?: true };
  if (shared[LATE_GATE] === true) return;
  shared[LATE_GATE] = true;
  thread.gateRules!(() => rounds.gateRules());
  thread.onDispose(() => {
    delete shared[LATE_GATE];
  });
}

/** `thread.join()` 的參與者收到的 `SessionSubject`，只寫這裡讀的部分：插件不相依 `@nexus/session`。 */
interface ObservedSubject {
  observe(listener: (event: { readonly type: string; readonly data: unknown }) => void): void;
}

/** 一台登記進 hub 的那一份，讀這一輪開頭定下的。 */
function roundSource(row: McpServerRow): McpSource {
  return {
    serverName: row.serverName,
    get instructions() {
      return row.source?.instructions ?? '';
    },
    get state() {
      return row.state;
    },
    get late() {
      return row.late;
    },
    async request(request, signal) {
      const { source } = row;
      if (source === undefined) throw disconnected(`mcp-client(${row.serverName})`, false);
      return source.request(request, signal);
    },
  };
}

/** 走宿主的那一列：門面、宿主 `open` 收的那一份，與使用者說到第幾句。 */
interface ThroughHost {
  readonly caller: HostCaller;
  readonly server: ReturnType<McpHostRowBuilder>;
  readonly sentence: () => number | undefined;
}

/** 這一列有沒有引用憑證；沒有的，憑證檢查不過是字面值寫錯，補憑證不會好。 */
function refersToCredentials({ connection }: McpConfig): boolean {
  const values = connection.transport === 'stdio' ? connection.env : connection.headers;
  return Object.values(values ?? {}).some((value) => typeof value !== 'string');
}

/** 連線之前備好的：這一次解出來的憑證，與走宿主時要的。 */
interface Prepared {
  readonly credentials: ResolvedCredentials;
  readonly throughHost: ThroughHost | undefined;
}

/** 連上的一台，加上登記要的東西。 */
interface Connected extends McpConnection {
  readonly source: McpSource;
}

/** 再開一次也一樣：設定造不出宿主列，或宿主那邊連上了、這一側收不了它的清單或使用說明。原錯在 `cause`。 */
class Hopeless extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/**
 * 連上一台、列完工具，起監督者。只連線、不登記。
 *
 * @param signal - 舉起就放棄；只有走宿主的看它。
 * @throws 連不上、列不出工具或使用說明超過上限；拋之前已經收乾淨。
 */
async function connectOne(
  logger: ToolThread['logger'],
  config: McpConfig,
  credentials: ResolvedCredentials,
  elicitation: boolean,
  throughHost: ThroughHost | undefined,
  signal: AbortSignal | undefined,
): Promise<Connected> {
  const { serverName } = config;
  // 進度（掉線、第 n 次重連、放棄、連回來）交給 `thread.logger`：它記在這一列名下，重連發生在組裝之後也叫得動。外掛不自己寫
  // 標準錯誤，印在哪由 CLI 與 serve 決定。
  const report = (message: string): void => {
    logger.warn(message);
  };
  let hostClient: HostMcpClient | undefined;
  const attempts = attemptsOn(
    config,
    elicitation,
    credentials,
    throughHost === undefined
      ? undefined
      : async (track) => {
          const client = await HostMcpClient.open(throughHost.caller, {
            server: throughHost.server,
            elicitation,
            reconnectWaitMs: config.reconnectWaitMs,
            sentence: throughHost.sentence,
            log: report,
            ...(signal !== undefined && { signal }),
          });
          track(client as never);
          hostClient = client;
          return client as never;
        },
    report,
  );
  let first: Awaited<ReturnType<typeof attempts.first>>;
  try {
    first = await attempts.first();
  } catch (error) {
    await attempts.close();
    throw hostClient === undefined ? error : new Hopeless(error);
  }
  const label = `mcp-client(${serverName})`;
  const policy: ReconnectPolicy = config.reconnect;
  const supervisor = new Supervisor<Generation>(
    {
      label,
      policy,
      // 重連 = 收掉上一代的 SDK client、開一個新的再重新列工具：新子行程、新的 HTTP session。註冊的工具不綁哪一代，呼叫時才查目前這一代。
      // 跟池共用 `connectGeneration`：每次重連都查指引上限，超過就算這次嘗試失敗，照 dsh（`mcp-client/src/connection.ts:318-322`，
      // #1824）。新指引只拿來查，不換掉載入期定下的那一份（#1820 偏離 3）。
      connect: () => attempts.connect(),
      abandon: () => attempts.abandon(),
      close: closeGeneration,
      closed: (generation) => generation.closed,
      // dispose 最後收掉最近開的 client：被期限丟下、還在握手的嘗試，或 abandon 沒收乾淨的殘留，連一次都沒連上的也算。
      release: () => attempts.close(),
      watch(generation, onDown) {
        generation.onDown = onDown;
      },
      report,
      // dsh 這幾句是 error 級；插件 logger 只有 warn，所以退成 warn（`@nexus/mcp-pool` 的 `supervisor.ts` 檔頭偏離 6）。
      error: report,
    },
    first,
  );
  // 核准閘門用的對照：模型叫的是 public name，宣告寫的是 raw name。
  const rawNameOf = new Map<string, string>();
  const tools = first.listed.tools.map((descriptor) => {
    const tool = nexusToolOf(descriptor, config, label, attempts.redactor, () => supervisor);
    rawNameOf.set(tool.name, descriptor.name);
    return tool;
  });
  if (hostClient?.listed !== false) warnUnlisted(config, [...rawNameOf.values()], report);
  return {
    tools,
    rawNameOf,
    // 指引與資源走同一條已經連上的 SDK client，不另開連線。指引上限已在 `connectGeneration` 查過：
    // 超過上限算連線失敗，跟列不出工具走同一個出口（撤工具、收連線、警告或拋）。
    source: resourceSource(
      serverName,
      first.listed.instructions,
      config.toolCallTimeoutMs,
      attempts.redactor.scrubText,
      () => {
        const generation = supervisor.current();
        return generation?.sdk === undefined
          ? undefined
          : {
              sdk: generation.sdk,
              lost: () => {
                supervisor.down(generation);
              },
              suspect: () => {
                probeLiveness(generation, () => {
                  supervisor.stalled(generation);
                });
              },
            };
      },
    ),
    hidden: () => supervisor.gaveUp || hostClient?.hidden === true,
    dispose: () => supervisor.dispose(),
  };
}

/** `approval.exempt` 與 `repeatable` 裡 `tools/list` 沒列出的名字，各警告一則。 */
function warnUnlisted(
  { serverName, approval, repeatable }: McpConfig,
  rawNames: readonly string[],
  warn: (message: string) => void,
): void {
  for (const [field, names, effect] of [
    ['approval.exempt', unknownExempt(approval, rawNames), '照 default 被問'],
    ['repeatable', unlisted(repeatable, rawNames), '沒有作用'],
  ] as const) {
    if (names.length === 0) continue;
    warn(
      `MCP 伺服器 "${serverName}" 的 ${field} 有 tools/list 沒列出的名字：${names.join('、')}` +
        `（要寫 server 自己公告的名字；沒對到的${effect}）`,
    );
  }
}

/** 再問也不會因此就好的那幾種：宿主說停用中，或宿主不收這一列。 */
function missedState(error: unknown): McpRetry['state'] {
  if (error instanceof HostNotConnected) return error.hidden ? 'unavailable' : 'not-connected';
  const code = (error as { code?: unknown } | null)?.code;
  return code === HOST_CODES.badPayload || code === HOST_CODES.absent
    ? 'unavailable'
    : 'not-connected';
}

/** 掛載時沒連上的那一列，之後每輪開頭怎麼再試。原因跟上一次一樣就不再記。 */
function retryOf(
  thread: ToolThread,
  config: McpConfig,
  open: (signal: AbortSignal) => Promise<Connected>,
  first: unknown,
): McpRetry {
  let logged = messageOf(first);
  return {
    state: missedState(first),
    async open(signal) {
      try {
        return { kind: 'up', connection: await open(signal) };
      } catch (error) {
        const reason = messageOf(error);
        if (!signal.aborted && reason !== logged) {
          logged = reason;
          thread.logger.warn(`MCP 伺服器 "${config.serverName}" 還是沒有它的工具：${reason}`);
        }
        return error instanceof Hopeless
          ? { kind: 'broken' }
          : { kind: 'waiting', state: missedState(error) };
      }
    },
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 這一列的宿主列、憑證服務與連線用的設定。宿主列標了 `sandboxedByHost` 就原樣用 `declared`、要有門面；否則照 {@link wrapStdio} 包。
 *
 * @throws 宿主介面的取用被拒；包不了；宿主列標了 `sandboxedByHost` 而沒有宿主門面。
 */
async function hostRowAndConfig(
  thread: ToolThread,
  declared: McpConfig,
  hosts: McpHostInterfaces,
  hostBridge: HostCaller | undefined,
): Promise<{
  readonly row: McpHostRowBuilder | undefined;
  readonly config: McpConfig;
  readonly credentialSource: McpCredentials | undefined;
}> {
  const row = await hosts[MCP_HOST_ROW_SERVICE]?.forThread(thread);
  const credentialSource = await hosts[MCP_CREDENTIALS_SERVICE]?.forThread(thread);
  if (row?.sandboxedByHost !== true) {
    const config = await wrapStdio(
      declared,
      await hosts[MCP_SANDBOX_SERVICE]?.forThread(thread),
      await hosts[MCP_GUARD_SERVICE]?.forThread(thread),
    );
    return { row, config, credentialSource };
  }
  if (hostBridge === undefined) {
    throw new Error('這一列的沙箱與守衛由宿主包，沒有宿主門面就不連線');
  }
  return { row, config: declared, credentialSource };
}

/** 宣告了 `sandbox` 的 stdio 換成包過的，宿主沒給包裝就拋，不退回直接起。沒宣告的 stdio 交給 guard，包不了原樣回；非 stdio 原樣回。 */
async function wrapStdio(
  config: McpConfig,
  wrap: McpSandboxWrapper | undefined,
  guard: McpGuardWrapper | undefined,
): Promise<McpConfig> {
  const { connection } = config;
  if (connection.transport !== 'stdio') return config;
  const path = connection.env?.['PATH'];
  if (connection.sandbox === undefined) {
    const guarded = await guard?.({
      command: connection.command,
      args: connection.args ?? [],
      cwd: connection.cwd,
      path: typeof path === 'string' ? path : undefined,
    });
    if (guarded === undefined) return config;
    return { ...config, connection: { ...connection, ...guarded, args: [...guarded.args] } };
  }
  if (wrap === undefined) throw new Error('這個宿主沒有沙箱，宣告了 sandbox 的 server 不連線');
  const { sandbox, ...rest } = connection;
  const wrapped = await wrap({
    command: connection.command,
    args: connection.args ?? [],
    cwd: connection.cwd,
    readable: sandbox.readable ?? [],
    writable: sandbox.writable ?? [],
    path: typeof path === 'string' ? path : undefined,
  });
  return { ...config, connection: { ...rest, command: wrapped.command, args: [...wrapped.args] } };
}

/**
 * 這一列裝不上（沙箱包裝不了，憑證解析不了，或自己連時連不上、列不出工具、註冊不上）的出口：寫了 `failOnStartupError` 就原樣拋
 * `error`，否則警告、這一次沒有工具。server 起不來的那幾種由呼叫端先包成 `McpUnreachableError`（#4401）；註冊不上不包，server 是活著的。
 *
 * 資源 provider 的登記不看連線成敗：名字照列，呼叫時才報不可用。**沒有 `failOnStartupError` 的這一列才登記**——寫了 `true`
 * 的那一列拋出去，不在 hub 留任何東西。
 *
 * @param rounds - per-thread 每輪開頭那一位；沒有就是這條 thread 之後不再試。
 * @param next - 之後怎麼再試；`'broken'` 是再試也不會好。
 */
function unreachable(
  thread: ToolThread,
  config: McpConfig,
  error: unknown,
  rounds: McpRounds | undefined,
  next: McpRetry | 'broken',
): void {
  const { serverName } = config;
  if (config.failOnStartupError) throw error;
  const retried = rounds !== undefined && next !== 'broken';
  thread.logger.warn(
    `MCP 伺服器 "${serverName}" 套不上沙箱、連不上、列不出工具或工具註冊不上，` +
      (retried ? '目前沒有它的工具，使用者每次提問會再試' : '這一次沒有它的工具') +
      `（要讓這一列失敗就寫 failOnStartupError: true）：${messageOf(error)}`,
  );
  const hub = ensureHub(thread);
  if (rounds === undefined) {
    thread.onDispose(
      hub.add(resourceSource(serverName, '', config.toolCallTimeoutMs, String, () => undefined)),
    );
    return;
  }
  const row = new McpServerRow(serverName, thread.logger.warn, next, config.approval);
  const undos = [rounds.add(row), hub.add(roundSource(row))];
  if (retried && config.approval.default === 'ask') gateLate(thread, rounds);
  thread.onDispose(async () => {
    for (const undo of undos) undo();
    await row.dispose();
  });
}

/**
 * 有池時的 `apply`（[#1677](https://github.com/DemianLi/nexus-agent/issues/1677)）。向池取來的那一份連線**不屬於這次組裝**：這裡
 * 只登記、只撤這份註冊表的東西，收住或拋都不關連線，`onDispose` 也只撤登記。
 *
 * **一次組裝從頭到尾綁取用當下的那個監督者**：委派、放棄後隱藏、資源三處讀的都是它。池替已放棄的那一份重開之後，開著的 thread
 * 照舊停在舊的監督者上（工具隱藏、呼叫說已放棄），新 thread 拿到新的（Q5 (b)）。三處讀不同的來源的話，工具會藏起來卻叫得動。
 *
 * **斷線空窗裡照最近一代的工具清單登記**（照 dsh，見 `pool.ts` 檔頭）：委派讀目前這一代，空窗期呼叫回連不上，
 * 重連之後叫得動。
 *
 * 失敗的分法同自己連的那條：一代都還沒連上過（第一次就連不上、或還在連而等到了期限）、註冊不上，都是撤掉這份註冊表已經登記的、
 * 交出警告，寫了 `failOnStartupError: true` 就拋；第一種由池的取用包成 `McpUnreachableError` 拋出，到不了這裡。
 */
async function applyShared(
  thread: ToolThread,
  config: McpConfig,
  { shared, error: connectError }: Acquired,
): Promise<void> {
  const { serverName } = config;
  const { label, supervisor, redactor } = shared;
  const registered: (() => void)[] = [];
  let instructions = '';
  try {
    const listing = shared.listed();
    if (listing === undefined) {
      throw connectError ?? new Error(`${label}: server is disconnected`);
    }
    const names: string[] = [];
    const rawNameOf = new Map<string, string>();
    for (const descriptor of listing.tools) {
      // 池裡共用的是工具描述；`NexusTool` 每份組裝建自己的，轉接器照物件身分快取轉出來的 LangChain 工具。
      const tool = nexusToolOf(descriptor, config, label, redactor, () => supervisor);
      names.push(tool.name);
      rawNameOf.set(tool.name, descriptor.name);
      registered.push(thread.register(tool));
    }
    // 閘門一份註冊表一顆，同自己連的那條（#1622）；共用的只有連線。
    const rules = mcpApprovalRules(serverName, config.approval, rawNameOf);
    if (rules !== undefined) registered.push(thread.gateRules!(rules));
    warnUnlisted(config, [...rawNameOf.values()], (message) => {
      thread.logger.warn(message);
    });
    registered.push(
      thread.admit(
        hiddenAfterGiveUp(names, () => supervisor.gaveUp),
        {
          name: `mcp-tools-guard:${serverName}`,
        },
      ),
    );
    instructions = listing.instructions;
  } catch (error) {
    for (const undo of registered.reverse()) undo();
    // 走到這裡又寫了 `true` 的只有註冊不上：起不來的那一種 `acquire` 已經包好拋掉了（#4401）。
    if (config.failOnStartupError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    thread.logger.warn(
      `MCP 伺服器 "${serverName}" 套不上沙箱、連不上、列不出工具或工具註冊不上，這一次沒有它的工具` +
        `（要讓這一列失敗就寫 failOnStartupError: true）：${reason}`,
    );
  }
  // 資源的登記不看連線成敗（照 dsh，同自己連的那條）；讀的是同一個監督者目前這一代，背景連上之後這次組裝的資源也叫得動。
  const unregisterSource = ensureHub(thread).add(
    resourceSource(serverName, instructions, config.toolCallTimeoutMs, redactor.scrubText, () => {
      const generation = supervisor.current();
      return generation?.sdk === undefined
        ? undefined
        : {
            sdk: generation.sdk,
            lost: () => {
              supervisor.down(generation);
            },
            suspect: () => {
              probeLiveness(generation, () => {
                supervisor.stalled(generation);
              });
            },
          };
    }),
  );
  thread.onDispose(unregisterSource);
}

/** {@link apply} 向宿主要的 `tools` handle：只用得到 `threadSource`。 */
export type McpToolsHandle = Pick<ToolRegistry, 'threadSource'>;

const tools = defineHandle<McpToolsHandle>()('tools', '^2.14.0');

/** 宿主介面的 handle 宣告：選配，`provider: host`。缺席時那個介面當宿主沒提供（行為同今天）。 */
const hostInterface = <const N extends string, T>(token: N) =>
  defineHandle<HostInterfaceHandle<T>>()(token, '^1.0.0', { optional: true, provider: 'host' });

const hostPool = hostInterface<typeof MCP_POOL_SERVICE, McpConnectionPool>(MCP_POOL_SERVICE);
const hostRowInterface = hostInterface<typeof MCP_HOST_ROW_SERVICE, McpHostRowBuilder>(
  MCP_HOST_ROW_SERVICE,
);
const hostCredentials = hostInterface<typeof MCP_CREDENTIALS_SERVICE, McpCredentials>(
  MCP_CREDENTIALS_SERVICE,
);
const hostSandbox = hostInterface<typeof MCP_SANDBOX_SERVICE, McpSandboxWrapper>(
  MCP_SANDBOX_SERVICE,
);
const hostGuard = hostInterface<typeof MCP_GUARD_SERVICE, McpGuardWrapper>(MCP_GUARD_SERVICE);

/** {@link mountServer} 收的宿主介面 handle，鍵是介面名。 */
export interface McpHostInterfaces {
  readonly [MCP_POOL_SERVICE]?: HostInterfaceHandle<McpConnectionPool> | undefined;
  readonly [MCP_HOST_ROW_SERVICE]?: HostInterfaceHandle<McpHostRowBuilder> | undefined;
  readonly [MCP_CREDENTIALS_SERVICE]?: HostInterfaceHandle<McpCredentials> | undefined;
  readonly [MCP_SANDBOX_SERVICE]?: HostInterfaceHandle<McpSandboxWrapper> | undefined;
  readonly [MCP_GUARD_SERVICE]?: HostInterfaceHandle<McpGuardWrapper> | undefined;
}

/** 不提供服務，只用工具接縫；每條 thread 組的時候才掛 server，改設定從下一條 thread 起生效。 */
export const manifest = defineManifestV2({
  id: MCP_PLUGIN_NAME,
  version: '0.6.0',
  owner: '平台團隊',
  contract: 'v2',
  hooks: defineHooks('tools:gateRules', 'thread:admit', 'thread:section', 'thread:round'),
  provides: [],
  consumes: [tools, hostPool, hostRowInterface, hostCredentials, hostSandbox, hostGuard],
  config: mcpConfigSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
});

/**
 * {@link mountServer} 還經 `thread.services` 讀的宿主服務：`threadSource` 要先宣告，`thread.services.get` 才給。
 * 答題管道不是 mcp 的介面；宿主門面跟宿主列成對才走宿主，兩者都由宿主的同一次組裝給（沒有宿主時門面是回 `host_absent` 的空殼），所以留在這裡。
 */
const HOST_SERVICES = [CHANNEL_SERVICE, MCP_HOST_BRIDGE_SERVICE] as const;

/**
 * 行程級的那一次：只登記一個逐條 thread 的來源，每條 thread 組的時候才 {@link mountServer}。
 *
 * @throws 宿主的工具接縫沒有 `threadSource`。
 */
export const plugin = definePluginV2({
  manifest,
  apply(handles, config, signal) {
    if (signal.aborted) return;
    const registry = handles.tools;
    if (registry.threadSource === undefined) {
      throw new Error('mcp 要宿主的 tools.threadSource()，這個宿主沒有提供');
    }
    const hosts: McpHostInterfaces = {
      [MCP_POOL_SERVICE]: handles[MCP_POOL_SERVICE],
      [MCP_HOST_ROW_SERVICE]: handles[MCP_HOST_ROW_SERVICE],
      [MCP_CREDENTIALS_SERVICE]: handles[MCP_CREDENTIALS_SERVICE],
      [MCP_SANDBOX_SERVICE]: handles[MCP_SANDBOX_SERVICE],
      [MCP_GUARD_SERVICE]: handles[MCP_GUARD_SERVICE],
    };
    registry.threadSource((thread) => mountServer(thread, config, hosts), {
      services: HOST_SERVICES,
    });
  },
});

export const apply = plugin.apply;

/**
 * 連線斷了的錯誤長相：SDK 在 transport 已經關掉之後送請求是 `Not connected`，請求進行到一半被關是 `Connection closed`
 * （MCP 錯誤碼 -32000）。沿 `cause` 往下找。逾時、server 回的 `isError` 都不算。
 */
export function isConnectionLost(error: unknown): boolean {
  for (let current = error, depth = 0; current !== undefined && depth < 5; depth += 1) {
    const message = current instanceof Error ? current.message : String(current);
    if (/\bNot connected\b|\bConnection closed\b|MCP error -32000/u.test(message)) return true;
    current = (current as { cause?: unknown } | null)?.cause;
  }
  return false;
}

/**
 * 一顆工具的 `NexusTool`：名字是 public name，`parameters` 是 server 給的 `inputSchema` 原樣，本體「委派給目前這一代同名工具」。
 * 工具不綁哪一代：重連之後的呼叫走新的那一代；斷線期間（沒有目前這一代）工具照樣列著、呼叫失敗。
 *
 * **按了停止之後，呼叫的 reject 換成 `AbortError`**（[#1985](https://github.com/DemianLi/nexus-agent/issues/1985)），斷線判斷在換之前做。
 * `exec.signal` 是這一輪的停止訊號併上 LangGraph 的；LangGraph 那一顆（含 `timeoutMs` 的逾時）舉起時，LangChain 的 `tool()` 已經先 reject
 * 這次呼叫，這裡換不換都沒有人看。
 *
 * **判得出原因的失敗回結果、不拋**（`mcpFailureResult`）：第一行是給使用者看的中文，帶錯誤碼。迴圈的時限（{@link loopTimeoutMs}）因此要比
 * 自己判逾時晚。
 *
 * **逾時不算斷線**：工具永遠不回的 server 還活著，同一條連線上別的呼叫照常。呼叫被放棄之後才探活，沒回應才收掉重連（#2194）；
 * 收掉時進行中的呼叫算可能已經執行、不重送。走宿主時斷線與逾時都由宿主管，這裡不判。
 */
function nexusToolOf(
  descriptor: Tool,
  config: McpConfig,
  label: string,
  redactor: Redactor,
  supervisorOf: () => Supervisor<Generation> | undefined,
): NexusTool {
  const rawName = descriptor.name;
  return {
    name: publicToolName(config.serverName, rawName),
    description: descriptor.description ?? '',
    parameters: structuredClone(descriptor.inputSchema) as NexusTool['parameters'],
    rawParameters: true,
    timeoutMs: loopTimeoutMs(config),
    async execute(args, exec) {
      const failed = (failure: McpCallFailure): NexusToolResult =>
        mcpFailureResult(config.serverName, failure);
      const supervisor = supervisorOf();
      const generation = supervisor?.current();
      if (supervisor === undefined || generation === undefined) {
        return failed(disconnected(label, supervisor?.gaveUp === true));
      }
      const call = generation.calls.get(rawName);
      if (call === undefined) {
        const detail = `${label}: tool "${rawName}" is no longer offered by the server`;
        return failed(new McpCallFailure('tool_gone', { detail: redactor.scrubText(detail) }));
      }
      // 每一輪送出前取當下那一代：等人回答的期間重連過，下一輪送到新的那一代；斷線、探活記在最後送出的那一代上。
      let used = generation;
      const client = (): SdkClient => {
        const now = supervisor.current();
        if (now?.sdk === undefined) throw disconnected(label, supervisor.gaveUp);
        used = now;
        return now.sdk;
      };
      try {
        return await call(args, exec, client);
      } catch (error) {
        if (isConnectionLost(error) || isSessionExpired(error, used.sdk)) supervisor.down(used);
        else if (isRequestTimeout(error)) {
          probeLiveness(used, () => {
            supervisor.stalled(used);
          });
        }
        if (exec.signal?.aborted === true) throw asAbort(error);
        if (error instanceof McpCallFailure) return failed(error);
        throw error;
      }
    },
  };
}

/** 沒有活著的連線，而且這一側不等重連。 */
function disconnected(label: string, gaveUp: boolean): McpCallFailure {
  return new McpCallFailure('unreachable', {
    detail: gaveUp
      ? `${label}: server is disconnected and reconnection was given up — start a new conversation to reconnect`
      : `${label}: server is disconnected`,
  });
}

/** 反問最多幾輪：每一輪各有自己的執行時限。同 `@nexus/mcp-pool` 的 `tool-call.ts` 送出去的上限（10 輪回答加第一次）。 */
const MAX_ROUNDS = 11;

/** 迴圈那一側的時限只防卡死：比每一輪的「等重連、建立連線、執行、保險計時」加起來長，逾時才一定由宿主或 SDK 先判，寫得出是哪一種。 */
function loopTimeoutMs(config: McpConfig): number {
  const round = 2 * config.reconnectWaitMs + config.toolCallTimeoutMs + LOOP_MARGIN_MS;
  return Math.min(MAX_TIMER_MS, config.elicitation ? round * MAX_ROUNDS : round);
}

/** {@link loopTimeoutMs} 每一輪多留的，比 `host-pool.ts` 的保險計時長。 */
const LOOP_MARGIN_MS = 30_000;

/**
 * 放棄重連之後不放行這一台的工具，別的名字一律放行；放棄與否每次問 `gaveUp`，不拍快照。
 *
 * @param names - 這一台註冊的工具名（public name）。
 * @param gaveUp - 監督者是否已放棄重連。
 * @returns 這一台的放行決定。
 */
export function hiddenAfterGiveUp(names: readonly string[], gaveUp: () => boolean): ToolAdmission {
  const hidden = new Set(names);
  return { admits: (name) => !(gaveUp() && hidden.has(name)) };
}

/**
 * 一台 server 登記進 hub 的那一份。`acquire` 回目前這一代的 SDK client 與「這一代斷了」的通報；沒有（連不上、掉線等待重連、
 * 已放棄、已關閉）就是連不上。判得出原因的失敗丟 `McpCallFailure`，由 hub 寫成結果。逾時或被停止的請求要探活，同工具呼叫（{@link nexusToolOf}）。
 */
function resourceSource(
  serverName: string,
  instructions: string,
  timeout: number,
  scrub: (text: string) => string,
  acquire: () => { sdk: SdkClient; lost: () => void; suspect: () => void } | undefined,
): McpSource {
  return {
    serverName,
    instructions,
    async request(request: McpResourceRequest, signal: AbortSignal | undefined): Promise<unknown> {
      const held = acquire();
      if (held === undefined) throw disconnected(`mcp-client(${serverName})`, false);
      const { sdk } = held;
      const options: RequestOptions = { timeout, ...(signal !== undefined && { signal }) };
      try {
        switch (request.method) {
          case 'resources/list':
            return await sdk.listResources(cursorParams(request.cursor), options);
          case 'resources/templates/list':
            return await sdk.listResourceTemplates(cursorParams(request.cursor), options);
          case 'resources/read':
            return await sdk.readResource({ uri: request.uri }, options);
        }
      } catch (error) {
        if (isConnectionLost(error) || isSessionExpired(error, sdk)) held.lost();
        else if (isRequestTimeout(error)) held.suspect();
        if (signal?.aborted === true) throw error;
        throw callFailureOf(error, { sdk, limitMs: timeout, scrub }) ?? error;
      }
    },
  };
}

function cursorParams(cursor: string | undefined): { cursor: string } | undefined {
  return cursor === undefined ? undefined : { cursor };
}
