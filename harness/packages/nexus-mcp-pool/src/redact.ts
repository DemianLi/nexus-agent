/**
 * MCP 連線手上已解析的憑證值，從錯誤與診斷的文字裡遮掉。規則、形式與樣本同 Rust 宿主的 `harness/native/sandbox-spawner/host/src/mcp/redact.rs`，
 * 兩邊跑同一份 `harness/native/sandbox-spawner/credentials-vectors.json` 的 `redact[]`（見 `redact.test.ts`）。
 * 成功結果用的 {@link Redactor.redactText} 還沒有呼叫端，只有共用樣本在跑。
 *
 * 做法：每個值連同它的各種寫法（{@link Pattern}），在原文上找出所有命中的區間，合併重疊與相鄰的，一次換成 `[redacted]`。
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
    target.push(patternOf(value));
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
 * 一個值的比對樣式：把值逐字拆開，每個字各有幾種寫法（{@link Glyph}），文字要把每個字依序寫出來才算命中。
 *
 * 一種編碼器對整個值只用一種寫法，這裡不要求：每個字各自對得上就算，所以不必一種編碼器列一張表。
 * JSON 每跳脫一層只會讓反斜線變多，反斜線因此只看個數。
 */
interface Pattern {
  readonly letters: readonly Letter[];
  /** 值的結尾有幾個反斜線。 */
  readonly tail: number;
  /** 一串反斜線裡最多有幾個 `%5C` 其實是湊巧同形的字：值裡照原樣寫的 `%5C`，或值開頭的 `C` 接在 `%5` 後面。 */
  readonly slack: number;
  /** 先找這一段，找到了才往兩側對。文字裡沒有 `%` 時用 `plain`（任何寫法都不變的 ASCII），有的時候用 `alnum`（只有英數字）。 */
  readonly plain: Anchor | undefined;
  readonly alnum: Anchor | undefined;
  /** 沒有那一段可找時，從值的第一個字的每一種寫法找起。 */
  readonly starts: readonly Start[];
}

/** 第一個字的一種寫法的開頭。 */
interface Start {
  readonly text: string;
  /** 值前面的反斜線也要算進來時，這一串到 `text` 的第幾個字元為止；不用算是 `undefined`。 */
  readonly escapes: number | undefined;
}

interface Anchor {
  /** 從第幾個字到第幾個字（不含）。 */
  readonly first: number;
  readonly last: number;
  readonly text: string;
}

/** 值裡的一個字（反斜線不算字，併進後面那個字的 `escapes`）。 */
interface Letter {
  /** 值在這個字前面有幾個反斜線。 */
  readonly escapes: number;
  /** `"` 與 `/`：JSON 會跳脫，所以前面的反斜線可以更多。 */
  readonly quoted: boolean;
  /** 前面沒有反斜線要數。 */
  readonly bare: boolean;
  /** 這個字本身，與它的 UTF-8 位元組被解讀錯一次、兩次的樣子。 */
  readonly shown: readonly (readonly Glyph[])[];
}

/** 一個字元的幾種寫法：照原樣、百分號編碼、JSON 的跳脫。空白另收 `+`。 */
interface Glyph {
  readonly raw: string;
  /** UTF-8 位元組的 `%XX`；英數字不會被編，是空的。 */
  readonly percent: string;
  /** JSON 跳脫之後每個反斜線後面的字（補充平面用代理對，有兩個）；JSON 照原樣寫的是空的。 */
  readonly codes: readonly string[];
}

const encoder = new TextEncoder();

/** 位元組被解讀錯幾次還認得。 */
const MISREADINGS = 2;

/** WHATWG 的 windows-1252 在 0x80–0x9F 的字，其餘同 Latin-1。沒有對應字元的五個位元組是同碼位的控制字元。 */
const WINDOWS_1252_HIGH = '€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ';

const latin1 = (byte: number): string => String.fromCharCode(byte);
const windows1252 = (byte: number): string => WINDOWS_1252_HIGH[byte - 0x80] ?? latin1(byte);

const CONTROL_LETTERS: ReadonlyMap<string, string> = new Map([
  ['\n', 'n'],
  ['\r', 'r'],
  ['\t', 't'],
  ['\b', 'b'],
  ['\f', 'f'],
]);

