/**
 * 讀用量投影（[#1028](https://github.com/DemianLi/nexus-agent/issues/1028)）的那一層：哪些值可以信、每個欄位怎麼寫成列。
 * 成本分頁（`panel.tsx`、`structured.tsx`）只透過這裡碰投影。
 *
 * ## 數字只有一個來源
 *
 * 有投影時，總用量、逐輪、子代理的數字**全部**取自 `token-meter` 的 view，不再混 `sessionStats`。
 * `outside ＋ earlier ＋ Σ turns ＝ session` 是投影自己保證的。
 *
 * ## 閘門
 *
 * 同觀測分頁：`failed: true`、版本不是 {@link TOKEN_METER_VERSION}、形狀不對，一律當成沒有，呼叫端退回第 0 版。
 *
 * ## 「不知道」與「是 0」
 *
 * 供應商沒報用量的呼叫（`unknownSteps`）不是 0；什麼時候只能當下限見 `view.ts` 的 `isLowerBound`。
 *
 * @module
 */

import {
  DELEGATION_TOOL_NAMES,
  TOKEN_METER_CALIBER,
  TOKEN_METER_PROJECTION,
  TOKEN_METER_VERSION,
} from '@nexus/wire';
import type {
  ConversationState,
  TokenMeterEnd,
  TokenMeterLink,
  TokenMeterSpan,
  TokenMeterView,
} from '@nexus/wire';

import {
  cacheCountText,
  cacheHitRate,
  cacheHitRateText,
  exactTokens,
  NOT_RECORDED,
  usageBuckets,
} from '@/shared/lib/usage-view';
import type { UsageBuckets } from '@/shared/lib/usage-view';
import type { BarSegment } from '@/features/cost/context-bar';
import {
  barSegments,
  cacheSplitUnknown,
  isLowerBound,
  shareText,
  shares,
  spanTotal,
  totalField,
  usageGap,
} from '@/features/cost/view';
import { UNKNOWN_SUBAGENT_LABEL, toolTitle } from '@/features/tool';
import { TURN_END_LABEL, TURN_KIND_LABEL, clockText, trajectoryOf, viewOf } from '@/features/trace';

type Projections = ConversationState['projections'];

const isSpan = (value: unknown): value is TokenMeterSpan =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as TokenMeterSpan).steps === 'number' &&
  typeof (value as TokenMeterSpan).inputTokens === 'number' &&
  typeof (value as TokenMeterSpan).modelMs === 'number';

/** 一份日誌的用量 view；沒有、拋過、版本不認得、形狀不對都是 `undefined`。 */
export function tokenMeterOf(projections: Projections): TokenMeterView | undefined {
  const view = viewOf(projections, TOKEN_METER_PROJECTION, TOKEN_METER_VERSION);
  if (typeof view !== 'object' || view === null) return undefined;
  const { session, outside, turns, links, totalTurns, linksOmitted } =
    view as Partial<TokenMeterView>;
  if (
    !isSpan(session) ||
    !isSpan(outside) ||
    !Array.isArray(turns) ||
    !Array.isArray(links) ||
    typeof totalTurns !== 'number' ||
    typeof linksOmitted !== 'number'
  ) {
    return undefined;
  }
  return view as TokenMeterView;
}

/** 畫面上有、但投影的口徑表沒有的欄位（由其他欄位算出來的）。 */
export const DERIVED_CALIBER: Readonly<Record<string, string>> = {
  tokensTotal:
    '輸入加輸出：整筆帳（舊 server 才有這一格：它的輸入已含快取讀取，新 server 改列各項合計）。',
  tokensTotalBuckets:
    '輸入（未快取）、快取讀、快取寫、輸出四項相加：整筆帳。有快取桶沒記時，合計不含那一項，是下限。',
  cacheHitRate:
    '快取讀 ÷（未快取＋快取讀＋快取寫），這一段加起來算，不是各次呼叫比例的平均；有一個快取桶沒記就寫「沒記」，不寫 0%。',
  cacheWriteReported:
    '有呼叫沒回報快取寫時的這一行：總用量扣掉輸入、快取讀、輸出剩下的，也就是其他呼叫回報的快取寫。',
  share:
    '佔總用量的百分比，分成整數、加起來是 100；不是 0 但不到 1 的寫「<1%」。有呼叫沒回報用量、或已結束的輪證不出準數時整頁不寫。',
  summaryTokens:
    '生摘要那幾次模型呼叫的輸入、快取讀、快取寫、輸出相加，另列，不在總用量裡；沒回報用量的摘要不在裡面。',
  subagentTokens:
    '主對話加上每個列得出來的子代理的 token 加總；有子代理還沒有數字、更早派出的子代理沒有逐個列出、或有呼叫沒報用量時是下限；伺服器版本較舊時，快取沒記也會標下限。',
};

