/**
 * MCP 連線手上已解析的憑證值，從錯誤與診斷的文字裡遮掉。規則、形式與樣本同 Rust 宿主的 `harness/native/sandbox-spawner/host/src/mcp/redact.rs`，
 * 兩邊跑同一份 `harness/native/sandbox-spawner/credentials-vectors.json` 的 `redact[]`（見 `redact.test.ts`）。
 * 成功結果用的 {@link Redactor.redactText} 還沒有呼叫端，只有共用樣本在跑。
 *
 * 做法：每個值連同它的幾種編碼形式（{@link patternsOf}），在原文上找出所有命中的區間，合併重疊與相鄰的，一次換成 `[redacted]`。
 * 不是逐值各換一次，所以兩個重疊的值不會漏，占位字串也不會被後面的值打中。
 *
 * **誰能呼叫：** {@link createRedactor} 是唯一入口，呼叫端交進「這一份連線手上所有已解析的值」；值的來源由呼叫端決定，這裡不分來源。
 * 值不修剪：要修剪的由呼叫端先做（`assertUsableMcpCredential` 回的就是修過的）。
 *
 * @module
 */

/** 占位字串。 */
export const PLACEHOLDER = '[redacted]';

/** 至少幾個 code point 的值才連成功結果一起遮；與 harness 的 `MIN_MCP_CREDENTIAL_CODE_POINTS`、Rust 宿主的 `MIN_VALUE_CODE_POINTS` 同值。 */
const MIN_LONG_VALUE_CODE_POINTS = 8;

/** 一組要遮的值。 */
export interface Redactor {
  /** 錯誤與診斷的文字：所有值都遮。 */
  scrubText(text: string): string;
  /** 成功結果裡的一段文字：只遮夠長的值（短的值在正常內容裡偶然撞上的機率高，遮了會把答案改壞）。 */
  redactText(text: string): string;
  /** 沒有任何值要遮（所以兩個函式都原樣回傳）。 */
  readonly empty: boolean;
}

/** 沒有值要遮的遮蔽器，給沒有憑證引用的連線。 */
export const NO_REDACTION: Redactor = {
  scrubText: (text) => text,
  redactText: (text) => text,
  empty: true,
};

/**
 * 收一組值。空字串丟掉；重複的併成一個。
 *
 * harness 的憑證服務會拒收短值（`assertUsableMcpCredential`）；別的服務若交進短值，只遮錯誤與診斷（{@link Redactor.scrubText}），不遮成功結果。
 */
export function createRedactor(values: Iterable<string>): Redactor {
  const everywhere: Pattern[] = [];
  const errorsOnly: Pattern[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (value === '' || seen.has(value)) continue;
    seen.add(value);
    const target = [...value].length >= MIN_LONG_VALUE_CODE_POINTS ? everywhere : errorsOnly;
    for (const pattern of patternsOf(value)) target.push(pattern);
  }
  if (everywhere.length === 0 && errorsOnly.length === 0) return NO_REDACTION;
  const all = [...everywhere, ...errorsOnly];
  return {
    scrubText: (text) => replaceSpans(text, all),
    redactText: (text) => replaceSpans(text, everywhere),
    empty: false,
  };
}

/**
 * 一個值的一種編碼形式，JSON 跳脫任意層都算同一種。
 *
 * JSON 每跳脫一層，只有 `"`、`\`、`/`、控制字元與 `\u` 前面的反斜線變多，其餘的字不變。
 * 所以值在這些地方切開成 `pieces`，比對時片段要逐字相同，片段之間的反斜線只看個數，不列每一層的樣子。
 */
interface Pattern {
  /** 反斜線在這種形式裡的寫法：`\`；整段再百分號編碼的是 `%5C` 或 `%5c`。 */
  readonly escape: string;
  /** 至少一段；每一段都不是空的，裡面沒有 `escape`。 */
  readonly pieces: readonly Piece[];
  /** 值的結尾有幾個反斜線。 */
  readonly tail: number;
  /** 先找這一段（最長的），找到了才往兩側對。 */
  readonly anchor: number;
}

interface Piece {
  /** 前面至少要有幾個反斜線；`undefined` 是值的開頭而且不會被跳脫，前面有什麼都不管。 */
  readonly minEscapes: number | undefined;
  readonly text: string;
}

/**
 * 一個值的所有比對樣式。收的形式：
 *
 * - 原值，與它的 UTF-8 位元組被當成 Latin-1 解讀後的樣子；
 * - 上面兩種在 JSON 字串裡跳脫任意層的樣子（含把 `/` 寫成 `\/` 的）；
 * - 以上每一種整段再 `encodeURIComponent` 或 form 編碼（空白寫成 `+`）。
 *
 * 百分號與 `\u` 的十六進位只收全大寫與全小寫，不收同一段裡大小寫混用的；兩者的大小寫各自算。
 */
