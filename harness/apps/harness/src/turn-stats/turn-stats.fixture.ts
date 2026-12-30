/**
 * 統計表測試共用：手寫一份 root 日誌、放進會話目錄，以及**另一支直接讀日誌的計算**（{@link rowsFromLog}）。
 *
 * 那一支刻意跟 `derive-turns.ts` 不同寫法：先切出每一題的那幾段再往回看收尾，等待時間一毫秒一毫秒數。它不 import 產品的折疊，
 * 所以拿來當期望值才有意義。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { SESSION_LOG_FORMAT_VERSION } from '@nexus/core';
import type { SessionEvent, StoredSessionHeader } from '@nexus/core';

import { sessionPathsIn } from '../jsonl-session-store.js';
import type { TurnStats, TurnStatsQuery } from './turn-stats-query.js';

/** 起 serve 時帶上 `turn-stats-probe.mjs` 的 `node` 旗標。 */
export function probeArgs(socket: string): readonly string[] {
  const probe = new URL('./turn-stats-probe.mjs', import.meta.url);
  probe.searchParams.set('socket', socket);
  return ['--import', probe.href];
}

/** 對探針送一件事，回它的 JSON。連不上就 reject。 */
export function askProbe(
  socket: string,
  body: { readonly query?: TurnStatsQuery; readonly hammer?: boolean },
): Promise<Awaited<ReturnType<TurnStats['query']>>> {
  return new Promise((resolve, reject) => {
    const outgoing = request({ socketPath: socket, method: 'POST' }, (incoming) => {
      const chunks: Buffer[] = [];
      incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
      incoming.on('error', reject);
      incoming.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
    });
    outgoing.on('error', reject);
    outgoing.end(JSON.stringify(body));
  });
}

export const CWD = '/work/project';

/** 2026-12-29 10:00（台北）。 */
export const T0 = Date.parse('2026-12-29T10:00:00+08:00');

type Data = Record<string, unknown>;

/** 一份手寫的日誌；時間由 {@link wait} 往前推，每寫一顆不動。 */
export class LogScript {
  readonly events: SessionEvent[];
  now: number;
  #messages = 0;
  readonly #prefix: string;

  constructor(seed: readonly SessionEvent[] = [], now = T0, prefix = 'm') {
    this.events = [...seed];
    this.now = now;
    this.#prefix = prefix;
  }

  add(type: string, data: Data = {}): number {
    const seq = this.events.length;
    this.events.push({ type, seq, time: this.now, data } as unknown as SessionEvent);
    return seq;
  }

  wait(ms: number): this {
    this.now += ms;
    return this;
  }

  ask(text: string): number {
    return this.add('turn/start', { kind: 'message', text });
  }

  resume(): number {
    return this.add('turn/start', { kind: 'resume' });
  }

  /** 一次模型呼叫，花 `ms` 毫秒，回一則文字；回那則的訊息 id。 */
  reply(text: string, ms = 5, extra: Data = {}): string {
    const modelCall = this.add('model/start');
    this.wait(ms);
    this.add('model/end', { modelCall });
    return this.say(text, { modelCall, ...extra });
  }

  /** 只寫一則回覆，不帶模型呼叫。 */
  say(text: string, extra: Data = {}): string {
    this.#messages += 1;
    const id = `${this.#prefix}-${String(this.#messages)}`;
    this.add('assistant/message', {
      message: {
        type: 'ai',
        data: { content: text, id, additional_kwargs: {}, response_metadata: {}, tool_calls: [] },
      },
      ...extra,
    });
    return id;
  }

  end(reason?: string): number {
    return this.add('turn/end', reason === undefined ? {} : { reason: endReason(reason) });
  }

  /** 問一題、答完。 */
  answered(question: string, answer: string): number {
    const seq = this.ask(question);
    this.reply(answer);
    this.end();
    return seq;
  }

  label(
    turnSeq: number,
    topics: readonly string[],
    status = 'answered',
    type: 'turn/label' | 'turn/label-correction' = 'turn/label',
  ): void {
    this.add(type, {
      turnSeq,
      topic: topics[0],
      ...(topics.length > 1 && { topics }),
      status,
      topicsVersion: 1,
      ...(type === 'turn/label-correction' && { by: 'admin' }),
    });
  }

