/**
 * 對話行程連宿主 socket 的協定，客戶端這一側；宿主那一側是 `harness/native/sandbox-spawner/host/src/host_protocol.rs`，兩邊對同一份向量檔
 * （`harness/native/sandbox-spawner/host-vectors.json`）測。
 *
 * 框是 `u32` LE 長度加內容，內容是一份 JSON 物件，`type` 分種類。客戶端第一框送 `hello`（帶協定版本與監督行程在控制通道上給的 token）；
 * 宿主回 `hello`（收下這條連線）或 `rejected`（送完就斷）。之後客戶端送 `call`、`cancel`，宿主回 `chunk`、`result`（每個 `id`
 * 剛好一框），並主動推 `event`。只傳資料。
 *
 * `side` 是 `id` 由哪一邊發的：現在只有客戶端發呼叫（`'c'`），`'h'` 留給宿主反過來發請求。
 *
 * 宿主的 JSON 是 `serde_json`（`harness/native/sandbox-spawner/host/src/json.rs`）：`\u` 跳脫的代理對要成對，巢狀最多 {@link MAX_DEPTH} 層。
 * 數字要是有限值：`JSON.stringify` 會把 NaN 與無限大靜靜寫成 `null`。
 * 送出去的框宿主解不開就判違反協定、隔離這個行程，所以 {@link encodeClientMessage} 先把 `payload` 核過，不合就丟、不送。
 *
 * @module
 */

/**
 * 宿主連線的協定版本，跟 `host_protocol.rs` 的 `HOST_PROTOCOL_VERSION` 與向量檔的 `protocolVersion` 相同。
 * 跟監督行程控制通道的版本各自獨立。
 */
export const PROTOCOL_VERSION = 5;

/** 一框最長多少，跟 `host_protocol.rs` 的 `MAX_FRAME` 相同。 */
export const MAX_FRAME = 256 * 1024;

/** 陣列與物件加起來最多幾層，跟 `json.rs` 的 `MAX_DEPTH` 相同；框本身佔一層。 */
export const MAX_DEPTH = 32;

/** `id` 最大多少，跟 `host_protocol.rs` 的 `MAX_ID` 相同。 */
export const MAX_ID = Number.MAX_SAFE_INTEGER;

/** 宿主回的錯誤碼，跟 `host_protocol.rs` 的 `ErrorCode` 相同。 */
export const HOST_ERROR_CODES = [
  'unknown_service',
  'unknown_method',
  'bad_payload',
  'busy',
  'cancelled',
  'too_large',
  'service_error',
  'denied',
] as const;

export type HostErrorCode = (typeof HOST_ERROR_CODES)[number];

/**
 * `rejected` 叫客戶端接下來怎麼做，跟 `host_protocol.rs` 的 `RejectCode` 相同：`retry_later` 照退避重連，`quarantined` 是這個行程到結束為止
 * 都不會再被收。客戶端只看它，不看 `reason`。
 */
export const HOST_REJECT_CODES = ['retry_later', 'quarantined'] as const;

export type HostRejectCode = (typeof HOST_REJECT_CODES)[number];

export type Side = 'c' | 'h';

/** 過橋的資料。型別是一般的 JSON 值；宿主收得比較少（見檔頭），由 {@link encodeClientMessage} 在送出前核。 */
export type Json =
  null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

export type ClientMessage =
  | { readonly type: 'hello'; readonly version: number; readonly token: string }
  | {
      readonly type: 'call';
      readonly side: Side;
      readonly id: number;
      readonly service: string;
      readonly method: string;
      readonly payload: Json;
    }
  | { readonly type: 'cancel'; readonly side: Side; readonly id: number };

export type HostMessage =
  | { readonly type: 'hello'; readonly version: number }
  | { readonly type: 'rejected'; readonly code: HostRejectCode; readonly reason: string }
  | {
      readonly type: 'chunk';
      readonly side: Side;
      readonly id: number;
      readonly seq: number;
      readonly payload: Json;
    }
  | { readonly type: 'result'; readonly side: Side; readonly id: number; readonly ok: Json }
  | {
      readonly type: 'result';
      readonly side: Side;
      readonly id: number;
      readonly error: { readonly code: HostErrorCode; readonly message: string };
    }
  | {
      readonly type: 'event';
      readonly service: string;
      readonly topic: string;
      readonly payload: Json;
    };

