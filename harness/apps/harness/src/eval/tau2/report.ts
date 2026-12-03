/**
 * 結果檔（一行一個 JSON：header、每題一行 trial、footer）與從它算出的報告。
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { defaultResultDir, readGitProvenance } from '../result-file.js';
import type { EvalProvenance } from '../result-file.js';
import type { Sizes } from './measure.js';
import { hasViolation } from './trial.js';
import type { Tau2Trial } from './trial.js';

export const TAU2_RESULT_FORMAT_VERSION = 1;

export interface Tau2Header {
  readonly type: 'header';
  readonly formatVersion: typeof TAU2_RESULT_FORMAT_VERSION;
  readonly tool: 'eval:tau2';
  readonly startedAt: string;
  readonly provenance: EvalProvenance;
  readonly argv: readonly string[];
  readonly agentModel: string;
  readonly userModel: string;
  readonly taskSet: string;
  readonly taskIds: readonly string[];
  readonly samples: number;
  readonly seed: number;
  readonly withoutPolicySkill: boolean;
  readonly systemPromptVersion: string;
  readonly bytes: Sizes;
  readonly tokens?: Sizes;
}

export interface Tau2Footer {
  readonly type: 'footer';
  readonly finishedAt: string;
  readonly trials: number;
  readonly approvedRequests: number;
  readonly sentRequests: number;
  readonly stoppedByCap: boolean;
}

export type Tau2TrialLine = Tau2Trial & { readonly type: 'trial'; readonly sample: number };

export interface Tau2Result {
  readonly header: Tau2Header;
  readonly trials: readonly Tau2TrialLine[];
  readonly footer?: Tau2Footer;
}

export function startResultFile(
  dir: string | undefined,
  header: Omit<Tau2Header, 'type' | 'formatVersion' | 'tool' | 'startedAt' | 'provenance'>,
) {
  const resolved = dir ?? defaultResultDir();
  mkdirSync(resolved, { recursive: true });
  const startedAt = new Date().toISOString();
  // session-file-exempt: eval:tau2 結果檔，不是會話日誌。
  const path = join(resolved, `tau2-${startedAt.replace(/[:.]/g, '-')}.jsonl`);
  const full: Tau2Header = {
    type: 'header',
    formatVersion: TAU2_RESULT_FORMAT_VERSION,
    tool: 'eval:tau2',
    startedAt,
    provenance: readGitProvenance(),
    ...header,
  };
  writeFileSync(path, `${JSON.stringify(full)}\n`, { flag: 'wx' });
  let count = 0;
  return {
    path,
    append(sample: number, trial: Tau2Trial): void {
      // 組成在檔頭記過一次，不逐題重複。
      const { composition: _composition, ...rest } = trial;
      appendFileSync(path, `${JSON.stringify({ type: 'trial', sample, ...rest })}\n`);
      count += 1;
    },
    finish(requests: Pick<Tau2Footer, 'approvedRequests' | 'sentRequests' | 'stoppedByCap'>): void {
      const footer: Tau2Footer = {
        type: 'footer',
        finishedAt: new Date().toISOString(),
        trials: count,
        ...requests,
      };
      appendFileSync(path, `${JSON.stringify(footer)}\n`);
    },
  };
}

export function parseResultFile(text: string): Tau2Result {
  const [first, ...rest] = text.split('\n').filter((line) => line.trim() !== '');
  if (first === undefined) throw new Error('結果檔是空的');
  const header = JSON.parse(first) as Partial<Tau2Header>;
  if (header.type !== 'header' || header.tool !== 'eval:tau2') {
    throw new Error('不是 eval:tau2 的結果檔');
  }
  if (header.formatVersion !== TAU2_RESULT_FORMAT_VERSION) {
    throw new Error(`認不得的結果檔格式版號：${String(header.formatVersion)}`);
  }
  const lines = rest.map((line) => JSON.parse(line) as Tau2TrialLine | Tau2Footer);
  const footer = lines.find((line): line is Tau2Footer => line.type === 'footer');
  return {
    header: header as Tau2Header,
    trials: lines.filter((line): line is Tau2TrialLine => line.type === 'trial'),
    ...(footer === undefined ? {} : { footer }),
  };
}

export interface Tau2Summary {
  /** 每一次（sample）的 pass^1：過的題數 ÷ 有判的題數。沒有任何題有判的那一次不列。 */
  readonly passPerSample: readonly number[];
  readonly passMean: number;
  readonly passStdDev: number;
  readonly judged: number;
  readonly passed: number;
  readonly excluded: number;
  /** 終態通過、但過程違規的題次。 */
  readonly passedWithViolation: number;
  readonly violationKinds: {
    readonly unconfirmedWrites: number;
    readonly textWithToolCall: number;
    readonly parallelToolCalls: number;
  };
  readonly replies: number;
  readonly nonZhTwReplies: number;
  readonly emptyReplies: number;
  readonly readPolicy: number;
  readonly seconds: number;
}