function patternsOf(value: string): Pattern[] {
  const out = new Map<string, Pattern>();
  const add = (pattern: Pattern): void => void out.set(JSON.stringify(pattern), pattern);
  const latin1 = Array.from(encoder.encode(value), (byte) => String.fromCharCode(byte)).join('');
  for (const shown of new Set([value, latin1])) {
    for (const spelling of SPELLINGS) {
      add(patternOf(shown, spelling, '\\', (text) => text));
      for (const upper of [true, false]) {
        for (const form of [false, true]) {
          const encode = (text: string): string => percent(text, upper, form);
          add(patternOf(shown, spelling, upper ? '%5C' : '%5c', encode));
        }
      }
    }
  }
  return [...out.values()];
}

function literalPattern(text: string): Pattern {
  return { escape: '\\', pieces: [{ minEscapes: undefined, text }], tail: 0, anchor: 0 };
}

/**
 * 控制字元與非 ASCII 字元怎麼寫。`raw` 兩種都照原樣；其餘照 JSON，控制字元跳脫，
 * `ascii` 為真時非 ASCII 字元也寫成 `\uXXXX`（補充平面用代理對），`upper` 是十六進位的大小寫。
 */
type Spelling = 'raw' | { readonly ascii: boolean; readonly upper: boolean };

const SPELLINGS: readonly Spelling[] = [
  'raw',
  { ascii: false, upper: false },
  { ascii: false, upper: true },
  { ascii: true, upper: false },
  { ascii: true, upper: true },
];

const CONTROL_LETTERS: ReadonlyMap<string, string> = new Map([
  ['\n', 'n'],
  ['\r', 'r'],
  ['\t', 't'],
  ['\b', 'b'],
  ['\f', 'f'],
]);

/** `char` 跳脫之後，每個反斜線後面的字；照原樣寫的是空的。 */
function codesOf(char: string, spelling: Spelling): string[] {
  if (spelling === 'raw') return [];
  const letter = CONTROL_LETTERS.get(char);
  if (letter !== undefined) return [letter];
  if (char >= ' ' && !(spelling.ascii && char > '\x7f')) return [];
  return Array.from({ length: char.length }, (_, i) => {
    const hex = char.charCodeAt(i).toString(16).padStart(4, '0');
    return `u${spelling.upper ? hex.toUpperCase() : hex}`;
  });
}

/** 值照 `spelling` 寫、跳脫零層到任意層的樣子。`encode` 編片段的每個字元，`escape` 是反斜線編過的樣子。 */
function patternOf(
  value: string,
  spelling: Spelling,
  escape: string,
  encode: (text: string) => string,
): Pattern {
  const pieces: { minEscapes: number | undefined; text: string }[] = [];
  let escapes = 0;
  for (const char of value) {
    if (char === '\\') {
      escapes += 1;
      continue;
    }
    const codes = codesOf(char, spelling);
    if (codes.length > 0) {
      codes.forEach((text, i) => pieces.push({ minEscapes: (i === 0 ? escapes : 0) + 1, text }));
    } else {
      const last = pieces.at(-1);
      const plain = escapes === 0 && char !== '"' && char !== '/';
      if (plain && last !== undefined) last.text += encode(char);
      else pieces.push({ minEscapes: plain ? undefined : escapes, text: encode(char) });
    }
    escapes = 0;
  }
  const first = pieces[0];
  // 值只有反斜線：跳脫過的樣子就是好幾個原值接在一起，逐字找就夠。
  if (first === undefined) return literalPattern(escape.repeat(escapes));
  if (pieces.length === 1 && first.minEscapes === undefined && escapes === 0) {
    return literalPattern(first.text);
  }
  let anchor = 0;
  pieces.forEach((piece, i) => {
    if (piece.text.length > pieces[anchor]!.text.length) anchor = i;
  });
  return { escape, pieces, tail: escapes, anchor };
}

const UNRESERVED = /^[A-Za-z0-9]$/u;
const encoder = new TextEncoder();

/** `encodeURIComponent`（`form` 為假）或 `application/x-www-form-urlencoded`（`form` 為真），十六進位大寫或小寫。 */
function percent(value: string, upper: boolean, form: boolean): string {
  const keepExtra = form ? '*-._' : "-_.!~*'()";
  let out = '';
  for (const byte of encoder.encode(value)) {
    const char = String.fromCharCode(byte);
    if (byte < 0x80 && (UNRESERVED.test(char) || keepExtra.includes(char))) {
      out += char;
    } else if (form && byte === 0x20) {
      out += '+';
    } else {
      const hex = byte.toString(16).padStart(2, '0');
      out += `%${upper ? hex.toUpperCase() : hex}`;
    }
  }
  return out;
}

