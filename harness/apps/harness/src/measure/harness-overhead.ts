/**
 * harness 自己加在首字延遲（TTFT）與每字間隔（TPOT）上的時間：`harness-overhead-driver.ts` 用的算式。
 *
 * 兩邊的時刻都要出自同一個時鐘（毫秒）。算式只拿上游**實際**送出與收到的時刻，不拿設定的延遲與間隔。
 * 第 k 個字兩邊對第 k 個字；client 一次收到好幾個字時，那幾個字是同一個時刻，不攤平。
 */
import { percentile } from './host-kill-stats.js';

/** 上游（假端點）對一個請求看到的時刻。 */
export interface UpstreamTiming {
  readonly receivedAt: number;
  /** 第 k 格是第 k 個字送出的時刻。 */
  readonly charAt: readonly number[];
}

/** client 對一句話看到的時刻。 */
export interface ClientTiming {
  readonly sentAt: number;
  /** 第 k 格是第 k 個字收到的時刻。 */
  readonly charAt: readonly number[];
}

/** 一個文字增量：收到的時刻與內容。 */
export interface Delta {
  readonly at: number;
  readonly text: string;
}

export function charTimes(deltas: readonly Delta[]): number[] {
  return deltas.flatMap((d) => Array.from(d.text, () => d.at));
}

/** {@link charTimes}，但收到的字跟上游送的不一樣就拋：第 k 個字對第 k 個字只在內容相同時成立。 */
export function replyCharTimes(deltas: readonly Delta[], reply: string): number[] {
  const received = deltas.map((d) => d.text).join('');
  if (received !== reply) throw new Error(`收到的字跟上游送的不一樣：${received}`);
  return charTimes(deltas);
}

/** 量具的環境變數都是正整數；沒給用預設。 */
export function positiveInt(name: string, raw: string | undefined, fallback: number): number {
  const value = Number(raw ?? fallback);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} 要是正整數：${raw ?? ''}`);
  return value;
}

export interface SentenceOverhead {
  /** harness 加的 TTFT＝（client 首字 − client 送出）−（上游首字 − 上游收到請求）。 */
  readonly ttftMs: number;
  /** harness 加的 TPOT：每一格是一對相鄰字的 client 間隔 − 上游間隔。 */
  readonly tpotMs: readonly number[];
}

export function overheadOf(client: ClientTiming, upstream: UpstreamTiming): SentenceOverhead {
  const n = upstream.charAt.length;
  if (n === 0 || client.charAt.length !== n) {
    throw new Error(`字數對不上：上游 ${String(n)}、client ${String(client.charAt.length)}`);
  }
  const clientAt = client.charAt as readonly [number, ...number[]];
  const upstreamAt = upstream.charAt as readonly [number, ...number[]];
  return {
    ttftMs: clientAt[0] - client.sentAt - (upstreamAt[0] - upstream.receivedAt),
    tpotMs: clientAt
      .slice(1)
      .map((at, k) => at - clientAt[k]! - (upstreamAt[k + 1]! - upstreamAt[k]!)),
  };
}

export type PromptSize = 'short' | 'long';
/** `first` 是一條對話的第一句（含起或指派對話行程的時間），`later` 是其餘。 */
export type Position = 'first' | 'later';

export interface Sample extends SentenceOverhead {
  readonly prompt: PromptSize;
  readonly position: Position;
}

export interface Spread {
  readonly n: number;
  readonly p50: number;
  readonly p95: number;
}

export interface GroupSummary {
  readonly ttftAddedMs: Spread;
  readonly tpotAddedMs: Spread;
}

function spread(xs: readonly number[]): Spread {
  const round = (x: number): number => Math.round(x * 100) / 100;
  return { n: xs.length, p50: round(percentile(xs, 50)), p95: round(percentile(xs, 95)) };
}

/** 鍵是 `<prompt>.<position>`；沒有樣本的組不出現。 */
export function summarizeOverhead(samples: readonly Sample[]): Record<string, GroupSummary> {
  const groups: Record<string, Sample[]> = {};
  for (const s of samples) (groups[`${s.prompt}.${s.position}`] ??= []).push(s);
  return Object.fromEntries(
    Object.entries(groups).map(([key, group]) => [
      key,
      {
        ttftAddedMs: spread(group.map((s) => s.ttftMs)),
        tpotAddedMs: spread(group.flatMap((s) => s.tpotMs)),
      },
    ]),
  );
}

/** 每句話帶一個認得出來的記號，上游靠它把請求對回那一句。 */
export function markerOf(sentence: number): string {
  return `〔量 ${String(sentence)}〕`;
}

/**
 * 這個請求是為哪一句送的：最靠後、帶記號的 user 訊息裡的序號。一句話後面可能還跟著插件插入的 user 訊息（`time-context`），
 * 所以不能只看最後一則。沒有任何記號（不帶對話的旁路請求）回 `undefined`。
 */
export function sentenceOfRequest(body: unknown): number | undefined {
  const messages = (body as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) return undefined;
  for (const m of (messages as { role?: unknown; content?: unknown }[]).toReversed()) {
    if (m.role !== 'user') continue;
    const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
    const found = [...text.matchAll(/〔量 (\d+)〕/gu)].at(-1);
    if (found !== undefined) return Number(found[1]);
  }
  return undefined;
}

/** 上游認出的一個請求。 */
export interface UpstreamRequest {
  readonly sentence: number | undefined;
  readonly timing: UpstreamTiming;
}

/** 上游收到的請求要剛好一句一個，對不上就拋；回傳第 k 格是第 k 句的上游時刻。 */
export function upstreamBySentence(
  sentences: number,
  requests: readonly UpstreamRequest[],
): UpstreamTiming[] {
  const byId = new Map(requests.map((r) => [r.sentence, r.timing]));
  const timings = Array.from({ length: sentences }, (_, k) => byId.get(k)).filter(
    (t) => t !== undefined,
  );
  if (requests.length !== sentences || timings.length !== sentences) {
    throw new Error(
      `上游收到 ${String(requests.length)} 個請求（對得上句子的 ${String(timings.length)} 句），送出 ${String(sentences)} 句`,
    );
  }
  return timings;
}
