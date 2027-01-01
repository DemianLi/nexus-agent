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
    target.push(...patternsOf(value));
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
 * 一種編碼器對整個值只用一種寫法。每個字各自對，所以不必一種編碼器列一張表；前後用不同寫法拼起來的多半也對得上，但不保證。
 * JSON 每跳脫一層只會讓反斜線變多，反斜線因此只看個數。
 */
interface Pattern {
  readonly letters: readonly Letter[];
  /** 值的結尾的反斜線，在它們之後沒有別的字。 */
  readonly tail: Own;
  /** `tail` 裡，最後一個讀成反斜線的 `%5C` 之後還有幾個反斜線。 */
  readonly tailRest: number;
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
  /** `text` 是一個反斜線：一串裡的每一個都找得到，只從第一個算起。 */
  readonly head: boolean;
}

interface Anchor {
  /** 從第幾個字到第幾個字（不含）。 */
  readonly first: number;
  readonly last: number;
  readonly text: string;
}

/** 值裡的一個字（反斜線不算字，併進後面那個字的 `escapes`）。 */
interface Letter {
  /** 值在這個字前面的反斜線。 */
  readonly own: Own;
  /** 前面沒有反斜線要數。 */
  readonly bare: boolean;
  /** 這個字本身，與它的 UTF-8 位元組被解讀錯一次、兩次的樣子。 */
  readonly shown: readonly (readonly Glyph[])[];
  /** 照原樣寫的對上了，就不會是別的寫法：沒有反斜線要數，也沒有別的寫法用同一個字元開頭。 */
  readonly sole: boolean;
}

/** 值在一個字前面的反斜線。 */
interface Own {
  /** 有幾個。讀成反斜線的 `%5C` 也算。 */
  readonly escapes: number;
  /** 其中讀成反斜線的 `%5C` 有幾個：文字裡至少要有這麼多個 `%5C`。 */
  readonly literal: number;
  /** 後面的字是 `"` 或 `/`：JSON 會跳脫，所以反斜線可以更多。 */
  readonly quoted: boolean;
}

const NO_OWN: Own = { escapes: 0, literal: 0, quoted: false };