/** 第 `index` 段從 `at` 開始，往左對完它前面的所有片段，回整個值的起點；對不上回 -1。值開頭的反斜線全算它的。 */
function startOf(text: string, pattern: Pattern, index: number, at: number): number {
  const { escape, pieces } = pattern;
  for (let i = index; i >= 0; i -= 1) {
    const min = pieces[i]!.minEscapes;
    if (min === undefined) return at;
    let count = 0;
    while (at >= escape.length && text.startsWith(escape, at - escape.length)) {
      at -= escape.length;
      count += 1;
    }
    if (count < min) return -1;
    if (i > 0) {
      const before = pieces[i - 1]!.text;
      if (!text.endsWith(before, at)) {
        // 少算一個反斜線再試：值的第一個字是 `C`、前面碰巧是 `%5` 時，會把它當成反斜線的尾巴。
        at += escape.length;
        if (count <= min || !text.endsWith(before, at)) return -1;
      }
      at -= before.length;
    }
  }
  return at;
}

/** 第 `index` 段在 `at` 結束，往右對完它後面的所有片段，回整個值的終點；對不上回 -1。 */
function endOf(text: string, pattern: Pattern, index: number, at: number): number {
  const { escape, pieces, tail } = pattern;
  const escapesFrom = (from: number): number => {
    let count = 0;
    while (text.startsWith(escape, from + count * escape.length)) count += 1;
    return count;
  };
  for (let i = index + 1; i < pieces.length; i += 1) {
    const { minEscapes = 0, text: next } = pieces[i]!;
    const count = escapesFrom(at);
    if (count < minEscapes) return -1;
    at += count * escape.length;
    if (!text.startsWith(next, at)) return -1;
    at += next.length;
  }
  if (tail === 0) return at;
  // 值的結尾是反斜線：每跳脫一層個數加倍。多出來、湊不滿一層的，是後面那個字自己的跳脫。
  const count = escapesFrom(at);
  if (count < tail) return -1;
  let taken = tail;
  while (taken * 2 <= count) taken *= 2;
  return at + taken * escape.length;
}

/** 找出所有樣式在 `text` 裡的命中區間（同一個樣式自己重疊的也找），合併重疊與相鄰的，每一段換成 {@link PLACEHOLDER}。 */
function replaceSpans(text: string, patterns: readonly Pattern[]): string {
  const spans: [number, number][] = [];
  for (const pattern of patterns) {
    const { escape, pieces, tail } = pattern;
    const escaped = tail > 0 || pieces.some(({ minEscapes = 0 }) => minEscapes > 0);
    if (escaped && !text.includes(escape)) continue;
    const anchor = pieces[pattern.anchor]!.text;
    // 從命中處的下一個位置再找：`aa` 在 `aaa` 裡有兩處。
    for (let at = text.indexOf(anchor); at !== -1; at = text.indexOf(anchor, at + 1)) {
      const start = startOf(text, pattern, pattern.anchor, at);
      if (start === -1) continue;
      const end = endOf(text, pattern, pattern.anchor, at + anchor.length);
      if (end !== -1) spans.push([start, end]);
    }
  }
  if (spans.length === 0) return text;
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const [start, end] of spans) {
    const last = merged.at(-1);
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  let out = '';
  let at = 0;
  for (const [start, end] of merged) {
    out += text.slice(at, start) + PLACEHOLDER;
    at = end;
  }
  return out + text.slice(at);
}

/**
 * 換成只帶遮過訊息的 Error：訊息、字串的 `name` 與字串的 `code` 都過 `scrub`；`status` 與數字的 `code` 原樣留著。`isRequestTimeout` 沿 `cause` 讀
 * `code`／`name` 認逾時；`isConnectionLost` 讀訊息認斷線（遮蔽只換命中的區段，關鍵字一般留得住；值若恰好是關鍵字的一部分，例如 `?state=connected`，會被切斷）；`status` 原樣留著。原 error 上的其他屬性與 `cause`、`stack` 可能帶憑證或網址，不沿用。
 *
 * **已知限制：** 數字的 `code` 與 `status` 不遮。全數字的憑證被 server 回顯成整數錯誤碼時，會原樣留在副本上。harness 的憑證服務拒收不到 8 個
 * code point 的值（`assertUsableMcpCredential`），JSON-RPC 與 HTTP 的錯誤碼沒有這麼長。
 *
 * @param scrub - 文字怎麼遮：`redactor.scrubText`；HTTP 連線的遮蔽器已含網址（`withUrlScrubbing`）。
 */
export function scrubbedCopy(error: unknown, scrub: (text: string) => string): Error {
  const source = (error ?? {}) as { name?: unknown; status?: unknown; code?: unknown };
  const copy = new Error(scrub(error instanceof Error ? error.message : String(error)));
  if (typeof source.name === 'string') copy.name = scrub(source.name);
  Object.assign(
    copy,
    typeof source.status === 'number' && { status: source.status },
    typeof source.code === 'number' && { code: source.code },
    typeof source.code === 'string' && { code: scrub(source.code) },
  );
  return copy;
}