  rate(messageId: string, rating: 'positive' | 'negative'): void {
    this.add('feedback/message-put', {
      item: { messageId, rating, version: 'v', createdAt: this.now, updatedAt: this.now },
    });
  }
}

function endReason(kind: string): Data {
  return kind === 'aborted' ? { kind, cause: { kind: 'user' } } : { kind };
}

export type HeaderFields = Partial<StoredSessionHeader>;

/** 整份寫下去（蓋掉舊的）。 */
export function writeLog(
  directory: string,
  id: string,
  events: readonly SessionEvent[],
  header: HeaderFields = {},
): void {
  const file = sessionPathsIn(directory, id).log;
  mkdirSync(dirname(file), { recursive: true });
  const first = {
    type: 'session',
    version: SESSION_LOG_FORMAT_VERSION,
    id,
    createdAt: T0,
    cwd: CWD,
    ...header,
  };
  writeFileSync(file, [first, ...events].map((line) => `${JSON.stringify(line)}\n`).join(''));
}

export interface ExpectedRow {
  readonly turnSeq: number;
  readonly askedAt: number;
  readonly outcome: string;
  readonly question: string;
  readonly answer: string;
  readonly waitMs: number | null;
  readonly topics: readonly string[];
  readonly status: string | null;
  readonly source: string | null;
  readonly rating: string | null;
}

/** 測試寫得出來的欄位，每一種事件只有其中幾格。 */
interface RawData {
  readonly kind: string;
  readonly text: string;
  readonly inherited?: boolean;
  readonly reason?: { readonly kind: string };
  readonly turnSeq?: number;
  readonly topic: string;
  readonly topics?: readonly string[];
  readonly status: string;
  readonly modelCall?: number;
  readonly callId?: string;
  readonly messageId?: string;
  readonly message: { readonly data: { readonly id: string; readonly content: string } };
  readonly item: { readonly messageId: string; readonly rating: string };
}

interface RawEvent {
  readonly type: string;
  readonly seq: number;
  readonly time: number;
  readonly data: RawData;
}

/** 直接讀一份日誌檔算出它的列，見檔頭。 */
export function rowsFromLog(file: string): readonly ExpectedRow[] {
  const events = readFileSync(file, 'utf8')
    .split('\n')
    .slice(1, -1)
    .map((line) => JSON.parse(line) as RawEvent);
  const cut = events.findLastIndex((e) => e.type === 'session/end-seed' && e.data.inherited);
  const asks = events.filter((e) => e.type === 'turn/start' && e.data.kind === 'message');
  return asks
    .map((ask, index) => ({ ask, next: asks[index + 1]?.seq ?? events.length }))
    .filter(({ ask }) => ask.seq > cut)
    .map(({ ask, next }) => {
      const runs = runsOf(events, ask.seq, next);
      const last = runs.at(-1)!;
      const closer = last.find((e) => e.type === 'turn/end' || e.type === 'turn/failed');
      const lastSeq = last.at(-1)!.seq;
      const superseded = events
        .slice(lastSeq + 1)
        .some((e) => e.type === 'turn/start' || e.type === 'session/end-seed');
      const paused = last.some((e) => e.type === 'interrupt/raised');
      const kind = closer?.data.reason?.kind;
      const outcome =
        closer === undefined
          ? superseded
            ? 'interrupted'
            : 'unclosed'
          : closer.type === 'turn/failed' || kind === 'blocked'
            ? 'failed'
            : kind === 'aborted' || kind === 'interrupted'
              ? 'interrupted'
              : !paused
                ? 'completed'
                : next < events.length
                  ? 'interrupted'
                  : 'waiting';
      const mine = events.filter((e) => e.data.turnSeq === ask.seq);
      const label =
        mine.findLast((e) => e.type === 'turn/label-correction') ??
        mine.findLast((e) => e.type === 'turn/label');
      return {
        turnSeq: ask.seq,
        askedAt: ask.time,
        outcome,
        question: ask.data.text as string,
        answer: runs
          .flat()
          .filter((e) => e.type === 'assistant/message')
          .map((e) => (e.data.message.data.content as string).trim())
          .filter((text) => text !== '')
          .join('\n'),
        waitMs: closer === undefined ? null : waitOf(runs),
        topics: label === undefined ? [] : (label.data.topics ?? [label.data.topic]),
        status: label?.data.status ?? null,
        source:
          label === undefined
            ? null
            : label.type === 'turn/label-correction'
              ? 'correction'
              : 'model',
        rating: ratingOf(events, cut, runs.flat()),
      };
    });
}