/** 一個字元的幾種寫法：照原樣、百分號編碼、JSON 的跳脫。空白另收 `+`。 */
interface Glyph {
  readonly raw: string;
  /** UTF-8 位元組的 `%XX`；英數字不會被編，是空的。 */
  readonly percent: string;
  /** JSON 跳脫之後每個反斜線後面的字（補充平面用代理對，有兩個）；JSON 照原樣寫的是空的。 */
  readonly codes: readonly string[];
  /** 只收 `percent`：這個 `%` 是值裡照原樣的 `%5C` 的開頭，照原樣寫的由另一個樣式認（見 {@link patternsOf}）。 */
  readonly encodedOnly: boolean;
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

function glyphOf(raw: string, encodedOnly = false): Glyph {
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
  return { raw, percent, codes, encodedOnly };
}

function letterOf(char: string, before: Own, encodedOnly: boolean): Letter {
  const shown = new Set([char]);
  for (let i = 0; i < MISREADINGS; i += 1) {
    for (const text of [...shown]) {
      for (const table of [latin1, windows1252]) {
        shown.add(Array.from(encoder.encode(text), table).join(''));
      }
    }
  }
  const own = { ...before, quoted: char === '"' || char === '/' };
  const others = [...shown].slice(1);
  return {
    own,
    sole: own.escapes === 0 && char !== '%' && !others.some((text) => text.startsWith(char)),
    bare: isNone(own) && glyphOf(char).codes.length === 0,
    shown: Array.from(shown, (text) => Array.from(text, (glyph) => glyphOf(glyph, encodedOnly))),
  };
}

/** 這個字前面不可以有別的反斜線。 */
const isNone = (own: Own): boolean => own.escapes === 0 && !own.quoted;

/** 從 `at` 到 `end` 的這一串，夠不夠 `own` 這麼多個反斜線，外加 `extra` 個。 */
function fits(own: Own, text: string, at: number, end: number, extra: number): boolean {
  let escapes = own.escapes + extra;
  let { literal } = own;
  while (at < end && (escapes > 0 || literal > 0)) {
    const width = escapeAt(text, at);
    escapes -= 1;
    if (width === 3) literal -= 1;
    at += width;
  }
  return escapes <= 0 && literal <= 0;
}

/** 一個值的比對樣式。值裡有照原樣的 `%5C` 時有兩個：那一段可能沒有編過（跟反斜線同形），也可能它的 `%` 編過。 */
function patternsOf(value: string): Pattern[] {
  const literal = value.toUpperCase().includes('%5C');
  return [patternOf(value, false), ...(literal ? [patternOf(value, true)] : [])];
}

/** `value` 不是空的。`literal` 為真時，值裡照原樣的 `%5C` 讀成反斜線，認它沒有被編過的樣子；為假時認它的 `%` 編過的樣子。 */
function patternOf(value: string, literal: boolean): Pattern {
  const letters: Letter[] = [];
  let own = NO_OWN;
  let tailRest = 0;
  for (let at = 0; at < value.length;) {
    const char = String.fromCodePoint(value.codePointAt(at)!);
    const width = escapeAt(value, at);
    if (width === 1 || (literal && width === 3)) {
      const isLiteral = width === 3;
      own = { ...own, escapes: own.escapes + 1, literal: own.literal + (isLiteral ? 1 : 0) };
      tailRest = isLiteral ? 0 : tailRest + 1;
      at += width;
      continue;
    }
    letters.push(letterOf(char, own, width === 3));
    own = NO_OWN;
    tailRest = 0;
    at += char.length;
  }
  const alnum = anchorOf(letters, /^[A-Za-z0-9]$/u);
  const before = alnum && letters[alnum.first - 1];
  // 值是 `…\%5`：一串 `%5C` 裡的每個 `5` 都要往左走完整串，改從值的開頭找。
  const slow = alnum?.text === '5' && before && before.own.escapes > 0 && rawOf(before) === '%';
  return {
    letters,
    tail: own,
    tailRest,
    plain: anchorOf(letters, /^[^ ]$/u),
    alnum: slow ? undefined : alnum,
    starts: startsOf(letters[0]),
  };
}

const rawOf = (letter: Letter): string => letter.shown[0]![0]!.raw;

/** 反斜線的每一種寫法。 */
const ESCAPES = ['\\', '%5C', '%5c'];

/** 第一個字的每一種寫法各找哪一段。沒有 `first` 時，值只有反斜線。 */
function startsOf(first: Letter | undefined): Start[] {
  const out = new Map<string, Start>();
  const add = (text: string, escapes: number | undefined, head = false): void =>
    void out.set(text, { text, escapes, head });
  // 前面有反斜線的 `%` 照原樣寫時，可能是那一串裡的 `%5C` 的一部分，所以從那一串的頭找。
  if (first === undefined || (first.own.escapes > 0 && rawOf(first) === '%')) {
    for (const escape of ESCAPES) add(escape, undefined, true);
  }
  const plain = first === undefined || isNone(first.own) ? undefined : 0;
  for (const [glyph] of first?.shown ?? []) {
    const { raw, percent, codes } = glyph!;
    if (raw !== '%' || plain === undefined) add(raw, plain);
    if (raw === ' ') add('+', plain);
    // 只看第一個位元組。
    for (const hex of anyCase(percent.slice(1, 3))) add(`%${hex}`, plain);
    for (const code of codes.slice(0, 1)) {
      // `u` 後面只看前兩個十六進位數字；`n` 這類沒有。
      const ends = code.length > 1 ? anyCase(code.slice(1, 3)) : [''];
      for (const escape of ESCAPES) {
        for (const hex of ends) add(escape + code.charAt(0) + hex, escape.length);
      }
    }
  }
  return [...out.values()];
}

/** 兩個十六進位數字的每一種大小寫；`hex` 是空的就沒有。 */
function anyCase(hex: string): string[] {
  const out = [...hex].reduce<string[]>(
    (done, digit) =>
      [...new Set([digit.toUpperCase(), digit.toLowerCase()])].flatMap((one) =>
        done.map((text) => text + one),
      ),
    [''],
  );
  return hex === '' ? [] : out;
}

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

/**
 * 從 `at` 起連著的反斜線到哪裡為止。
 *
 * 同一串可以混著 `\` 與 `%5C`：編過一次、留著沒編的字之後又被 JSON 跳脫。
 */
function runEnd(text: string, at: number): number {
  for (let width = escapeAt(text, at); width > 0; width = escapeAt(text, at)) at += width;
  return at;
}

/** 到 `end` 為止連著的反斜線從哪裡起。 */
function runStart(text: string, end: number): number {
  for (let width = escapeBefore(text, end); width > 0; width = escapeBefore(text, end)) {
    end -= width;
  }
  return end;
}

/** 從 `at` 到 `end` 的這一串裡，最後一個 `%5C` 的結尾；沒有就回 `at`。 */
function lastEncoded(text: string, at: number, end: number): number {
  while (end > at && text.charCodeAt(end - 1) === 0x5c) end -= 1;
  return end;
}

/** 從 `at` 起往右對一個字元，值在它前面有 `own` 這些反斜線；`out` 收每一個可能的終點。 */
function glyphAfter(glyph: Glyph, text: string, at: number, own: Own, out: number[]): void {
  const { raw, percent, codes, encodedOnly } = glyph;
  const plain = (from: number): void => {
    if (
      !encodedOnly &&
      (text.startsWith(raw, from) || (raw === ' ' && text.startsWith('+', from)))
    ) {
      add(out, from + raw.length);
    }
    if (isHex(text, from, percent)) add(out, from + percent.length);
  };
  if (own.escapes === 0) {
    plain(at);
    if (!own.quoted && codes.length === 0) return;
  }
  const end = runEnd(text, at);
  if (!fits(own, text, at, end, 0)) return;
  if (!isNone(own)) plain(end);
  // 跳脫的字，前面要比值自己的再多一個反斜線。
  if (codes.length > 0 && fits(own, text, at, end, 1)) codesAfter(codes, text, end, out);
  // 值的結尾是照原樣的 `%` 或 `%5`，後面的字又湊成 `%5C`：這一串裡最後一個 `%5C` 的 `%` 是值的。
  if (raw === '%' && !encodedOnly) {
    const last = lastEncoded(text, at, end);
    if (last > at && fits(own, text, at, last - 3, 0)) add(out, last - '5C'.length);
  }
}

/** 第一個反斜線之後的 `codes`；後面每一個前面都要再有反斜線。 */
function codesAfter(codes: readonly string[], text: string, at: number, out: number[]): void {
  for (const [i, code] of codes.entries()) {
    if (i > 0) {
      if (escapeAt(text, at) === 0) return;
      at = runEnd(text, at);
    }
    if (!isCode(text, at, code)) return;
    at += code.length;
  }
  add(out, at);
}

/**
 * 到 `end` 為止往左對一個字元，值在它前面有 `own` 這些反斜線；`out` 收每一個可能的起點。
 * `twin` 是值的前一個字，只有 `C` 與 `c` 才給。
 */
function glyphBefore(
  glyph: Glyph,
  text: string,
  end: number,
  own: Own,
  twin: string | undefined,
  out: number[],
): void {
  const { raw, percent, codes, encodedOnly } = glyph;
  const before = (at: number, extra: number): void => {
    const start = runStart(text, at);
    if (!fits(own, text, start, at, extra)) return;
    add(out, start);
    if (twin === undefined) return;
    // 值的開頭是 `C` 或 `5C`，前面的字又湊成 `%5C`：最早的那一個就是值的開頭。
    for (let first = start; first < at;) {
      const width = escapeAt(text, first);
      first += width;
      if (width === 3 && text[first - 1] === twin) {
        if (fits(own, text, first, at, extra)) add(out, first);
        return;
      }
    }
  };
  const plain = (at: number): void => {
    if (isNone(own)) add(out, at);
    else before(at, 0);
  };
  if (!encodedOnly && (text.endsWith(raw, end) || (raw === ' ' && text.endsWith('+', end)))) {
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
      at = runStart(text, at);
    }
  }
  before(at, 1);
}