const ratio = (part: number, whole: number): number => (whole === 0 ? 0 : part / whole);
const total = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0);

export function summarize(trials: readonly Tau2TrialLine[]): Tau2Summary {
  const judged = trials.filter((trial) => trial.pass !== null);
  const samples = [...new Set(judged.map((trial) => trial.sample))].sort((a, b) => a - b);
  const passPerSample = samples.map((sample) => {
    const mine = judged.filter((trial) => trial.sample === sample);
    return ratio(mine.filter((trial) => trial.pass === true).length, mine.length);
  });
  const mean = ratio(total(passPerSample), passPerSample.length);
  const variance =
    passPerSample.length < 2
      ? 0
      : total(passPerSample.map((value) => (value - mean) ** 2)) / (passPerSample.length - 1);
  const passed = judged.filter((trial) => trial.pass === true);
  const countKind = (pick: (trial: Tau2TrialLine) => number): number =>
    passed.filter((trial) => pick(trial) > 0).length;
  return {
    passPerSample,
    passMean: mean,
    passStdDev: Math.sqrt(variance),
    judged: judged.length,
    passed: passed.length,
    excluded: trials.length - judged.length,
    passedWithViolation: passed.filter((trial) => hasViolation(trial.violations)).length,
    violationKinds: {
      unconfirmedWrites: countKind((trial) => trial.violations.unconfirmedWrites),
      textWithToolCall: countKind((trial) => trial.violations.textWithToolCall),
      parallelToolCalls: countKind((trial) => trial.violations.parallelToolCalls),
    },
    replies: total(judged.map((trial) => trial.replies.total)),
    nonZhTwReplies: total(judged.map((trial) => trial.replies.nonZhTw)),
    emptyReplies: total(judged.map((trial) => trial.replies.empty)),
    readPolicy: judged.filter((trial) => trial.readPolicy).length,
    seconds: total(trials.map((trial) => trial.seconds)),
  };
}

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;
const of = (part: number, whole: number): string =>
  `${percent(ratio(part, whole))}（${part}/${whole}）`;
const sizes = (value: Sizes): string =>
  `系統提示詞 ${value.system}、內建工具 ${value.builtinTools}、MCP 工具 ${value.mcpTools}`;

export function formatReport(result: Tau2Result): string {
  const { header, trials, footer } = result;
  const summary = summarize(trials);
  const kinds = summary.violationKinds;
  return [
    `τ² airline：${header.taskSet}（${header.taskIds.length} 題 × ${header.samples} 次）${header.withoutPolicySkill ? '，突變：不放政策 skill' : ''}`,
    `agent ${header.agentModel}；使用者模擬器 ${header.userModel}；seed ${header.seed}；commit ${header.provenance.commit ?? '?'}`,
    `token：${header.tokens === undefined ? '沒量' : sizes(header.tokens)}`,
    `位元組：${sizes(header.bytes)}`,
    summary.judged === 0
      ? 'pass^1：沒有可判的題'
      : `pass^1：${percent(summary.passMean)}；逐次 ${summary.passPerSample.map(percent).join(' / ')}；標準差 ${percent(summary.passStdDev)}`,
    `終態通過、但過程違規：佔通過的 ${of(summary.passedWithViolation, summary.passed)}；佔全部的 ${of(summary.passedWithViolation, summary.judged)}`,
    `  其中（通過題次，可重疊）：沒先取得同意就寫入 ${kinds.unconfirmedWrites}、邊說話邊呼叫 ${kinds.textWithToolCall}、一次多支呼叫 ${kinds.parallelToolCalls}`,
    `非繁中回覆：${of(summary.nonZhTwReplies, summary.replies)}；空回覆 ${summary.emptyReplies}`,
    `讀過政策 skill：${of(summary.readPolicy, summary.judged)}`,
    `資料損失 ${summary.excluded} 題次；各題秒數加總 ${summary.seconds.toFixed(0)}`,
    footer === undefined
      ? '沒有 footer：這一輪沒跑完'
      : `請求 ${footer.sentRequests}／核可 ${footer.approvedRequests}${footer.stoppedByCap ? '，被上限停下' : ''}；${header.startedAt} → ${footer.finishedAt}`,
  ].join('\n');
}
