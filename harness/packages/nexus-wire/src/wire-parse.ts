/**
 * 讀方的執行期驗證：web 收到的命令回應、下行框的 `data`（四個核心 channel 與 `custom`）與 `GET /threads` 的每一列，
 * 照 `uplink-result-schema.ts`、`channel-schema.ts`、`custom-frame-schema.ts`、`thread-summary-schema.ts` 的宣告解析，不另外手寫一份形狀。
 *
 * 讀方寬鬆、產生端嚴格：每一顆先用嚴格的那份解，過了照原樣用；不過再用寬鬆的那份（物件剝掉沒宣告的欄位），過了記一筆警告、
 * 用剝過的值；還不過就是形狀不對，記一筆警告，下行丟掉那一框，上行回傳輸層的 `invalid_response`。不拋錯、不斷線。
 * 先嚴格是因為宣告裡有靠嚴格模式才分得開的支（見 `channel-schema.ts` 的 `declareChannels`）；正常的框只解一次。
 *
 * @module
 */

import { z } from 'zod';

import {
  InputRequestedDataSchema,
  LifecycleDataSchema,
  LOOSE_CHANNELS,
  MessagesDataSchema,
  ToolsDataSchema,
} from './channel-schema.js';
import {
  CUSTOM_FRAME_PAYLOAD_SCHEMAS,
  LOOSE_CUSTOM_FRAME_PAYLOAD_SCHEMAS,
} from './custom-frame-schema.js';
import type { CustomFrameSchemaName } from './custom-frame-schema.js';
import type { CommandResponse } from './envelope.js';
import type { WireErrorResponse } from './protocol.js';
import { INVALID_RESPONSE, PROCESS_DOWN_METHOD, THREAD_DEATH_CAUSES } from './protocol.js';
import type { Event, RpcMethod } from './protocol.js';
import { LOOSE_THREAD_SUMMARY_SCHEMA, ThreadSummarySchema } from './thread-summary-schema.js';
import type { ThreadSummary } from './thread-summary-schema.js';
import { LOOSE_UPLINK_RESULT_SCHEMAS, UPLINK_RESULT_SCHEMAS } from './uplink-result-schema.js';
import type { UplinkResultOf } from './uplink-result-schema.js';

/** 解析的結果：`stripped` 是嚴格的那份不收、寬鬆的那份剝掉多的欄位才收下。 */
type Parsed<T> =
  | { readonly ok: true; readonly value: T; readonly stripped: boolean }
  | { readonly ok: false; readonly problem: string };

function problemOf(error: z.ZodError): string {
  const [first] = error.issues;
  if (first === undefined) return '形狀不對';
  const path = first.path.map(String).join('.');
  return path === '' ? first.message : `${path}：${first.message}`;
}

function parsePair<T>(strict: z.ZodType<T>, loose: z.ZodType<T>, value: unknown): Parsed<T> {
  const exact = strict.safeParse(value);
  if (exact.success) return { ok: true, value: exact.data, stripped: false };
  const relaxed = loose.safeParse(value);
  if (relaxed.success) return { ok: true, value: relaxed.data, stripped: true };
  return { ok: false, problem: problemOf(exact.error) };
}

function warn(message: string): void {
  console.warn(`[nexus-wire] ${message}`);
}

const CHANNEL_DATA = {
  messages: [MessagesDataSchema, LOOSE_CHANNELS.MessagesDataSchema],
  tools: [ToolsDataSchema, LOOSE_CHANNELS.ToolsDataSchema],
  lifecycle: [LifecycleDataSchema, LOOSE_CHANNELS.LifecycleDataSchema],
  'input.requested': [InputRequestedDataSchema, LOOSE_CHANNELS.InputRequestedDataSchema],
  [PROCESS_DOWN_METHOD]: [
    z.strictObject({ cause: z.enum(THREAD_DEATH_CAUSES) }),
    z.object({ cause: z.enum(THREAD_DEATH_CAUSES) }),
  ],
} as const;

/**
 * 一顆信封已經驗過（`assertWireEvent`）的下行框，進折疊器之前驗它的 `data`。回 `undefined` 是丟掉這一框（已記警告）：
 * `data` 形狀不對（含 `null`），`method` 不認得，或 `custom` 框的名字不在 `custom-frame-schema.ts` 的表上。
 * 多出來的欄位剝掉、記警告，其餘照收。
 *
 * @param event - 信封驗過的一顆。
 * @param at - 這一顆從哪裡來（下行、歷史頁的第幾筆），只用在警告裡。
 */
export function readChannelFrame(event: Event, at: string): Event | undefined {
  const method: string = event.method;
  if (method === 'custom') return readCustomFrame(event, at);
  if (!Object.hasOwn(CHANNEL_DATA, method)) {
    warn(`${at} 的 method "${method}" 不認得，跳過這一框`);
    return undefined;
  }
  const [strict, loose] = CHANNEL_DATA[method as keyof typeof CHANNEL_DATA];
  const parsed = parsePair<unknown>(strict, loose, event.params.data);
  if (!parsed.ok) {
    warn(`${at} 的 ${method} data 形狀不對（${parsed.problem}），丟掉這一框`);
    return undefined;
  }
  if (!parsed.stripped) return event;
  warn(`${at} 的 ${method} data 有沒宣告的欄位，剝掉後收下`);
  return { ...event, params: { ...event.params, data: parsed.value } } as Event;
}