export class HostProtocolError extends Error {
  override readonly name = 'HostProtocolError';
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

type ProtocolErrorClass = new (message: string) => Error;

/** 過不了橋的那一處：`path` 是從最外層起的鍵與索引；鍵本身不收時指到放它的那個物件。 */
export interface JsonProblem {
  readonly path: readonly string[];
  readonly reason: string;
}

function problemUnder(key: string, value: unknown, depth: number): JsonProblem | undefined {
  const problem = jsonProblem(value, depth);
  return problem && { path: [key, ...problem.path], reason: problem.reason };
}

/** 值過不過得了橋；過得了回 `undefined`。`outerDepth` 是它外面已經有幾層。 */
export function jsonProblem(value: unknown, outerDepth: number): JsonProblem | undefined {
  const here = (reason: string): JsonProblem => ({ path: [], reason });
  if (value === null || typeof value === 'boolean') return undefined;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? undefined : here('數字只收有限值');
  }
  if (typeof value === 'string') {
    return LONE_SURROGATE.test(value) ? here('字串有落單的代理對') : undefined;
  }
  if (typeof value !== 'object') return here(`不能過橋的值：${typeof value}`);
  if (outerDepth >= MAX_DEPTH) return here('巢狀太深');
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const problem = problemUnder(String(index), item, outerDepth + 1);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return here('只收純物件');
  for (const [key, item] of Object.entries(value)) {
    if (LONE_SURROGATE.test(key)) return here('鍵有落單的代理對');
    const problem = problemUnder(key, item, outerDepth + 1);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

function checkString(value: string, field: string): void {
  if (LONE_SURROGATE.test(value)) throw new HostProtocolError(`${field} 有落單的代理對`);
}

function checkId(id: number): void {
  if (!Number.isSafeInteger(id) || id < 0) throw new HostProtocolError('id 不在範圍內');
}

/** 宿主把客戶端送來的 `side:'h'` 判違反協定、隔離整個行程，所以擋在送出之前。 */
function checkSide(side: Side): void {
  if (side !== 'c') throw new HostProtocolError('客戶端送的 side 只能是 c');
}

/**
 * 編成緊湊 JSON：外層鍵照 `type` 在前的固定順序，跟宿主一致；`payload` 照 `JSON.stringify`，跟宿主重編的不一定一字不差
 * （宿主的物件鍵照碼位排序）。字串欄位有落單的代理對、`call`／`cancel` 的 `side`
 * 不是 `'c'` 或 `id` 不是 0 到 {@link MAX_ID} 的整數、`call` 的 `payload` 不合宿主的 JSON、或整框超過 {@link MAX_FRAME}，
 * 丟 {@link HostProtocolError}。
 */
export function encodeClientMessage(message: ClientMessage): Buffer {
  let text: string;
  switch (message.type) {
    case 'hello':
      checkString(message.token, 'token');
      text = JSON.stringify({ type: 'hello', version: message.version, token: message.token });
      break;
    case 'call': {
      checkSide(message.side);
      checkId(message.id);
      checkString(message.service, 'service');
      checkString(message.method, 'method');
      const problem = jsonProblem(message.payload, 1);
      if (problem !== undefined) throw new HostProtocolError(problem.reason);
      text = JSON.stringify({
        type: 'call',
        side: message.side,
        id: message.id,
        service: message.service,
        method: message.method,
        payload: message.payload,
      });
      break;
    }
    case 'cancel':
      checkSide(message.side);
      checkId(message.id);
      text = JSON.stringify({ type: 'cancel', side: message.side, id: message.id });
      break;
  }
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length > MAX_FRAME) {
    throw new HostProtocolError(`框長 ${String(bytes.length)} 超過上限 ${String(MAX_FRAME)}`);
  }
  return bytes;
}

/** 加上長度前綴。 */
export function frame(payload: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32LE(payload.length);
  return Buffer.concat([head, payload]);
}

function exactFields(value: Record<string, unknown>, keys: readonly string[]): void {
  const actual = Object.keys(value);
  if (actual.length !== keys.length + 1 || !keys.every((key) => key in value)) {
    throw new HostProtocolError('欄位不對');
  }
}

function asString(value: unknown): string {
  if (typeof value !== 'string') throw new HostProtocolError('要是字串');
  return value;
}

function asRejectCode(value: unknown): HostRejectCode {
  const code = HOST_REJECT_CODES.find((known) => known === value);
  if (code === undefined) throw new HostProtocolError('不認得的拒絕碼');
  return code;
}

function asSide(value: unknown): Side {
  if (value !== 'c' && value !== 'h') throw new HostProtocolError('side 要是 c 或 h');
  return value;
}

function asId(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new HostProtocolError('id 不在範圍內');
  }
  return value;
}

