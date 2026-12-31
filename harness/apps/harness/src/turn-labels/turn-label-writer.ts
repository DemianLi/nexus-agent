/**
 * 把人工更正與補貼**交到持有那條 thread 寫租約的行程**（[#3950](https://github.com/DemianLi/nexus-agent/issues/3950)）。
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
import type { BackfillOrder, LabelOutcome, TurnLabelAttachment } from './turn-label-llm.js';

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

/** 交件的結果。每一題做得怎樣另外經 `onTurn` 講；`ok` 是整串都做完了。 */
export type BackfillResult =
  { readonly ok: true } | { readonly ok: false; readonly error: BackfillError };

/** `unopenable`：這條對話在這台打不開，再試也一樣（例如工作區換過）。 */
export type BackfillError = TurnLabelWriteError | 'unopenable';

/** 一題有了結果。 */
export type OnBackfillTurn = (turnSeq: number, outcome: LabelOutcome) => void;

/** 前台手上的交件口。 */
export interface TurnLabelWriter {
  correct(threadId: string, input: TurnLabelCorrectionInput): Promise<CorrectResult>;
  /**
   * 補貼 `order` 裡的題目；`signal` 中止時手上那一題中止、之後的不送。做了一部分才出錯時，做好的已經經 `onTurn` 講過。
   * 這次載不進來的（例如名額滿）回 `unavailable`，可以再試；再試也沒用的回 `unopenable`。
   */
  backfill(
    threadId: string,
    order: BackfillOrder,
    onTurn: OnBackfillTurn,
    signal: AbortSignal,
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
 * @param load - 載入那條 thread；不存在、已刪除、是子代理的會話時回 `undefined`；在但這次建不起來時回 `unavailable`，再試也建不起來時回 `unopenable`。
 */
export function createLocalTurnLabelWriter(
  load: (threadId: string) => Promise<LoadedLabelThread | 'unavailable' | 'unopenable' | undefined>,
): TurnLabelWriter {
  return {
    async correct(threadId, input) {
      const thread = await load(threadId);
      if (thread === undefined) return { ok: false, error: 'thread_not_found' };
      if (typeof thread === 'string') return { ok: false, error: 'unavailable' };
      try {
        return applyCorrection(thread.log, input);
      } finally {
        await thread.release();
      }
    },
    async backfill(threadId, order, onTurn, signal) {
      const thread = await load(threadId);
      if (thread === undefined) return { ok: false, error: 'thread_not_found' };
      if (typeof thread === 'string') return { ok: false, error: thread };
      try {
        if (thread.labels === undefined) return { ok: false, error: 'unavailable' };
        await thread.labels.backfill(order, onTurn, signal);
        return signal.aborted ? { ok: false, error: 'unavailable' } : { ok: true };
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
export function parseBackfillOrder(body: unknown): BackfillOrder | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const { turnSeqs, addedVersion } = body as Record<string, unknown>;
  if (!Array.isArray(turnSeqs) || !turnSeqs.every((seq) => Number.isSafeInteger(seq))) {
    return undefined;
  }
  if (addedVersion !== undefined && !Number.isSafeInteger(addedVersion)) return undefined;
  return {
    turnSeqs: turnSeqs as number[],
    ...(addedVersion !== undefined && { addedVersion: addedVersion as number }),
  };
}

/**
 * 內部路由 `label-backfill` 的回應：一行一個 JSON，做完一題一行 `{ turnSeq, outcome }`，最後一行是 {@link BackfillResult}。
 * 對話行程那一側。
 */
export function backfillResponse(
  run: (onTurn: OnBackfillTurn) => Promise<BackfillResult>,
): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const line = (value: unknown): void =>
        controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
      // 前台斷線之後 `controller` 已經關了，寫不進去就算了：前台會照自己記的重問。
      run((turnSeq, outcome) => {
        try {
          line({ turnSeq, outcome });
        } catch {
          // 見上。
        }
      })
        .catch((): BackfillResult => ({ ok: false, error: 'unavailable' }))
        .then((result) => {
          line(result);
          controller.close();
        })
        .catch(() => undefined);
    },
  });
  return new Response(body, { headers: { 'content-type': 'application/x-ndjson' } });
}

/** 前台那一側讀 {@link backfillResponse}。沒有最後一行就斷了，或讀不懂，當 `unavailable`；讀到的題目照樣講過。 */
export async function readBackfillResponse(
  body: ReadableStream<Uint8Array>,
  onTurn: OnBackfillTurn,
): Promise<BackfillResult> {
  let buffered = '';
  const decoder = new TextDecoder();
  for await (const chunk of body) {
    buffered += decoder.decode(chunk, { stream: true });
    const lines = buffered.split('\n');
    buffered = lines.pop()!;
    for (const line of lines) {
      const value = JSON.parse(line) as Record<string, unknown>;
      if (value.ok === true) return { ok: true };
      if (value.ok === false) {
        const { error } = value;
        return { ok: false, error: error === 'unopenable' ? error : writeErrorOf(error) };
      }
      if (Number.isSafeInteger(value.turnSeq) && isOutcome(value.outcome)) {
        onTurn(value.turnSeq as number, value.outcome);
      }
    }
  }
  return { ok: false, error: 'unavailable' };
}

function isOutcome(value: unknown): value is LabelOutcome {
  return value === 'labeled' || value === 'skipped' || value === 'failed';
}

/** 對話行程回的 JSON 讀回來；讀不懂當 `unavailable`。 */
export function parseCorrectResult(body: unknown): CorrectResult {
  const record = body as { ok?: unknown; label?: unknown; error?: unknown } | null;
  if (record?.ok === true && typeof record.label === 'object' && record.label !== null) {
    return { ok: true, label: record.label as TurnLabelValue };
  }
  return { ok: false, error: writeErrorOf(record?.error) };
}

function writeErrorOf(value: unknown): TurnLabelWriteError {
  return typeof value === 'string' && WRITE_ERRORS.has(value)
    ? (value as TurnLabelWriteError)
    : 'unavailable';
}
