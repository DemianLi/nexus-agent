/**
 * 一次 MCP 呼叫沒有結果的原因，與它寫成的工具結果。
 *
 * 原因只由判得出來的那一層給：走宿主時是宿主回應值裡的 `failure`（`harness/native/sandbox-spawner/host/src/mcp/bridge.rs` 的 `Failure`），
 * 自己連時看 SDK 錯誤的碼（{@link callFailureOf}）。server 回答的錯誤（`isError`、JSON-RPC 錯誤、4xx）不在這裡，照原文；所以 server 寫什麼都
 * 變不成這幾種。
 *
 * 結果的第一行是給使用者看的中文，網頁認 {@link MCP_FAILURE_CODES} 只畫那一行；後面是給模型的英文。
 *
 * @module
 */

import type { NexusToolResult } from '@nexus/tools';

/**
 * 原因 → 會話日誌與網頁看到的錯誤碼。鍵跟宿主的 `Failure::as_str` 一致，`busy` 只由對話這一側給。
 * 網頁的 `web/src/features/tool/mcp-failure.ts` 手寫同一份碼，由 harness 的 `mcp-failure-wire.test.ts` 釘住。
 */
export const MCP_FAILURE_CODES = {
  /** 沒有活著的連線；確定沒執行。 */
  unreachable: 'MCP_UNREACHABLE',
  /** 送出後斷線：可能已經執行。 */
  interrupted: 'MCP_INTERRUPTED',
  /** 超過執行時限：可能還在執行。 */
  timeout: 'MCP_TIMEOUT',
  /** 已經執行，但結果不能用。 */
  unusable: 'MCP_RESULT_UNUSABLE',
  /** 目前這條連線沒有這個工具；沒有送出。 */
  tool_gone: 'MCP_TOOL_GONE',
  /** 同時太多呼叫；沒有送出。 */
  busy: 'MCP_BUSY',
  /** 管理者停用；沒有送出。 */
  disabled: 'MCP_DISABLED',
} as const;

export type McpFailureKind = keyof typeof MCP_FAILURE_CODES;

/** 是不是 {@link McpFailureKind}：宿主送來的字串要先過這一關。 */
export function isMcpFailureKind(value: unknown): value is McpFailureKind {
  return typeof value === 'string' && Object.hasOwn(MCP_FAILURE_CODES, value);
}

export interface McpFailureDetails {
  /** 這一句話等重連等了多久（毫秒）；沒等過是 0。 */
  readonly waitedMs?: number;
  /** 執行時限（毫秒）；`timeout` 要有。 */
  readonly limitMs?: number;
  /** 給模型看的細節，已經遮過憑證。 */
  readonly detail?: string;
}

/** 判得出原因的失敗。沿路不再包一層，由插件經 {@link mcpFailureResult} 寫成結果。 */
export class McpCallFailure extends Error {
  override name = 'McpCallFailure';
  constructor(
    readonly kind: McpFailureKind,
    readonly details: McpFailureDetails = {},
    options?: ErrorOptions,
  ) {
    super(`MCP call failed (${kind})${suffix(details.detail)}`, options);
  }

  /** 細節換成遮過的，其餘照舊；`cause` 不帶。 */
  scrubbed(scrub: (text: string) => string): McpCallFailure {
    const { detail } = this.details;
    return new McpCallFailure(this.kind, {
      ...this.details,
      ...(detail !== undefined && { detail: scrub(detail) }),
    });
  }
}

const suffix = (detail: string | undefined): string =>
  detail === undefined || detail === '' ? '' : `: ${detail}`;

/** 毫秒寫成秒，最多一位小數：`60`、`1.5`。 */
const seconds = (ms: number): string => String(Math.round(ms / 100) / 10);

/** 給使用者看的那一句。 */
function sentenceOf(serverName: string, kind: McpFailureKind, details: McpFailureDetails): string {
  const server = `「${serverName}」`;
  switch (kind) {
    case 'unreachable':
      return (details.waitedMs ?? 0) > 0
        ? `${server}目前連不上，已試過重新連線。可以稍後再問一次。`
        : `${server}目前連不上。可以稍後再問一次。`;
    case 'interrupted':
      return `${server}連線中斷，這次可能已經執行。再試之前請先確認。`;
    case 'timeout':
      return `${server}超過 ${seconds(details.limitMs ?? 0)} 秒沒有完成，可能還在執行。再試之前請先確認。`;
    case 'unusable':
      return `${server}已經執行完，但結果無法使用。再試之前請先確認。`;
    case 'tool_gone':
      return `${server}已經沒有這個工具。`;
    case 'busy':
      return `${server}目前太忙，這次沒有執行。可以稍後再問一次。`;
    case 'disabled':
      return `${server}已由管理者停用。`;
  }
}

const NEXT_TIME = 'You can call it again the next time the user asks.';
const CHECK_FIRST =
  'It was not retried. Tell the user it may have taken effect, and check before calling it again.';

