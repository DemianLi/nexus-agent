/**
 * stdio server 的 stderr：持續讀走，只留遮過的尾段，連不上或掛掉時寫進伺服器日誌；不進回傳的錯誤，也不進模型看得到的地方。
 * 規則同 Rust 宿主的 `harness/native/sandbox-spawner/host/src/mcp/stderr_tail.rs`，兩邊跑同一份
 * `harness/native/sandbox-spawner/credentials-vectors.json` 的 `stderrTail[]`（見 `stderr-tail.test.ts`）。
 *
 * - 尾段：最後 {@link MAX_LINES} 行、最多 {@link MAX_BYTES} 位元組，取先到的。記憶體只有尾段加上「還不能確定要不要遮」的那一小段。
 * - 遮：子行程的每個環境變數值與每個參數，長度至少 8 個 code point 的，換成 {@link MASK}。只保證這兩處：server 自己從設定檔或別處讀進來的秘密遮不到。
 * - 先遮後截：位元組進來時，尾端留住最長待遮值減一個位元組不放，前面已經確定的部分遮完才進尾段，值被切在兩次讀取之間或被上限切開都不留半截原文。
 *   取尾段與讀到 EOF 時，留住的那一段整段遮完，尾端若是某個值的開頭幾個位元組也換成 {@link MASK}：server 可能寫到一半就結束。
 *
 * @module
 */

import type { Stream } from 'node:stream';

/** 尾段最多幾行。 */
export const MAX_LINES = 20;
/** 尾段最多幾個位元組（遮過之後）。 */
export const MAX_BYTES = 4096;
/** 換掉值的字串。 */
export const MASK = '***';
/** 失敗或掛掉之後，等 stderr 讀到 EOF 最多幾毫秒：子行程已經收掉，通常立刻就到；有子孫還握著 stderr 時不再等。 */
export const DRAIN_WAIT_MS = 200;

/** 至少幾個 code point 的值才遮；與 Rust 宿主的 `MIN_VALUE_CODE_POINTS` 同值。 */
const MIN_VALUE_CODE_POINTS = 8;
const MASK_BYTES = Buffer.from(MASK);

type Span = [start: number, end: number];

/** 一個子行程的 stderr 尾段。 */
export class StderrTail {
  readonly #patterns: Buffer[];
  readonly #longest: number;
  /** 還沒遮的原文：尾端可能是某個值的開頭，要等後面的位元組進來才知道。 */
  #pending: Buffer = Buffer.alloc(0);
  /** `#pending` 開頭幾個位元組屬於已經換成 {@link MASK} 的那一段：不再輸出，留著是因為它們可能又是下一個值的開頭。 */
  #covered = 0;
  /** 遮過的尾段，最多 {@link MAX_BYTES}。 */
  #kept: Buffer = Buffer.alloc(0);
  #ended = true;
  #onEnd: (() => void)[] = [];

  /** 收一組要遮的值；不到 8 個 code point 的不遮。 */
  constructor(values: Iterable<string>) {
    const patterns: Buffer[] = [];
    for (const value of values) {
      if ([...value].length < MIN_VALUE_CODE_POINTS) continue;
      const bytes = Buffer.from(value);
      if (!patterns.some((p) => p.equals(bytes))) patterns.push(bytes);
    }
    this.#patterns = patterns;
    this.#longest = Math.max(0, ...patterns.map((p) => p.length));
  }

