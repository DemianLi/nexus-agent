/**
 * 把人工更正與補標**交到持有那條 thread 寫租約的行程**（[#3950](https://github.com/DemianLi/nexus-agent/issues/3950)）。
 *
 * 日誌只有一個寫者：single 模式是同一個行程裡的 wire-handler，per-thread 模式是那條 thread 的對話行程。前台（帳號、稽核、主題清單都在它那裡）
 * 驗完權限、記完稽核，經 {@link TurnLabelWriter} 交過去：single 直接呼叫，per-thread 經對話行程的內部路由 `label-correct`、`label-backfill`
 * （`wire-handler.ts` 的 `internalThreadPath`），本文與回答的形狀都在這裡。
 *
 * @module
 */

import { MAX_LABELS_PER_TURN, TURN_LABEL_STATUSES } from '@nexus/wire';
import type { TurnLabelStatus } from '@nexus/wire';

import type { SessionLog } from '@nexus/core';

import type { TurnLabelValue } from './turn-label-events.js';
import { effectiveTurnLabels, labelTopics, topicFields } from './turn-label-events.js';
import type { BackfillCounts, TurnLabelAttachment } from './turn-label-llm.js';

/** 一筆更正：前台驗過、補好主題清單版本的。 */
export interface TurnLabelCorrectionInput {
  readonly turnSeq: number;
  readonly topics?: readonly string[];
  readonly status?: TurnLabelStatus;
  /** 更正那一刻的主題清單版本。 */
  readonly topicsVersion: number;
  /** 改的人的帳號 id。 */
  readonly by: string;
}

/** 交不過去或寫不進去的理由，前台照 `@nexus/wire` 的 `TurnLabelRouteError` 回。 */
export type TurnLabelWriteError =
  'thread_not_found' | 'turn_not_found' | 'label_missing' | 'unavailable';

export type CorrectResult =
  | { readonly ok: true; readonly label: TurnLabelValue }
  | { readonly ok: false; readonly error: TurnLabelWriteError };

export type BackfillResult =
  | { readonly ok: true; readonly counts: BackfillCounts }
  | { readonly ok: false; readonly error: TurnLabelWriteError };

/** 前台手上的交件口。 */
export interface TurnLabelWriter {
  correct(threadId: string, input: TurnLabelCorrectionInput): Promise<CorrectResult>;
  /** 補標 `[from, to)`（epoch 毫秒）之內還沒標、或該重貼的題目；`signal` 中止時手上那一題中止、之後的不送。 */
  backfill(
    threadId: string,
    from: number,
    to: number,
    signal?: AbortSignal,
  ): Promise<BackfillResult>;
}

/** 一條已經載入的 thread：root 日誌、標籤（那一列關掉時沒有），與放手。 */
export interface LoadedLabelThread {
  readonly log: SessionLog;
  readonly labels: TurnLabelAttachment | undefined;
  /** 用完叫一次：撤 thread 的閒置逐出才看得到它不忙了；為這一次才載進來的，寫者那一側可以趁這時撤出。 */
  readonly release: () => Promise<void> | void;
}

/**
 * 寫者那一側（持有寫租約的行程）的交件口。
 *
 * @param load - 載入那條 thread；不存在、已刪除、是子代理的會話、或建不起來時回 `undefined`。
 */
export function createLocalTurnLabelWriter(
  load: (threadId: string) => Promise<LoadedLabelThread | undefined>,
): TurnLabelWriter {
  return {
    async correct(threadId, input) {
      const thread = await load(threadId);
      if (thread === undefined) return { ok: false, error: 'thread_not_found' };
      try {
        return applyCorrection(thread.log, input);
      } finally {
        await thread.release();
      }
    },
    async backfill(threadId, from, to, signal) {
      const thread = await load(threadId);
      if (thread === undefined) return { ok: false, error: 'thread_not_found' };
      try {
        if (thread.labels === undefined) return { ok: false, error: 'unavailable' };
        return { ok: true, counts: await thread.labels.backfill(from, to, signal) };
      } finally {
        await thread.release();
      }
    },
  };
}