/** 給模型看的：有沒有執行、等了多久、什麼時候可以再叫。 */
function guidanceOf(kind: McpFailureKind, details: McpFailureDetails): string {
  switch (kind) {
    case 'unreachable': {
      const waited = details.waitedMs ?? 0;
      const tried =
        waited > 0
          ? `Reconnecting was tried for ${seconds(waited)} s in this turn and the server is still unreachable.`
          : 'There is no connection to the server.';
      return `The call was not executed. ${tried} Do not call it again in this turn. ${NEXT_TIME}`;
    }
    case 'interrupted':
      return `The connection broke after the call may have been sent, so it may already have been executed. ${CHECK_FIRST}`;
    case 'timeout':
      return `No result arrived within ${seconds(details.limitMs ?? 0)} s; the server may still be executing the call. ${CHECK_FIRST}`;
    case 'unusable':
      return `The server executed the call, but its result cannot be used. ${CHECK_FIRST}`;
    case 'tool_gone':
      return 'The server no longer offers this tool. This request was not sent.';
    case 'busy':
      return `Too many calls are running at the same time. The call was not executed. ${NEXT_TIME}`;
    case 'disabled':
      return 'An administrator disabled this server. This request was not sent.';
  }
}

/** 一次失敗寫成的工具結果：第一行中文，之後是給模型的英文；帶錯誤碼。 */
export function mcpFailureResult(serverName: string, failure: McpCallFailure): NexusToolResult {
  const { kind, details } = failure;
  const lines = [sentenceOf(serverName, kind, details), '', guidanceOf(kind, details)];
  if (details.detail !== undefined && details.detail !== '')
    lines.push(`Detail: ${details.detail}`);
  return {
    ok: false,
    content: lines.join('\n'),
    error: { name: failure.name, code: MCP_FAILURE_CODES[kind] },
  };
}

/** 判 session 過期要看的那一格；`SdkClient` 合這個形狀。 */
export interface SdkSession {
  readonly transport?: { readonly sessionId?: string | undefined } | undefined;
}

/** 請求是逾時或被中止放棄的：SDK 兩者都拋 `REQUEST_TIMEOUT`，經 LangChain 的訊號來的是 `TimeoutError`。沿 `cause` 往下找。 */
export function isRequestTimeout(error: unknown): boolean {
  for (let current = error, depth = 0; current !== undefined && depth < 5; depth += 1) {
    const { code, name, cause } = (current ?? {}) as {
      code?: unknown;
      name?: unknown;
      cause?: unknown;
    };
    if (code === 'REQUEST_TIMEOUT' || name === 'TimeoutError') return true;
    current = cause;
  }
  return false;
}

/**
 * server 忘掉了這一代的 session：
 * 這一代帶著 session id，請求回 HTTP 404。SDK 的 HTTP transport 不因此關閉、不叫 `onclose`，掉線得由呼叫端判。
 * 沒有 session id 的 404（網址錯、server 不發 session）不算。
 */
export function isSessionExpired(error: unknown, sdk: SdkSession | undefined): boolean {
  if (sdk?.transport?.sessionId === undefined) return false;
  for (let current = error, depth = 0; current !== undefined && depth < 5; depth += 1) {
    const { status, cause } = (current ?? {}) as { status?: unknown; cause?: unknown };
    if (status === 404) return true;
    current = cause;
  }
  return false;
}

/** 建立連線就失敗的碼：名字解不了、被拒、到不了、連線逾時、TLS。出現這些時請求還沒送出。 */
const DIAL_CODE =
  /^(?:ECONNREFUSED|ENOTFOUND|EAI_\w+|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT|CERT_\w+|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_\w+|ERR_TLS_\w+|ERR_SSL_\w+)$/u;

/** `fetch` 送出後斷線的碼。 */
const BROKEN_CODE = /^(?:ECONNRESET|EPIPE|UND_ERR_SOCKET|UND_ERR_BODY_TIMEOUT)$/u;

/** 自己連（`single` 與命令列）時，SDK 拋的錯是哪一種；認不出來的回 `undefined`。只看碼與狀態，不解析句子。 */
function sdkKindOf(error: unknown): McpFailureKind | undefined {
  let current = error;
  for (let depth = 0; current !== undefined && current !== null && depth < 6; depth += 1) {
    const { code, status, cause } = current as {
      code?: unknown;
      status?: unknown;
      cause?: unknown;
    };
    if (typeof status === 'number') return status >= 500 ? 'interrupted' : undefined;
    if (code === 'NOT_CONNECTED') return 'unreachable';
    if (code === 'CONNECTION_CLOSED') return 'interrupted';
    if (code === 'CLIENT_HTTP_UNEXPECTED_CONTENT' || code === 'INVALID_RESULT') return 'unusable';
    if (typeof code === 'string') {
      if (DIAL_CODE.test(code)) return 'unreachable';
      if (BROKEN_CODE.test(code)) return 'interrupted';
    }
    current = cause;
  }
  return undefined;
}

/**
 * 一次請求拋的錯換成 {@link McpCallFailure}；本來就是的只遮細節，認不出來的回 `undefined`、照原文。
 * 按了停止的不要拿來問：SDK 對停止與逾時拋的是同一種。
 *
 * @param context - `sdk`：送出這次請求的那一代；`limitMs`：這次請求的執行時限；`scrub`：細節送出前怎麼遮。
 */
export function callFailureOf(
  error: unknown,
  context: {
    readonly sdk: SdkSession | undefined;
    readonly limitMs: number;
    readonly scrub: (text: string) => string;
  },
): McpCallFailure | undefined {
  if (error instanceof McpCallFailure) return error.scrubbed(context.scrub);
  const kind = isRequestTimeout(error)
    ? 'timeout'
    : isSessionExpired(error, context.sdk)
      ? 'unreachable'
      : sdkKindOf(error);
  if (kind === undefined) return undefined;
  const detail = context.scrub(String(error));
  return new McpCallFailure(kind, { limitMs: context.limitMs, detail });
}
