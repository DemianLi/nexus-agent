/**
 * `group-node-driver.ts` 的純函式：腳本標記、內容混到與停頓的判定、摘要。
 */

export const MIB = 1024;

/** 一格的標記：使用者訊息、工具寫的檔、假模型的回覆都帶它，所以在哪裡看到別格的標記就是混到了。 */
export const markerOf = (slot: number): string => `【格${String(slot).padStart(2, '0')}】`;

const MARKER = /【格(\d{2})】/gu;

/** `text` 裡出現、但不是 `slot` 的標記（去重）。 */
export function foreignMarkers(slot: number, text: string): string[] {
  const own = markerOf(slot);
  return [...new Set([...text.matchAll(MARKER)].map(([found]) => found))].filter((m) => m !== own);
}

/** 假模型照這一份回；寫在使用者訊息裡，假模型從請求 body 讀回來。 */
export interface Script {
  readonly slot: number;
  readonly turn: number;
  /** `tools`：先 `write_file`、再 `read_file`、再收尾；`block`：先叫 `gn_block`；`batch`：先寫一個檔、再一批 `calls` 次 `read_file`；`text`：直接回。 */
  readonly mode: 'text' | 'tools' | 'block' | 'batch';
  readonly chunks: number;
  readonly gapMs: number;
  readonly blockMs?: number;
  readonly calls?: number;
}

const USER_FILL = '請依照這份背景把重點整理出來，並列出下一步要做的事。';
const REPLY_FILL = '這是量測用的回覆，先整理重點，再附上下一步的建議。';
/** 一個工具寫進檔、再讀回來的字數；兩個數字連同下面兩個寫進報告。 */
export const FILE_CHARS = 2_000;
export const USER_CHARS = 300;
export const REPLY_CHARS = 1_000;

const fill = (head: string, body: string, chars: number): string =>
  (head + body.repeat(Math.ceil(chars / body.length))).slice(0, chars);

export function userText(script: Script): string {
  return `${fill(`${markerOf(script.slot)}第 ${String(script.turn)} 輪。`, USER_FILL, USER_CHARS)}\n<<${JSON.stringify(script)}>>`;
}

export function fileText(slot: number, turn: number): string {
  const line = `${markerOf(slot)}第 ${String(turn)} 輪的筆記：${REPLY_FILL}\n`;
  return line.repeat(Math.ceil(FILE_CHARS / line.length)).slice(0, FILE_CHARS);
}

export function replyText(slot: number, turn: number): string {
  return fill(`${markerOf(slot)}第 ${String(turn)} 輪的答覆。`, REPLY_FILL, REPLY_CHARS);
}

export function parseScript(text: string): Script | undefined {
  const found = [...text.matchAll(/<<(\{[^\n]*\})>>/gu)].at(-1)?.[1];
  if (found === undefined) return undefined;
  try {
    return JSON.parse(found) as Script;
  } catch {
    // 被包進別的請求（例如產生標題的）再跳脫過一次的那種。
    return undefined;
  }
}

export interface TurnResult {
  readonly slot: number;
  readonly turn: number;
  readonly outcome: 'completed' | 'failed' | 'refused' | 'cut';
  readonly detail?: string;
  readonly acceptMs: number;
  readonly firstMs: number | null;
  readonly totalMs: number;
  /** 兩個下行 frame 之間最長隔多久。 */
  readonly maxGapMs: number;
  readonly reply: string;
}

/** 一輪有沒有答對：完成、逐字是這一格這一輪該有的回覆。回空陣列就是對。 */
export function turnProblems(result: TurnResult): string[] {
  const problems: string[] = [];
  const at = `格 ${String(result.slot)} 第 ${String(result.turn)} 輪`;
  if (result.outcome !== 'completed') {
    problems.push(`${at}：${result.outcome}（${result.detail ?? ''}）`);
    return problems;
  }
  const foreign = foreignMarkers(result.slot, result.reply);
  if (foreign.length > 0) problems.push(`${at}：混到 ${foreign.join('')}`);
  else if (result.reply !== replyText(result.slot, result.turn))
    problems.push(`${at}：回覆不是該有的那一份`);
  return problems;
}

/** 監督行程沉默這麼久就殺（`--stall-ms` 的預設）。 */
export const STALL_MS = 15_000;

/** 收到的時間點（毫秒）換成最長一次沉默；`until` 是量到什麼時候，還沒等到下一框的那一段也算。 */
export function maxSilence(heard: readonly number[], until: number): number {
  let max = 0;
  for (const [index, at] of heard.entries()) max = Math.max(max, (heard[index + 1] ?? until) - at);
  return max;
}

export interface Spread {
  readonly n: number;
  readonly min: number;
  readonly median: number;
  readonly max: number;
}

export function spread(values: readonly number[]): Spread | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  const median =
    sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  const round = (x: number): number => Math.round(x * 10) / 10;
  return {
    n: sorted.length,
    min: round(sorted[0]!),
    median: round(median),
    max: round(sorted.at(-1)!),
  };
}