/** 欄位的口徑句；兩張表都沒有就是 `undefined`（測試會抓到）。 */
export function caliberOf(field: string): string | undefined {
  return TOKEN_METER_CALIBER[field] ?? DERIVED_CALIBER[field];
}

/** 一格：`field` 是口徑表的鍵（畫面的 `data-field`），`value` 已經是寫好的字。 */
export type FieldRow = readonly [field: string, label: string, value: string];

const tokenValue = (count: number, lowerBound: boolean): string =>
  `${exactTokens(count)}${lowerBound ? '（下限）' : ''}`;

/** 快取桶：沒記寫「沒記」（不加下限記號：那不是少算，是沒有這個數字）。 */
const cacheValue = (count: number | undefined, lowerBound: boolean): string =>
  count === undefined ? cacheCountText(count) : tokenValue(count, lowerBound);

/** 輸入、快取讀、快取寫、輸出、快取命中率五格，永遠列。四桶互不重疊，**不讀 `inputTokens`**。 */
export function bucketRows(buckets: UsageBuckets, lower: boolean): readonly FieldRow[] {
  const rate = cacheHitRate(buckets);
  const noCache = buckets.cacheRead === undefined && buckets.cacheWrite === undefined;
  return [
    [
      buckets.cacheInInput ? 'inputTokens' : 'uncachedInputTokens',
      '輸入',
      tokenValue(buckets.input, lower),
    ],
    ['cacheReadTokens', '快取讀', cacheValue(buckets.cacheRead, lower)],
    ['cacheWriteTokens', '快取寫', cacheValue(buckets.cacheWrite, lower)],
    ['outputTokens', '輸出', tokenValue(buckets.output, lower)],
    [
      'cacheHitRate',
      '快取命中率',
      rate === undefined ? (noCache ? NOT_RECORDED : '—') : cacheHitRateText(rate),
    ],
  ];
}

/**
 * 點開一段看到的列。前五格永遠列；沒報用量的呼叫、失敗或中止的 token、生摘要的 token 不是 0 才列。
 */
export function spanRows(span: TokenMeterSpan): readonly FieldRow[] {
  const buckets = usageBuckets(span);
  const split = !buckets.cacheInInput;
  const rows: FieldRow[] = [...bucketRows(buckets, isLowerBound(span))];
  if (span.unknownSteps > 0) {
    rows.push(['unknownSteps', '沒報用量的呼叫', `${span.unknownSteps} 次`]);
  }
  // 一組（失敗或中止、生摘要）有任何 token 才列；組裡是 0 的格不列，沒記的快取格寫「沒記」（不是 0）。
  const group = (cells: readonly (readonly [string, string, number | undefined])[]) => {
    if (!cells.some(([, , count]) => (count ?? 0) > 0)) return;
    for (const [field, label, count] of cells) {
      if (count !== 0) rows.push([field, label, cacheCountText(count)]);
    }
  };
  group([
    [
      'failedInputTokens',
      split ? '其中失敗或中止的輸入（未快取）' : '其中失敗或中止的輸入',
      span.failedInputTokens,
    ],
    ...(split
      ? ([
          ['failedCacheReadTokens', '其中失敗或中止的快取讀', span.failedCacheReadTokens],
          ['failedCacheWriteTokens', '其中失敗或中止的快取寫', span.failedCacheWriteTokens],
        ] as const)
      : []),
    ['failedOutputTokens', '其中失敗或中止的輸出', span.failedOutputTokens],
  ]);
  group([
    [
      'summaryInputTokens',
      split ? '生摘要的輸入（未快取，另列）' : '生摘要的輸入（另列）',
      span.summaryInputTokens,
    ],
    ...(split
      ? ([
          ['summaryCacheReadTokens', '生摘要的快取讀（另列）', span.summaryCacheReadTokens],
          ['summaryCacheWriteTokens', '生摘要的快取寫（另列）', span.summaryCacheWriteTokens],
        ] as const)
      : []),
    ['summaryOutputTokens', '生摘要的輸出（另列）', span.summaryOutputTokens],
  ]);
  return rows;
}