/** 一題的每一段：提問那一段，加上接回它的每一個 `resume`。 */
function runsOf(events: readonly RawEvent[], from: number, to: number): RawEvent[][] {
  const runs: RawEvent[][] = [];
  for (let at = from; at < to; at += 1) {
    const event = events[at]!;
    if (event.type !== 'turn/start' || !['message', 'resume'].includes(event.data.kind)) continue;
    const rest = events.slice(at + 1, to);
    const stop = rest.findIndex((e) =>
      ['turn/start', 'turn/end', 'turn/failed', 'session/end-seed'].includes(e.type),
    );
    const closes = stop >= 0 && ['turn/end', 'turn/failed'].includes(rest[stop]!.type);
    runs.push([event, ...(stop < 0 ? rest : rest.slice(0, closes ? stop + 1 : stop))]);
  }
  return runs;
}

/** 有模型或工具在跑的每一毫秒各數一次。 */
function waitOf(runs: readonly RawEvent[][]): number | null {
  const busy = new Set<number>();
  let intervals = 0;
  for (const run of runs) {
    const paused = run.find((e) => e.type === 'interrupt/raised')?.time;
    const ended = run.at(-1)!.time;
    run.forEach((event, index) => {
      const after = run.slice(index + 1);
      let until: number | undefined;
      if (event.type === 'model/start') {
        until =
          after.find((e) => e.type === 'model/end' && e.data.modelCall === event.seq)?.time ??
          ended;
      } else if (event.type === 'tool/call') {
        const same = after.filter((e) => e.data.callId === event.data.callId);
        // 同一個 id 又叫了一次：結果歸後面那一次，前面這一次被它取代。
        if (same[0]?.type === 'tool/call') return;
        until = same[0]?.time ?? paused ?? ended;
        if (same[0] === undefined && paused !== undefined && event.time >= paused) return;
      }
      if (until === undefined) return;
      intervals += 1;
      for (let ms = event.time; ms < until; ms += 1) busy.add(ms);
    });
  }
  return intervals === 0 ? null : busy.size;
}

function ratingOf(events: readonly RawEvent[], cut: number, own: readonly RawEvent[]) {
  const ids = own.filter((e) => e.type === 'assistant/message').map((e) => e.data.message.data.id);
  const current = ids.flatMap((id) => {
    const last = events
      .filter((e) => e.seq > cut)
      .findLast(
        (e) =>
          (e.type === 'feedback/message-put' && e.data.item.messageId === id) ||
          (e.type === 'feedback/message-delete' && e.data.messageId === id),
      );
    return last?.type === 'feedback/message-put' ? [last.data.item.rating as string] : [];
  });
  if (current.length === 0) return null;
  return current.includes('negative') ? 'negative' : 'positive';
}

interface TableRow {
  readonly id: number;
  readonly thread_id: string;
  readonly turn_seq: number;
  readonly asked_at: number;
  readonly outcome: string;
  readonly question: string;
  readonly answer: string;
  readonly wait_ms: number | null;
  readonly status: string | null;
  readonly label_source: string | null;
  readonly rating: string | null;
}

/** 表裡現在的每一列，鍵是 thread id，照題目的先後。 */
export function rowsInTable(file: string): Record<string, readonly ExpectedRow[]> {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const topics = db.prepare('SELECT topic FROM turn_topics WHERE turn = ? ORDER BY position');
    const rows = db
      .prepare(
        `SELECT h.thread_id, t.*, x.question, x.answer FROM turns t
           JOIN threads h ON h.id = t.thread JOIN turn_text x ON x.turn = t.id
         ORDER BY h.thread_id, t.turn_seq`,
      )
      .all() as unknown as TableRow[];
    const byThread: Record<string, ExpectedRow[]> = {};
    for (const row of rows) {
      (byThread[row.thread_id] ??= []).push({
        turnSeq: row.turn_seq,
        askedAt: row.asked_at,
        outcome: row.outcome,
        question: row.question,
        answer: row.answer,
        waitMs: row.wait_ms,
        topics: (topics.all(row.id) as { topic: string }[]).map(({ topic }) => topic),
        status: row.status,
        source: row.label_source,
        rating: row.rating,
      });
    }
    return byThread;
  } finally {
    db.close();
  }
}