/**
 * 把一筆更正追加進 root 日誌。
 *
 * - `turnSeq` 要指到一題（root 的 `turn/start {kind:'message'}`），否則 `turn_not_found`。
 * - 只給了主題或答了沒其中一個時，另一個取那一題現在的標籤（主題是整串）；那一題還沒有標籤就 `label_missing`。
 */
export function applyCorrection(log: SessionLog, input: TurnLabelCorrectionInput): CorrectResult {
  const isQuestion = log.events.some(
    (event) =>
      event.seq === input.turnSeq &&
      event.type === 'turn/start' &&
      (event.data as { kind?: unknown }).kind === 'message',
  );
  if (!isQuestion) return { ok: false, error: 'turn_not_found' };
  const current = effectiveTurnLabels(log.events).get(input.turnSeq);
  const topics = input.topics ?? (current && labelTopics(current));
  const status = input.status ?? current?.status;
  if (topics === undefined || status === undefined) return { ok: false, error: 'label_missing' };
  const label: TurnLabelValue = {
    turnSeq: input.turnSeq,
    ...topicFields(topics),
    status,
    topicsVersion: input.topicsVersion,
  };
  log.append('turn/label-correction', { ...label, by: input.by }, { ignorable: true });
  return { ok: true, label };
}

const WRITE_ERRORS: ReadonlySet<string> = new Set([
  'thread_not_found',
  'turn_not_found',
  'label_missing',
  'unavailable',
]);

/** 內部路由 `label-correct` 的本文讀回來；形狀不對回 `undefined`。 */
export function parseCorrectionInput(body: unknown): TurnLabelCorrectionInput | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const record = body as Record<string, unknown>;
  const { turnSeq, topics, status, topicsVersion, by } = record;
  if (!Number.isSafeInteger(turnSeq) || (turnSeq as number) < 0) return undefined;
  if (!Number.isSafeInteger(topicsVersion) || (topicsVersion as number) < 1) return undefined;
  if (typeof by !== 'string' || by === '') return undefined;
  if (topics !== undefined && !isTopicIds(topics)) return undefined;
  if (status !== undefined && !(TURN_LABEL_STATUSES as readonly unknown[]).includes(status)) {
    return undefined;
  }
  if (topics === undefined && status === undefined) return undefined;
  return {
    turnSeq: turnSeq as number,
    topicsVersion: topicsVersion as number,
    by,
    ...(topics !== undefined && { topics }),
    ...(status !== undefined && { status: status as TurnLabelStatus }),
  };
}

function isTopicIds(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= MAX_LABELS_PER_TURN &&
    value.every((id) => typeof id === 'string' && id !== '')
  );
}

/** 內部路由 `label-backfill` 的本文讀回來。 */
export function parseBackfillInput(body: unknown): { from: number; to: number } | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const { from, to } = body as Record<string, unknown>;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return undefined;
  return { from: from as number, to: to as number };
}

/** 對話行程回的 JSON 讀回來；讀不懂當 `unavailable`。 */
export function parseCorrectResult(body: unknown): CorrectResult {
  const record = body as { ok?: unknown; label?: unknown; error?: unknown } | null;
  if (record?.ok === true && typeof record.label === 'object' && record.label !== null) {
    return { ok: true, label: record.label as TurnLabelValue };
  }
  return { ok: false, error: writeErrorOf(record?.error) };
}

export function parseBackfillResult(body: unknown): BackfillResult {
  const record = body as { ok?: unknown; counts?: unknown; error?: unknown } | null;
  const counts = record?.counts as Partial<BackfillCounts> | undefined;
  if (
    record?.ok === true &&
    typeof counts?.labeled === 'number' &&
    typeof counts.skipped === 'number' &&
    typeof counts.failed === 'number'
  ) {
    return {
      ok: true,
      counts: { labeled: counts.labeled, skipped: counts.skipped, failed: counts.failed },
    };
  }
  return { ok: false, error: writeErrorOf(record?.error) };
}

function writeErrorOf(value: unknown): TurnLabelWriteError {
  return typeof value === 'string' && WRITE_ERRORS.has(value)
    ? (value as TurnLabelWriteError)
    : 'unavailable';
}
