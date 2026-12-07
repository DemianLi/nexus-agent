import { EVAL_RECURSION_LIMIT, evalModelRounds } from '../compare.js';
import { L1_CASES } from './cases.js';
import {
  comparePaired,
  completionRate,
  compositeScore,
  deriveDelta,
  mean,
  passCurve,
} from './pass-k.js';
import type { DeltaEstimate, PairedResult, TrialsByCase } from './pass-k.js';
import type { ParsedL1Result } from './run.js';
import type { L1Case, L1Kind } from './types.js';
import { formatThrottleAccount } from './throttle.js';

export function maxRequests(caseCount: number, samples: number): number {
  return caseCount * samples * evalModelRounds(EVAL_RECURSION_LIMIT);
}

/** 完成率用的每題一串布林：`graded` 與 `budget` 進，`excluded`（資料損失）不進。可只取某一類題。 */
export function trialsByCase(
  result: ParsedL1Result,
  kind?: L1Kind,
  cases: readonly L1Case[] = L1_CASES,
): TrialsByCase {
  const kindOf = new Map(cases.map((entry) => [entry.id, entry.kind] as const));
  const out = new Map<string, boolean[]>();
  const ordered = [...result.trials].sort((a, b) => a.sample - b.sample);
  for (const trial of ordered) {
    if (trial.pass === null) continue;
    if (kind !== undefined && kindOf.get(trial.caseId) !== kind) continue;
    out.set(trial.caseId, [...(out.get(trial.caseId) ?? []), trial.pass]);
  }
  return out;
}

export interface L1Summary {
  readonly trials: number;
  readonly excluded: number;
  readonly budgetCut: number;
  readonly completion: number | undefined;
  readonly curve: (number | undefined)[];
  readonly byKind: Readonly<Record<L1Kind, number | undefined>>;
  /** 一個任務所有模型呼叫的輸入加輸出 token 平均；沒有任何一次回報用量是 `undefined`。 */
  readonly meanTokens: number | undefined;
  readonly meanRounds: number | undefined;
  readonly medianSeconds: number | undefined;
  readonly systemBytes: number;
  readonly toolBytes: number;
  /** 組成表對帳沒過的執行數。 */
  readonly compositionProblems: number;
}

function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function summarizeResult(result: ParsedL1Result): L1Summary {
  const counted = result.trials.filter((trial) => trial.pass !== null);
  const tokens = counted.flatMap((trial) =>
    trial.usage === undefined ? [] : [trial.usage.totalTokens],
  );
  const all = trialsByCase(result);
  const maxK = Math.max(1, ...[...all.values()].map((list) => list.length));
  return {
    trials: result.trials.length,
    excluded: result.trials.filter((trial) => trial.pass === null).length,
    budgetCut: result.trials.filter((trial) => trial.status === 'budget').length,
    completion: completionRate(all),
    curve: passCurve(all, maxK),
    byKind: {
      capability: completionRate(trialsByCase(result, 'capability')),
      regression: completionRate(trialsByCase(result, 'regression')),
      language: completionRate(trialsByCase(result, 'language')),
    },
    meanTokens: tokens.length === 0 ? undefined : mean(tokens),
    meanRounds: counted.length === 0 ? undefined : mean(counted.map((trial) => trial.rounds)),
    medianSeconds: median(counted.map((trial) => trial.seconds)),
    systemBytes: result.header.composition.systemBytes,
    toolBytes: result.header.composition.toolBytes,
    compositionProblems: result.trials.filter((t) => (t.composition?.problems.length ?? 0) > 0)
      .length,
  };
}

const pct = (value: number | undefined): string =>
  value === undefined ? '—' : `${(value * 100).toFixed(1)}%`;

export function requestLine(result: ParsedL1Result): string {
  const { requests } = result;
  if (requests === undefined) return '請求數：結果檔沒有出口請求帳（舊檔，或沒跑完沒寫 footer）';
  const stopped =
    requests.stoppedAt === undefined ? '' : `｜**在第 ${requests.stoppedAt} 筆被請求數上限停下**`;
  const throttled =
    requests.throttle === undefined ? '' : `\n${formatThrottleAccount(requests.throttle)}`;
  return `請求數：出口實際送出 ${requests.sent} 個 POST／核可 ${requests.approved}（含 429 之後的重試）${stopped}${throttled}`;
}