function add(out: number[], at: number): void {
  if (!out.includes(at)) out.push(at);
}

/** 先看一個字元就知道對不上的，不用細看。 */
function mayStart(glyph: Glyph, text: string, at: number): boolean {
  const next = text.charCodeAt(at);
  return next === glyph.raw.charCodeAt(0) || next === 0x5c || next === 0x25 || next === 0x2b;
}

/** 從每一個 `from` 往右再對一個字，回每一個可能停下的位置。 */
function stepAfter(letter: Letter, text: string, from: readonly number[]): number[] {
  const raw = rawOf(letter);
  if (letter.sole && from.length === 1 && text.startsWith(raw, from[0])) {
    return [from[0]! + raw.length];
  }
  const out: number[] = [];
  for (const glyphs of letter.shown) {
    if (from.length === 1 && !mayStart(glyphs[0]!, text, from[0]!)) continue;
    let ends = from;
    for (let i = 0; i < glyphs.length && ends.length > 0; i += 1) {
      const next: number[] = [];
      // 值自己的反斜線只算在第一個字元前面。
      for (const at of ends) glyphAfter(glyphs[i]!, text, at, i === 0 ? letter.own : NO_OWN, next);
      ends = next;
    }
    for (const at of ends) add(out, at);
  }
  return out;
}