function asSeq(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new HostProtocolError('seq 不在範圍內');
  }
  return value;
}

function asError(value: unknown): { readonly code: HostErrorCode; readonly message: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HostProtocolError('error 要是物件');
  }
  const fields = value as Record<string, unknown>;
  if (Object.keys(fields).length !== 2) throw new HostProtocolError('欄位不對');
  const code = HOST_ERROR_CODES.find((known) => known === fields.code);
  if (code === undefined) throw new HostProtocolError('不認得的錯誤碼');
  if (!('message' in fields)) throw new HostProtocolError('欄位不對');
  return { code, message: asString(fields.message) };
}

/** 解宿主送來的一框；種類不認得、欄位少了或多了、型別不對都丟 {@link HostProtocolError}。 */
export function decodeHostMessage(payload: Buffer): HostMessage {
  let value: unknown;
  try {
    value = JSON.parse(payload.toString('utf8'));
  } catch {
    throw new HostProtocolError('不是 JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new HostProtocolError('不是物件');
  const fields = value as Record<string, unknown>;
  switch (fields.type) {
    case 'hello': {
      exactFields(fields, ['version']);
      const { version } = fields;
      if (
        typeof version !== 'number' ||
        !Number.isInteger(version) ||
        version < 0 ||
        version > 0xffff_ffff
      ) {
        throw new HostProtocolError('版本不是 u32');
      }
      return { type: 'hello', version };
    }
    case 'rejected':
      exactFields(fields, ['code', 'reason']);
      return {
        type: 'rejected',
        code: asRejectCode(fields.code),
        reason: asString(fields.reason),
      };
    case 'chunk':
      exactFields(fields, ['side', 'id', 'seq', 'payload']);
      return {
        type: 'chunk',
        side: asSide(fields.side),
        id: asId(fields.id),
        seq: asSeq(fields.seq),
        payload: fields.payload as Json,
      };
    case 'result': {
      if ('ok' in fields) {
        exactFields(fields, ['side', 'id', 'ok']);
        return {
          type: 'result',
          side: asSide(fields.side),
          id: asId(fields.id),
          ok: fields.ok as Json,
        };
      }
      exactFields(fields, ['side', 'id', 'error']);
      return {
        type: 'result',
        side: asSide(fields.side),
        id: asId(fields.id),
        error: asError(fields.error),
      };
    }
    case 'event':
      exactFields(fields, ['service', 'topic', 'payload']);
      return {
        type: 'event',
        service: asString(fields.service),
        topic: asString(fields.topic),
        payload: fields.payload as Json,
      };
    default:
      throw new HostProtocolError(typeof fields.type === 'string' ? '不認得的種類' : '少了 type');
  }
}

/** 邊讀邊切框：每次 `push` 回這次湊齊的框，不完整的留著等下一次。長度欄位超過上限就丟 `Fail`。 */
export class LengthPrefixedReader {
  #pending: Buffer = Buffer.alloc(0);

  readonly #maxFrame: number;
  readonly #Fail: ProtocolErrorClass;

  constructor(maxFrame: number, Fail: ProtocolErrorClass) {
    this.#maxFrame = maxFrame;
    this.#Fail = Fail;
  }

  push(chunk: Buffer): Buffer[] {
    this.#pending = this.#pending.length === 0 ? chunk : Buffer.concat([this.#pending, chunk]);
    const frames: Buffer[] = [];
    while (this.#pending.length >= 4) {
      const length = this.#pending.readUInt32LE(0);
      if (length > this.#maxFrame) {
        const Fail = this.#Fail;
        throw new Fail(`框長 ${String(length)} 超過上限 ${String(this.#maxFrame)}`);
      }
      if (this.#pending.length < 4 + length) break;
      frames.push(this.#pending.subarray(4, 4 + length));
      this.#pending = this.#pending.subarray(4 + length);
    }
    return frames;
  }
}

/** 上限 {@link MAX_FRAME}，超過丟 {@link HostProtocolError}。 */
export class FrameReader extends LengthPrefixedReader {
  constructor() {
    super(MAX_FRAME, HostProtocolError);
  }
}