export function formatBaseline(result: ParsedL1Result): string {
  const summary = summarizeResult(result);
  const { settings } = result.header;
  const lines = [
    `基準線 ${settings.modelId}｜${result.header.dataset.caseIds.length} 題 × ${settings.samples} 次｜題組 ${result.header.dataset.version}｜${result.complete ? '完整' : '**沒跑完**'}`,
    `完成率 ${pct(summary.completion)}（能力 ${pct(summary.byKind.capability)}／回歸 ${pct(summary.byKind.regression)}／語言 ${pct(summary.byKind.language)}）`,
    `pass^k：${summary.curve.map((value, at) => `k=${at + 1} ${pct(value)}`).join('  ')}`,
    `總 token／任務（輸入＋輸出，平均）${summary.meanTokens === undefined ? '—' : summary.meanTokens.toFixed(0)}｜模型呼叫／任務 ${summary.meanRounds?.toFixed(2) ?? '—'}｜延遲中位數 ${summary.medianSeconds ?? '—'} 秒`,
    `常駐：系統提示詞 ${summary.systemBytes} B、工具 schema ${summary.toolBytes} B（不計分）`,
    requestLine(result),
    `資料損失 ${summary.excluded} 次（不進完成率）｜被上限切掉 ${summary.budgetCut} 次（算沒完成）｜組成表對帳沒過 ${summary.compositionProblems} 次`,
    '',
    '逐題（成功／有效取樣）：',
  ];
  const trials = trialsByCase(result);
  for (const entry of L1_CASES) {
    const list = trials.get(entry.id);
    if (list === undefined) continue;
    lines.push(
      `  ${entry.id.padEnd(24)} ${list.filter(Boolean).length}/${list.length}  ${entry.kind}`,
    );
  }
  return lines.join('\n');
}

export function formatDelta(estimate: DeltaEstimate): string {
  return [
    `Δ = ${(estimate.delta * 100).toFixed(2)} 個百分點（完成率）`,
    `  來源：${estimate.cases} 題、每題至少 ${estimate.samplesPerCase} 次有效取樣；奇偶半組每題完成率差的標準差 ${estimate.halfSplitSd.toFixed(4)}`,
    `  兩個完整執行的完成率差的標準誤 = sd ÷ √2 ÷ √${estimate.cases} = ${estimate.standardError.toFixed(4)}；Δ = 1.645 × 標準誤${estimate.floored ? '，變異太小，改用一次取樣的份量 1/(題數×取樣數) 當下限' : ''}`,
  ].join('\n');
}

export function formatPaired(base: ParsedL1Result, next: ParsedL1Result): string {
  const delta = deriveDelta(trialsByCase(base));
  const paired: PairedResult = comparePaired(trialsByCase(base), trialsByCase(next), delta.delta);
  const a = summarizeResult(base);
  const b = summarizeResult(next);
  const lines = [
    `成對比較（同一顆 ${base.header.settings.modelId}；兩版題組 ${base.header.dataset.version === next.header.dataset.version ? '相同' : '**不同，比較無效**'}）`,
    `完成率 ${pct(paired.baseRate)} → ${pct(paired.newRate)}（差 ${(paired.diff * 100).toFixed(2)} 個百分點，門檻 −${(paired.delta * 100).toFixed(2)}）：${paired.passesGate ? '過門檻' : '**不過門檻**'}`,
    `進比較 ${paired.pairedCases} 題；變好 ${paired.improved.join('、') || '無'}；變差 ${paired.regressed.join('、') || '無'}`,
    `常駐：系統提示詞 ${a.systemBytes} → ${b.systemBytes} B、工具 schema ${a.toolBytes} → ${b.toolBytes} B`,
  ];
  if (a.meanTokens !== undefined && b.meanTokens !== undefined && paired.passesGate) {
    lines.push(
      `綜合分 ${compositeScore({ baseRate: paired.baseRate, newRate: paired.newRate, baseTokens: a.meanTokens, newTokens: b.meanTokens }).toFixed(3)}（0.6 × 完成率比 ＋ 0.4 × token 比；基準線 = 1.000）`,
    );
  }
  lines.push('', formatDelta(delta));
  return lines.join('\n');
}