/** 同 {@link stepAfter}，往左。`before` 是值的前一個字。 */
function stepBefore(
  letter: Letter,
  before: Letter | undefined,
  text: string,
  from: readonly number[],
): number[] {
  const raw = rawOf(letter);
  const simple = letter.shown.length === 1 && letter.bare && raw !== '%';
  if (simple && from.length === 1 && text.endsWith(raw, from[0])) return [from[0]! - 1];
  const twin = before && /^[Cc]$/u.test(rawOf(before)) ? rawOf(before) : undefined;
  const out: number[] = [];
  for (const glyphs of letter.shown) {
    let ends = from;
    for (let i = glyphs.length - 1; i >= 0 && ends.length > 0; i -= 1) {
      const next: number[] = [];
      for (const at of ends) {
        glyphBefore(glyphs[i]!, text, at, i === 0 ? letter.own : NO_OWN, twin, next);
      }
      ends = next;
    }
    for (const at of ends) add(out, at);
  }
  return out;
}

/** 前 `count` 個字在 `end` 結束時，回最早的起點；對不上回 -1。 */
function startOf(pattern: Pattern, text: string, count: number, end: number): number {
  const { letters } = pattern;
  let from = [end];
  for (let i = count - 1; i >= 0; i -= 1) {
    from = stepBefore(letters[i]!, letters[i - 1], text, from);
    if (from.length === 0) return -1;
  }
  return Math.min(...from);
}

/** 從 `at` 起對第 `first` 個字到值的結尾，回最晚的終點；對不上回 -1。 */
function endOf(pattern: Pattern, text: string, first: number, at: number): number {
  const { letters, tail } = pattern;
  let from = [at];
  for (let i = first; i < letters.length; i += 1) {
    from = stepAfter(letters[i]!, text, from);
    if (from.length === 0) return -1;
  }
  if (tail.escapes > 0) from = from.map((start) => tailEnd(pattern, text, start));
  return Math.max(...from);
}