/** 快取桶在一行字裡的寫法：沒記寫「沒記」，不是 0。 */
const cacheNumber = (count: number | undefined): string =>
  count === undefined ? NOT_RECORDED : count.toLocaleString('en-US');

/** 依模型、依工具的分佈（會話總計那一段用）。 */
export function distributionRows(span: TokenMeterSpan): {
  readonly models: readonly (readonly [label: string, value: string])[];
  readonly tools: readonly (readonly [label: string, value: string])[];
} {
  // 新 server 的輸入是未快取的，快取讀寫各自列出（缺席寫「沒記」）；舊 server（沒有未快取那一格）的輸入含快取，照舊。
  const split = span.uncachedInputTokens !== undefined;
  const modelUsage = (row: {
    readonly steps: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens?: number;
    readonly cacheWriteTokens?: number;
  }): string =>
    split
      ? `${row.steps} 次・輸入 ${row.inputTokens.toLocaleString('en-US')}／快取讀 ${cacheNumber(row.cacheReadTokens)}／快取寫 ${cacheNumber(row.cacheWriteTokens)}／輸出 ${row.outputTokens.toLocaleString('en-US')}`
      : `${row.steps} 次・輸入 ${row.inputTokens.toLocaleString('en-US')}／輸出 ${row.outputTokens.toLocaleString('en-US')}`;
  const models = span.models.map(
    (row) => [row.model ?? '（沒有請求快照，模型不明）', modelUsage(row)] as const,
  );
  if (span.modelsOther !== undefined) models.push(['其他模型', modelUsage(span.modelsOther)]);
  const tools = span.tools.map(
    (row) =>
      [
        toolTitle(row.name),
        `${row.calls} 次${row.errors > 0 ? `（${row.errors} 次失敗）` : ''}`,
      ] as const,
  );
  if (span.toolsOther !== undefined) {
    tools.push([
      '其他工具',
      `${span.toolsOther.calls} 次${span.toolsOther.errors > 0 ? `（${span.toolsOther.errors} 次失敗）` : ''}`,
    ]);
  }
  return { models, tools };
}

/** 一輪怎麼結束的；用量投影多一格「停在核准點」。 */
export const METER_END_LABEL: Readonly<Record<TokenMeterEnd, string>> = {
  ...TURN_END_LABEL,
  paused: '停在核准點',
};

/** 一輪的列。**只放原始值**：投影每顆事件整份換掉，物件身分不能當比對依據（`sameTurnRow`）。 */
export interface CostTurnRow {
  readonly key: string;
  /** `TokenMeterTurn.seq`，也是觀測分頁那一組的 `turn-<seq>`。 */
  readonly seq: number;
  /** 第幾個邏輯輪（1 起，與觀測分頁同一套）。 */
  readonly number: number;
  /** 使用者那句話；拿不到就是種類加時刻。 */
  readonly title: string;
  /** 「進行中」或沒有正常完成時怎麼收的；正常完成沒有。 */
  readonly status: string | undefined;
  readonly totalField: string;
  readonly tokens: string;
  /** 佔總用量的百分比；資料不全就沒有。 */
  readonly share: string | undefined;
  /** 長度相對最多的那一輪，0 到 1。 */
  readonly width: number;
  readonly bar: readonly BarSegment[];
  readonly fields: readonly FieldRow[];
  /** 觀測分頁現在有沒有這一輪的資料（決定「看這一輪」鈕能不能按）。 */
  readonly revealable: boolean;
}