  /** 接上一條 stderr：持續讀走（管線不會積滿、卡住 server），讀到結束或出錯就算 EOF。 */
  attach(stream: Stream): void {
    this.#ended = false;
    stream.on('data', (chunk: Buffer | string) => {
      this.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    const end = (): void => {
      this.finish();
    };
    stream.once('end', end);
    stream.once('close', end);
    stream.once('error', end);
  }

  /** 餵一段讀到的位元組。 */
  push(bytes: Uint8Array): void {
    const pending = Buffer.concat([this.#pending, bytes]);
    this.#pending = pending;
    let safe = Math.max(0, pending.length - Math.max(0, this.#longest - 1));
    // 一個字元最多四個位元組：退三步就到字元開頭；不合法的 UTF-8 也最多退三步，留住的那一段才有上限。
    for (let back = 0; back < 3; back += 1) {
      if (safe === 0 || safe >= pending.length || !isContinuation(pending[safe]!)) break;
      safe -= 1;
    }
    if (safe === 0) return;
    // 從 `safe` 之前開始的命中，最長也在 `pending` 裡結束，所以這時已經認得出來。
    const [masked, end] = this.#mask(safe, this.#spans([]));
    this.#pending = Buffer.from(pending.subarray(safe));
    this.#covered = Math.max(0, end - safe);
    this.#keep(masked);
  }

  /** 讀到 EOF：留住的那一段不會再接下去，整段遮完放進尾段。 */
  finish(): void {
    if (this.#pending.length > 0) {
      const masked = this.#maskAll();
      this.#pending = Buffer.alloc(0);
      this.#covered = 0;
      this.#keep(masked);
    }
    this.#ended = true;
    for (const resolve of this.#onEnd.splice(0)) resolve();
  }

  /** 等 stderr 讀到 EOF，最多 `limitMs`。 */
  async settled(limitMs: number = DRAIN_WAIT_MS): Promise<void> {
    if (this.#ended) return;
    await new Promise<void>((resolve) => {
      // 不能 `unref`：`command` 起不來時 stderr 不會結束，只剩這個計時器撐住事件迴圈。
      const timer = setTimeout(resolve, limitMs);
      this.#onEnd.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** 目前的尾段（遮過）。 */
  text(): string {
    return tailOf(Buffer.concat([this.#kept, this.#maskAll()]));
  }

  /** 寫進日誌的形式：一行，換行與控制字元跳脫。沒有輸出時是 `undefined`，呼叫端不另記一行。 */
  shown(): string | undefined {
    const text = this.text();
    return text === '' ? undefined : JSON.stringify(text);
  }

  /** 現在佔了多少位元組（測試看記憶體有沒有上限）。 */
  heldBytes(): number {
    return this.#pending.length + this.#kept.length;
  }

  /** `#pending` 裡要遮的區間：每個值的所有命中（同一個值自己重疊的也算）、已經換掉的開頭，與 `found`。 */
  #spans(found: Span[]): Span[] {
    if (this.#covered > 0) found.push([0, this.#covered]);
    for (const pattern of this.#patterns) {
      let at = this.#pending.indexOf(pattern);
      for (; at !== -1; at = this.#pending.indexOf(pattern, at + 1)) {
        found.push([at, at + pattern.length]);
      }
    }
    return merged(found);
  }

  /** `#pending` 的前 `upto` 個位元組遮過的樣子，與最後那段遮掉的在哪裡結束（可能超過 `upto`）。 */
  #mask(upto: number, spans: readonly Span[]): [masked: Buffer, end: number] {
    const parts: Buffer[] = [];
    let at = 0;
    for (const [start, end] of spans) {
      if (start >= upto) break;
      parts.push(this.#pending.subarray(at, start));
      if (start > 0 || this.#covered === 0) parts.push(MASK_BYTES);
      at = end;
    }
    parts.push(this.#pending.subarray(Math.min(at, upto), upto));
    return [Buffer.concat(parts), at];
  }

  /** 整個 `#pending` 遮過的樣子，後面不會再接：尾端若是某個值的開頭也遮。 */
  #maskAll(): Buffer {
    const length = this.#pending.length;
    const partial = partialSuffix(this.#pending, this.#patterns);
    return this.#mask(length, this.#spans(partial > 0 ? [[length - partial, length]] : []))[0];
  }

  #keep(masked: Buffer): void {
    const all = Buffer.concat([this.#kept, masked]);
    this.#kept = all.length > MAX_BYTES ? Buffer.from(all.subarray(all.length - MAX_BYTES)) : all;
  }
}

/** 最後 {@link MAX_LINES} 行、最多 {@link MAX_BYTES} 位元組，取先到的；結尾的一個換行不算一行。 */
function tailOf(bytes: Buffer): string {
  let start = Math.max(0, bytes.length - MAX_BYTES);
  while (start < bytes.length && isContinuation(bytes[start]!)) start += 1;
  const text = bytes.subarray(start).toString('utf8');
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  return body.split('\n').slice(-MAX_LINES).join('\n');
}

function isContinuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

function merged(found: Span[]): Span[] {
  found.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Span[] = [];
  for (const [start, end] of found) {
    const last = out.at(-1);
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
}

/** `text` 的結尾若是某個值的開頭幾個位元組（不是整個值），回最長的那個長度。 */
function partialSuffix(text: Buffer, patterns: readonly Buffer[]): number {
  let best = 0;
  for (const pattern of patterns) {
    for (let k = Math.min(pattern.length - 1, text.length); k > best; k -= 1) {
      if (text.subarray(text.length - k).equals(pattern.subarray(0, k))) {
        best = k;
        break;
      }
    }
  }
  return best;
}