/** 值結尾的反斜線從 `at` 起寫到哪裡；對不上回 -1。 */
function tailEnd({ letters, tail, tailRest }: Pattern, text: string, at: number): number {
  const end = runEnd(text, at);
  if (!fits(tail, text, at, end, 0)) return -1;
  // 從 `from` 起，值還有 `own` 個反斜線。
  let from = at;
  let own = tail.escapes;
  if (tail.literal > 0) {
    from = lastEncoded(text, at, end);
    // `%5C` 比照原樣的多：值結尾的反斜線也編成 `%5C`，已經算進去了，後面的 `\` 是外面那層的。
    // 整個值只有反斜線，或值從這一串的中間開始時分不出來，照值有的算。
    const more = { escapes: 0, literal: tail.literal + 1, quoted: false };
    const apart = letters.length > 0 && escapeBefore(text, at) === 0;
    own = apart && fits(more, text, at, from, 0) ? 0 : tailRest;
  } else if (letters.length === 0) {
    // 整個值只有反斜線：一串裡的每一段都是它。
    return end;
  }
  // 只算同一種寫法：`%5C` 後面接著的 `\` 是外面那層的。
  const width = escapeAt(text, from) || 1;
  let count = 0;
  while (escapeAt(text, from + count * width) === width) count += 1;
  // 每跳脫一層個數加倍。多出來、湊不滿一層的，是後面那個字自己的跳脫。
  let taken = own;
  while (taken > 0 && taken * 2 <= count) taken *= 2;
  if (taken <= count) return from + taken * width;
  return tail.literal > 0 ? from : -1;
}

/** 一個值在 `text` 裡的每一個命中（自己重疊的也找），加進 `spans`。 */
function findHits(
  pattern: Pattern,
  text: string,
  encoded: boolean,
  spans: [number, number][],
): void {
  const { letters, tail } = pattern;
  const anchor = encoded ? pattern.alnum : pattern.plain;
  if (anchor !== undefined) {
    const { first, last, text: fixed } = anchor;
    const following = letters[last];
    const takesEscapes = following === undefined ? tail.escapes > 0 : !following.bare;
    let from = 0;
    for (let at = text.indexOf(fixed); at !== -1; at = text.indexOf(fixed, from)) {
      const next = at + fixed.length;
      // 從命中處的下一個位置再找：`aa` 在 `aaa` 裡有兩處。
      from = at + 1;
      let end = endOf(pattern, text, last, next);
      // 值的 `C` 落在一串 `%5C` 裡：這一串的每一個後面走的路都相同，第一個就涵蓋其餘的。
      if (takesEscapes && escapeBefore(text, next) === 3) {
        const run = runEnd(text, next);
        const lastOne = lastEncoded(text, next, run);
        // 最後一個後面沒有別的 `%5C`，可能直接接著照原樣的字，所以留著。
        from = Math.max(from, lastOne - fixed.length);
        if (following === undefined && fits(tail, text, next, run, 0)) end = Math.max(end, lastOne);
      }
      if (end === -1) continue;
      const start = startOf(pattern, text, first, at);
      if (start !== -1) spans.push([start, end]);
    }
    return;
  }
  for (const { text: written, escapes, head } of pattern.starts) {
    if (!encoded && written.startsWith('%')) continue;
    for (let at = text.indexOf(written); at !== -1; at = text.indexOf(written, at + 1)) {
      if (head && escapeBefore(text, at) > 0) continue;
      // 值開頭的反斜線全算它的，所以退到那一串的頭。
      const start = escapes === undefined ? at : runStart(text, at + escapes);
      const end = endOf(pattern, text, 0, start);
      if (end !== -1) spans.push([start, end]);
    }
  }
}

/** 找出所有值在 `text` 裡的命中區間，合併重疊與相鄰的，每一段換成 {@link PLACEHOLDER}。 */
function replaceSpans(text: string, patterns: readonly Pattern[]): string {
  const encoded = text.includes('%');
  const spans: [number, number][] = [];
  for (const pattern of patterns) findHits(pattern, text, encoded, spans);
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