/** 兩列畫出來會一樣嗎（`memo` 的比較）。 */
export function sameTurnRow(a: CostTurnRow, b: CostTurnRow): boolean {
  return (
    a.key === b.key &&
    a.seq === b.seq &&
    a.number === b.number &&
    a.title === b.title &&
    a.status === b.status &&
    a.totalField === b.totalField &&
    a.tokens === b.tokens &&
    a.share === b.share &&
    a.width === b.width &&
    a.revealable === b.revealable &&
    a.bar.length === b.bar.length &&
    a.bar.every((segment, i) => {
      const other = b.bar[i];
      return other?.key === segment.key && other.tokens === segment.tokens;
    }) &&
    a.fields.length === b.fields.length &&
    a.fields.every((row, i) => {
      const other = b.fields[i];
      return (
        other !== undefined && row[0] === other[0] && row[1] === other[1] && row[2] === other[2]
      );
    })
  );
}

/** 一段的合計寫在列上的字（不帶單位），只能當下限的加記號。 */
export const rowTokens = (span: TokenMeterSpan): string =>
  `${spanTotal(span).toLocaleString('en-US')}${isLowerBound(span) ? '（下限）' : ''}`;

/** 觀測分頁現在能定位到的輪的 `seq`：軌跡的 `turns` 與 `digests`。 */
export function revealableSeqs(state: ConversationState): ReadonlySet<number> {
  const trajectory = trajectoryOf(state);
  const seqs = new Set<number>();
  if (trajectory === undefined) return seqs;
  for (const turn of trajectory.turns) seqs.add(turn.seq);
  for (const digest of trajectory.digests) seqs.add(digest.seq);
  return seqs;
}

export interface CostShares {
  readonly turns: readonly string[];
  readonly earlier: string;
  readonly outside: string;
}

/** 每一輪、更早的輪、輪外各佔總用量幾成（{@link usageGap} 說不能寫就是 `undefined`）。 */
export function costShares(view: TokenMeterView): CostShares | undefined {
  if (usageGap(view) !== undefined) return undefined;
  const parts = [
    ...view.turns.map(spanTotal),
    view.earlier === undefined ? 0 : spanTotal(view.earlier),
    spanTotal(view.outside),
  ];
  const percent = shares(parts);
  const texts = parts.map((part, i) => shareText(percent[i]!, part));
  return {
    turns: texts.slice(0, view.turns.length),
    earlier: texts[view.turns.length]!,
    outside: texts[view.turns.length + 1]!,
  };
}

/** 由新到舊。 */
export function costTurnRows(
  view: TokenMeterView,
  revealable: ReadonlySet<number>,
  prompts: ReadonlyMap<number, string>,
): readonly CostTurnRow[] {
  const percent = costShares(view);
  const max = Math.max(0, ...view.turns.map(spanTotal));
  const session = usageBuckets(view.session);
  const mono = cacheSplitUnknown(session);
  return view.turns
    .map((turn, i) => {
      const total = spanTotal(turn);
      // 用量投影的 `kind` 是字串：不認得的原樣顯示，不猜。
      const kind = (TURN_KIND_LABEL as Readonly<Record<string, string>>)[turn.kind] ?? turn.kind;
      return {
        key: `turn-${turn.seq}`,
        seq: turn.seq,
        number: turn.index + 1,
        title: prompts.get(turn.seq) ?? `${kind}\u3000${clockText(turn.time)}`,
        status:
          turn.end === undefined
            ? '進行中'
            : turn.end === 'completed'
              ? undefined
              : METER_END_LABEL[turn.end],
        totalField: totalField(turn),
        tokens: rowTokens(turn),
        share: percent?.turns[i],
        width: max === 0 ? 0 : total / max,
        bar: barSegments(usageBuckets(turn), total, mono),
        fields: spanRows(turn),
        revealable: revealable.has(turn.seq),
      };
    })
    .reverse();
}