function readCustomFrame(event: Event, at: string): Event | undefined {
  const data: unknown = event.params.data;
  if (!isRecord(data)) {
    warn(`${at} 的 custom data 不是物件，丟掉這一框`);
    return undefined;
  }
  const { name } = data;
  if (typeof name !== 'string' || !Object.hasOwn(CUSTOM_FRAME_PAYLOAD_SCHEMAS, name)) {
    warn(`${at} 的 custom 名字 ${JSON.stringify(name)} 不認得，跳過這一框`);
    return undefined;
  }
  const key = name as CustomFrameSchemaName;
  const parsed = parsePair<unknown>(
    CUSTOM_FRAME_PAYLOAD_SCHEMAS[key],
    LOOSE_CUSTOM_FRAME_PAYLOAD_SCHEMAS[key],
    data['payload'],
  );
  if (!parsed.ok) {
    warn(`${at} 的 custom "${name}" 酬載形狀不對（${parsed.problem}），丟掉這一框`);
    return undefined;
  }
  const extraKeys = Object.keys(data).some((field) => field !== 'name' && field !== 'payload');
  if (!parsed.stripped && !extraKeys) return event;
  warn(`${at} 的 custom "${name}" 有沒宣告的欄位，剝掉後收下`);
  return {
    ...event,
    params: { ...event.params, data: { name, payload: parsed.value } },
  } as Event;
}

/**
 * 一支命令成功回應的 `result`，照結果表上 `method` 那一格解析。形狀不對時 `ok: false`、帶原因，警告由呼叫端記。
 *
 * @param method - 送出去的那一支。
 * @param result - 回應裡的 `result`，JSON 解出來的原樣。
 */
export function readCommandResult<M extends RpcMethod>(
  method: M,
  result: unknown,
): Parsed<UplinkResultOf<M>> {
  const strict: z.ZodType = UPLINK_RESULT_SCHEMAS[method];
  const loose: z.ZodType = LOOSE_UPLINK_RESULT_SCHEMAS[method];
  // 表上 `M` 那一格就是這一對 schema；泛型的 `M` 走不進索引存取的型別，所以在這裡收回來。
  return parsePair(strict, loose, result) as Parsed<UplinkResultOf<M>>;
}

/**
 * `GET /threads` 的一列。多的欄位剝掉、記警告；形狀不對回 `undefined`（已記警告），呼叫端照不認得的一列處理。
 *
 * @param row - 列表 `items` 裡的一格，JSON 解出來的原樣。
 * @param at - 這一列從哪裡來，只用在警告裡。
 */
export function readThreadSummary(row: unknown, at: string): ThreadSummary | undefined {
  const parsed = parsePair<ThreadSummary>(ThreadSummarySchema, LOOSE_THREAD_SUMMARY_SCHEMA, row);
  if (!parsed.ok) {
    warn(`${at} 形狀不對（${parsed.problem}）`);
    return undefined;
  }
  if (parsed.stripped) warn(`${at} 有沒宣告的欄位，剝掉後收下`);
  return parsed.value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 讀不懂的回應換成這一個傳輸層錯誤，呼叫端照命令失敗處理。 */
export function invalidResponse(id: number, message: string): WireErrorResponse {
  warn(message);
  return { type: 'error', id, error: INVALID_RESPONSE, message };
}

/**
 * 一支命令的整個回應：信封、`id` 與 `result`。對得上就回原樣（`result` 多的欄位剝掉時換成剝過的），對不上回 {@link invalidResponse}。
 *
 * - 成功回應的 `id` 要等於送出去的那一個，`result` 要過結果表上那一格。
 * - 錯誤回應的 `error`、`message` 要是字串；`id` 是送出去的那一個，或 `null`（server 讀不到請求的 `id` 時送 `null`，
 *   見 `protocol.ts` 的 `errorResponse`）。錯誤碼不逐支驗：傳輸層的碼是一個共用集合，web 對不認得的碼退到通用的文案。
 *
 * @param method - 送出去的那一支。
 * @param id - 送出去的那個 `id`。
 * @param body - 回應的 body，JSON 解出來的原樣。
 */
export function readCommandResponse<M extends RpcMethod>(
  method: M,
  id: number,
  body: unknown,
): CommandResponse<M> | WireErrorResponse {
  if (!isRecord(body)) return invalidResponse(id, `${method} 的回應不是物件`);
  if (body['type'] === 'error') {
    if (body['id'] !== id && body['id'] !== null) {
      return invalidResponse(id, `${method} 的錯誤回應編號 ${String(body['id'])} 對不上 ${id}`);
    }
    if (typeof body['error'] !== 'string' || typeof body['message'] !== 'string') {
      return invalidResponse(id, `${method} 的錯誤回應缺 error 或 message`);
    }
    return body as WireErrorResponse;
  }
  if (body['type'] !== 'success') {
    return invalidResponse(id, `${method} 的回應 type 是 ${JSON.stringify(body['type'])}`);
  }
  if (body['id'] !== id) {
    return invalidResponse(id, `${method} 的回應編號 ${String(body['id'])} 對不上 ${id}`);
  }
  const parsed = readCommandResult(method, body['result']);
  if (!parsed.ok) {
    return invalidResponse(id, `${method} 的結果形狀不對（${parsed.problem}）`);
  }
  if (parsed.stripped) warn(`${method} 的結果有沒宣告的欄位，剝掉後收下`);
  return { ...body, type: 'success', id, result: parsed.value } as CommandResponse<M>;
}