function glyphOf(raw: string): Glyph {
  const percent = /^[A-Za-z0-9]$/u.test(raw)
    ? ''
    : Array.from(
        encoder.encode(raw),
        (byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`,
      ).join('');
  const letter = CONTROL_LETTERS.get(raw);
  let codes: string[] = [];
  if (letter !== undefined) codes = [letter];
  else if (raw < ' ' || raw > '~') {
    codes = Array.from(
      { length: raw.length },
      (_, i) => `u${raw.charCodeAt(i).toString(16).padStart(4, '0')}`,
    );
  }
  return { raw, percent, codes };
}

function letterOf(char: string, escapes: number): Letter {
  const shown = new Set([char]);
  for (let i = 0; i < MISREADINGS; i += 1) {
    for (const text of [...shown]) {
      for (const table of [latin1, windows1252]) {
        shown.add(Array.from(encoder.encode(text), table).join(''));
      }
    }
  }
  const quoted = char === '"' || char === '/';
  return {
    escapes,
    quoted,
    bare: escapes === 0 && !quoted && glyphOf(char).codes.length === 0,
    shown: Array.from(shown, (text) => Array.from(text, glyphOf)),
  };
}

/** `value` 不是空的。 */
function patternOf(value: string): Pattern {
  const letters: Letter[] = [];
  let escapes = 0;
  for (const char of value) {
    if (char === '\\') {
      escapes += 1;
    } else {
      letters.push(letterOf(char, escapes));
      escapes = 0;
    }
  }
  return {
    letters,
    tail: escapes,
    slack: value.split('%').length,
    plain: anchorOf(letters, /^[^ ]$/u),
    alnum: anchorOf(letters, /^[A-Za-z0-9]$/u),
    starts: startsOf(letters[0]),
  };
}

/** 反斜線的每一種寫法。 */
const ESCAPES = ['\\', '%5C', '%5c'];

/** 第一個字的每一種寫法各找哪一段。沒有 `first` 時，值只有反斜線。 */
function startsOf(first: Letter | undefined): Start[] {
  if (first === undefined) return ESCAPES.map((text) => ({ text, escapes: undefined }));
  const plain = first.escapes > 0 || first.quoted ? 0 : undefined;
  const out = new Map<string, Start>();
  const add = (text: string, escapes: number | undefined): void =>
    void out.set(text, { text, escapes });
  for (const [glyph] of first.shown) {
    const { raw, percent, codes } = glyph!;
    add(raw, plain);
    if (raw === ' ') add('+', plain);
    // 只看第一個位元組，兩個十六進位數字各自有大小寫。
    for (const high of anyCase(percent.slice(1, 2))) {
      for (const low of anyCase(percent.slice(2, 3))) add(`%${high}${low}`, plain);
    }
    for (const code of codes.slice(0, 1)) {
      for (const escape of ESCAPES) add(escape + code.charAt(0), escape.length);
    }
  }
  return [...out.values()];
}

const anyCase = (digit: string): Set<string> =>
  new Set(digit === '' ? [] : [digit, digit.toLowerCase()]);

/** 最長的一段連續的字，每個都是 `fixed` 的 ASCII，前面也沒有反斜線要數。 */
function anchorOf(letters: readonly Letter[], fixed: RegExp): Anchor | undefined {
  let best: Anchor | undefined;
  let text = '';
  letters.forEach((letter, i) => {
    const { raw } = letter.shown[0]![0]!;
    text = letter.bare && fixed.test(raw) ? text + raw : '';
    if (text.length > (best?.text.length ?? 0)) {
      best = { first: i + 1 - text.length, last: i + 1, text };
    }
  });
  return best;
}

/** `text` 在 `at` 是不是寫著 `want`，英文字母不分大小寫。`want` 是 `%XX` 或 {@link Glyph} 的 `codes` 之一，空的算不是。 */
function isHex(text: string, at: number, want: string): boolean {
  for (let i = 0; i < want.length; i += 1) {
    const expected = want.charCodeAt(i);
    const got = text.charCodeAt(at + i);
    // 0x20 是 ASCII 大小寫差的那一位，只有英文字母（0x40 以上）能這樣比。
    if (got !== expected && (expected < 0x40 || (got ^ expected) !== 0x20)) return false;
  }
  return want !== '';
}

/** `text` 在 `at` 是不是反斜線後面的 `code`：第一個字要相同，`u` 後面的十六進位不分大小寫。 */
function isCode(text: string, at: number, code: string): boolean {
  return text.charCodeAt(at) === code.charCodeAt(0) && isHex(text, at, code);
}

/** `text` 在 `at` 若是一個反斜線（`\` 或 `%5C`），回它占幾個字元，否則回 0。 */
function escapeAt(text: string, at: number): number {
  const code = text.charCodeAt(at);
  if (code === 0x5c) return 1;
  return code === 0x25 && (text.startsWith('%5C', at) || text.startsWith('%5c', at)) ? 3 : 0;
}

/** 同 {@link escapeAt}，看到 `end` 為止的那一個。 */
function escapeBefore(text: string, end: number): number {
  if (text.charCodeAt(end - 1) === 0x5c) return 1;
  return end >= 3 && escapeAt(text, end - 3) === 3 ? 3 : 0;
}

/** 這麼長的一串反斜線才記下來，短的重量一次比較快。 */
const LONG_RUN = 32;

/** 從一串反斜線的一端往回試，最多看這麼多個。 */
const MAX_STEPS_BACK = 256;

/**
 * 一段文字裡的每一串反斜線到哪裡為止。值裡的字湊巧落在 `%5C` 上時，同一串會從裡面的每一處再問一次；
 * 長的一串量過就記住，不然時間是平方成長。
 *
 * 同一串可以混著 `\` 與 `%5C`：編過一次、留著沒編的字之後又被 JSON 跳脫。
 */
class Runs {
  readonly #after = new Map<number, number>();
  readonly #same = new Map<number, number>();
  readonly #before = new Map<number, number>();

  constructor(readonly text: string) {}

  /** 從 `at` 起的一串往右到哪裡。 */
  after(at: number): number {
    return this.#far(this.#after, at, (from) => escapeAt(this.text, from));
  }

  /** 同 {@link after}，只算跟 `at` 那一個同一種寫法的。 */
  afterSame(at: number): number {
    const width = escapeAt(this.text, at);
    return this.#far(this.#same, at, (from) => (escapeAt(this.text, from) === width ? width : 0));
  }

  /** 到 `end` 為止的一串往左到哪裡。 */
  before(end: number): number {
    return this.#far(this.#before, end, (from) => -escapeBefore(this.text, from));
  }

  #far(known: Map<number, number>, at: number, widthAt: (from: number) => number): number {
    let far = at;
    let count = 0;
    for (let width = widthAt(far); width !== 0; width = widthAt(far)) {
      const end = known.get(far);
      if (end !== undefined) {
        far = end;
        break;
      }
      far += width;
      count += 1;
    }
    if (count >= LONG_RUN) {
      for (let from = at; from !== far && !known.has(from); from += widthAt(from)) {
        known.set(from, far);
      }
    }
    return far;
  }
}

/**
 * 一串反斜線的一端最多 `slack` 個 `%5C` 是湊巧同形的字。回的函式問 `at` 的那一個：`true` 是能當成湊巧同形的，
 * `false` 是不能、但再過去的還可能，`undefined` 是不用再看了。
 * 大小寫各自算額度：值裡的 `C` 只跟其中一種相同。`\` 不會湊巧同形。
 */
function twins(slack: number): (text: string, at: number) => boolean | undefined {
  let upper = slack;
  let lower = slack;
  let steps = MAX_STEPS_BACK;
  return (text, at) => {
    steps -= 1;
    if (steps < 0) return undefined;
    if (text.startsWith('%5C', at)) return (upper -= 1) >= 0;
    if (text.startsWith('%5c', at)) return (lower -= 1) >= 0;
    return false;
  };
}

/** 從 `at` 起往右對一個字元，值在它前面有 `escapes` 個反斜線；`out` 收每一個可能的終點。 */
function glyphAfter(
  glyph: Glyph,
  runs: Runs,
  at: number,
  escapes: number,
  quoted: boolean,
  slack: number,
  out: number[],
): void {
  const { raw, percent, codes } = glyph;
  const { text } = runs;
  const plain = (from: number): void => {
    if (text.startsWith(raw, from) || (raw === ' ' && text.startsWith('+', from))) {
      add(out, from + raw.length);
    }
    if (isHex(text, from, percent)) add(out, from + percent.length);
  };
  if (escapes === 0) {
    plain(at);
    if (!quoted && codes.length === 0) return;
  }
  // 值自己的反斜線到 `own` 為止；跳脫的字前面還要再多一個，至少到 `more`。
  let own = at;
  for (let n = 0; n < escapes; n += 1) {
    const width = escapeAt(text, own);
    if (width === 0) return;
    own += width;
  }
  const more = own + (escapeAt(text, own) || Infinity);
  // 湊巧同形的 `%5C` 在這一串的右端：每拿掉一個就再試一次。
  const isTwin = twins(slack);
  let from = runs.after(at);
  let trying: boolean | undefined = true;
  while (trying !== undefined && from > at && from >= own) {
    if (trying && (escapes > 0 || quoted)) plain(from);
    if (trying && from >= more && codes.length > 0) codesAfter(codes, runs, from, out);
    const width = escapeBefore(text, from);
    from -= width;
    trying = isTwin(text, from);
    // 右端的 `%5C` 沒有額度了，再過去就是真的反斜線。
    if (trying === false && width === 3) return;
  }
}

/** 第一個反斜線之後的 `codes`；後面每一個前面都要再有反斜線。 */
function codesAfter(codes: readonly string[], runs: Runs, at: number, out: number[]): void {
  for (const [i, code] of codes.entries()) {
    if (i > 0) {
      if (escapeAt(runs.text, at) === 0) return;
      at = runs.after(at);
    }
    if (!isCode(runs.text, at, code)) return;
    at += code.length;
  }
  add(out, at);
}

/** 到 `end` 為止往左對一個字元，值在它前面有 `escapes` 個反斜線；`out` 收每一個可能的起點。 */
function glyphBefore(
  glyph: Glyph,
  runs: Runs,
  end: number,
  escapes: number,
  quoted: boolean,
  slack: number,
  out: number[],
): void {
  const { raw, percent, codes } = glyph;
  const { text } = runs;
  const before = (at: number, min: number): void => {
    // 至少要有 `min` 個，所以起點最晚在 `latest`。
    let latest = at;
    for (let n = 0; n < min; n += 1) {
      const width = escapeBefore(text, latest);
      if (width === 0) return;
      latest -= width;
    }
    // 湊巧同形的 `%5C` 在這一串的左端：每拿掉一個就再試一次。
    const isTwin = twins(slack);
    let start = runs.before(at);
    let trying: boolean | undefined = true;
    while (trying !== undefined && start <= latest) {
      if (trying) add(out, start);
      if (start === at) return;
      trying = isTwin(text, start);
      start += escapeAt(text, start);
    }
  };
  const plain = (at: number): void => {
    if (escapes > 0 || quoted) before(at, escapes);
    else add(out, at);
  };
  if (text.endsWith(raw, end) || (raw === ' ' && text.endsWith('+', end))) {
    plain(end - raw.length);
  }
  if (end >= percent.length && isHex(text, end - percent.length, percent)) {
    plain(end - percent.length);
  }
  if (codes.length === 0) return;
  let at = end;
  for (let i = codes.length - 1; i >= 0; i -= 1) {
    at -= codes[i]!.length;
    if (!isCode(text, at, codes[i]!)) return;
    if (i > 0) {
      if (escapeBefore(text, at) === 0) return;
      at = runs.before(at);
    }
  }
  before(at, escapes + 1);
}

function add(out: number[], at: number): void {
  if (!out.includes(at)) out.push(at);
}

/** 先看一個字元就知道對不上的，不用細看。 */
function mayStart(glyph: Glyph, text: string, at: number): boolean {
  const next = text.charCodeAt(at);
  return next === glyph.raw.charCodeAt(0) || next === 0x5c || next === 0x25 || next === 0x2b;
}

/** 從每一個 `from` 再對一個字：`after` 為真往右，否則往左。回每一個可能停下的位置。 */
function step(
  letter: Letter,
  runs: Runs,
  from: readonly number[],
  slack: number,
  after: boolean,
): number[] {
  const { escapes, quoted, shown } = letter;
  const { raw } = shown[0]![0]!;
  const { text } = runs;
  // 照原樣寫的 ASCII 最常見，而且沒有別的寫法跟它同形。`%` 例外：它也是每一種百分號編碼的開頭。
  if (from.length === 1 && shown.length === 1 && escapes === 0 && raw !== '%') {
    if (after && text.startsWith(raw, from[0])) return [from[0]! + 1];
    if (!after && letter.bare && text.endsWith(raw, from[0])) return [from[0]! - 1];
  }
  const out: number[] = [];
  const go = after ? glyphAfter : glyphBefore;
  for (const glyphs of shown) {
    if (after && from.length === 1 && !mayStart(glyphs[0]!, text, from[0]!)) continue;
    let ends = from;
    for (let n = 0; n < glyphs.length && ends.length > 0; n += 1) {
      const i = after ? n : glyphs.length - 1 - n;
      const next: number[] = [];
      // 值自己的反斜線只算在第一個字元前面。
      for (const at of ends) {
        go(glyphs[i]!, runs, at, i === 0 ? escapes : 0, i === 0 && quoted, slack, next);
      }
      ends = next;
    }
    for (const at of ends) add(out, at);
  }
  return out;
}

/** 前 `count` 個字在 `end` 結束時，回最早的起點；對不上回 -1。 */
function startOf(pattern: Pattern, runs: Runs, count: number, end: number): number {
  let from = [end];
  for (let i = count - 1; i >= 0; i -= 1) {
    from = step(pattern.letters[i]!, runs, from, pattern.slack, false);
    if (from.length === 0) return -1;
  }
  return Math.min(...from);
}

/** 從 `at` 起對第 `first` 個字到值的結尾，回最晚的終點；對不上回 -1。 */
function endOf(pattern: Pattern, runs: Runs, first: number, at: number): number {
  const { letters, tail, slack } = pattern;
  let from = [at];
  for (let i = first; i < letters.length; i += 1) {
    from = step(letters[i]!, runs, from, slack, true);
    if (from.length === 0) return -1;
  }
  if (tail === 0) return Math.max(...from);
  let end = -1;
  for (const start of from) {
    const width = escapeAt(runs.text, start);
    if (width === 0) continue;
    if (letters.length === 0) {
      // 整個值只有反斜線：一串裡的每一段都是它。
      const last = runs.after(start);
      if (hasEscapes(runs.text, start, tail)) end = last;
      continue;
    }
    // 結尾的一串只算同一種寫法：`%5C` 後面接著的 `\` 是外面那層的。
    const count = (runs.afterSame(start) - start) / width;
    if (count < tail) continue;
    // 每跳脫一層個數加倍。多出來、湊不滿一層的，是後面那個字自己的跳脫。
    let taken = tail;
    while (taken * 2 <= count) taken *= 2;
    end = Math.max(end, start + taken * width);
  }
  return end;
}

/** 從 `at` 起是不是連著至少 `count` 個反斜線。 */
function hasEscapes(text: string, at: number, count: number): boolean {
  for (let n = 0; n < count; n += 1) {
    const width = escapeAt(text, at);
    if (width === 0) return false;
    at += width;
  }
  return true;
}

/** 一個值在文字裡的每一個命中（自己重疊的也找），加進 `spans`。 */
function findHits(pattern: Pattern, runs: Runs, encoded: boolean, spans: [number, number][]): void {
  const { text } = runs;
  const anchor = encoded ? pattern.alnum : pattern.plain;
  if (anchor !== undefined) {
    // 從命中處的下一個位置再找：`aa` 在 `aaa` 裡有兩處。
    for (let at = text.indexOf(anchor.text); at !== -1; at = text.indexOf(anchor.text, at + 1)) {
      const start = startOf(pattern, runs, anchor.first, at);
      if (start === -1) continue;
      const end = endOf(pattern, runs, anchor.last, at + anchor.text.length);
      if (end !== -1) spans.push([start, end]);
    }
    return;
  }
  for (const { text: written, escapes } of pattern.starts) {
    if (!encoded && written.startsWith('%')) continue;
    for (let at = text.indexOf(written); at !== -1; at = text.indexOf(written, at + 1)) {
      // 整個值只有反斜線時，一串裡的每一個都找得到，只留第一個。
      if (pattern.letters.length === 0 && escapeBefore(text, at) > 0) continue;
      // 值開頭的反斜線全算它的，所以退到那一串的頭。
      const start = escapes === undefined ? at : runs.before(at + escapes);
      const end = endOf(pattern, runs, 0, start);
      if (end !== -1) spans.push([start, end]);
    }
  }
}

/** 找出所有值在 `text` 裡的命中區間，合併重疊與相鄰的，每一段換成 {@link PLACEHOLDER}。 */
function replaceSpans(text: string, patterns: readonly Pattern[]): string {
  const encoded = text.includes('%');
  const runs = new Runs(text);
  const spans: [number, number][] = [];
  for (const pattern of patterns) findHits(pattern, runs, encoded, spans);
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