/** 一個子代理的分列。`view` 是 `undefined` 代表它的投影還沒到（寫「還沒有資料」，不寫 0）。 */
export interface CostSubagent {
  readonly runId: string;
  /** 派它的那顆委派呼叫的 `callId`：前景子代理沒有背景那把鑰匙，名字要從這顆卡的參數找。 */
  readonly callId: string;
  readonly mode: TokenMeterLink['mode'];
  /** 派它的那一輪（`TokenMeterTurn.index`）；不在任何輪裡就沒有。 */
  readonly turn: number | undefined;
  readonly view: TokenMeterView | undefined;
}

/** root 的 `links` 接回 `subagentProjections[runId]`，逐個子代理各自過閘門。 */
export function costSubagents(
  state: ConversationState,
  root: TokenMeterView,
): readonly CostSubagent[] {
  return root.links.map((link) => ({
    runId: link.runId,
    callId: link.callId,
    mode: link.mode,
    turn: link.turn,
    view: tokenMeterOf(state.subagentProjections[link.runId] ?? {}),
  }));
}

/**
 * 含子代理的 token：主對話加上每個有數字的子代理。**只加 token，不加時間。**
 * `complete` 為 false（有子代理還沒有數字、有呼叫沒報用量、有更早的子代理沒逐個列出、或沒送完整合計又有快取桶沒記）時是下限。
 */
export function tokensWithSubagents(
  root: TokenMeterView,
  subagents: readonly CostSubagent[],
): { readonly total: number; readonly complete: boolean } {
  // 有完整合計就用它；沒有就四桶加起來（不讀 `inputTokens`，見 `spanRows`），有桶沒記的不含那一項，所以是下限。
  const totalOf = (span: TokenMeterSpan): number => span.totalTokens ?? usageBuckets(span).total;
  const countable = (span: TokenMeterSpan): boolean => {
    if (span.unknownSteps > 0) return false;
    // 子代理一開輪投影就到了：一次呼叫都還沒結束時是全 0，算還沒有數字。
    if (span.totalTokens !== undefined) return span.steps > 0;
    const buckets = usageBuckets(span);
    return buckets.cacheInInput || cacheKnown(buckets);
  };
  let total = totalOf(root.session);
  let complete = countable(root.session) && root.linksOmitted === 0;
  for (const subagent of subagents) {
    if (subagent.view === undefined) {
      complete = false;
      continue;
    }
    total += totalOf(subagent.view.session);
    if (!countable(subagent.view.session)) complete = false;
  }
  return { total, complete };
}

const cacheKnown = (buckets: ReturnType<typeof usageBuckets>): boolean =>
  buckets.cacheRead !== undefined && buckets.cacheWrite !== undefined;

/** 對不到名字的前景子代理的稱呼（背景的對不到時沿用 `UNKNOWN_SUBAGENT_LABEL`）。 */
export const FOREGROUND_SUBAGENT_LABEL = '子代理';

/**
 * 每個子代理叫什麼。背景的名字在委派卡結果的 meta（`names`）；前景的沒有那把鑰匙，改讀派它的那顆委派呼叫的參數
 * （`subagent_type`）。都對不到（重新整理後那一頁沒載入）就寫「子代理」，不編名字。
 */
export function subagentTitles(
  entries: ConversationState['entries'],
  subagents: readonly CostSubagent[],
  names: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  const wanted = new Map(subagents.map((subagent) => [subagent.callId, subagent.runId]));
  const fromInput = new Map<string, string>();
  for (const entry of entries) {
    if (entry.kind !== 'tool' || !DELEGATION_TOOL_NAMES.includes(entry.name)) continue;
    const runId = wanted.get(entry.callId);
    if (runId === undefined) continue;
    try {
      const type = (JSON.parse(entry.input) as { subagent_type?: unknown }).subagent_type;
      if (typeof type === 'string' && type !== '') fromInput.set(runId, type);
    } catch {
      // 參數不是 JSON（照線上原樣留著的）：當沒有。
    }
  }
  const titles = new Map<string, string>();
  for (const subagent of subagents) {
    const named = names.get(subagent.runId);
    titles.set(
      subagent.runId,
      named !== undefined && named !== ''
        ? named
        : (fromInput.get(subagent.runId) ??
            (subagent.mode === 'one-shot' ? FOREGROUND_SUBAGENT_LABEL : UNKNOWN_SUBAGENT_LABEL)),
    );
  }
  return titles;
}
