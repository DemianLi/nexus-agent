/**
 * `eval:summary-fidelity` 的旗標解析與請求數估算。不讀環境、不建模型。
 */

import { parseSamples } from '../cli-args.js';
import { ALL_FIDELITY_VARIANTS, FIDELITY_VARIANTS } from './dataset.js';
import type { FidelityVariant } from './dataset.js';
import { PROBE_MAX_PAIRS } from './probe.js';

export interface FidelityOptions {
  readonly samples: number;
  readonly variants: readonly FidelityVariant[];
  readonly summaryCall: 'template' | 'replay';
  readonly recall: boolean;
  readonly paired: boolean;
  /** 探針量法：只跑 `quad`、不答題。 */
  readonly probe: boolean;
  /**
   * 整次執行送幾個模型請求；帶 `recall` 時是下限。不含傳輸重試、索引條目不成立或現況超過上限時多叫的那一次，也不含摘要器的重摘。
   */
  readonly requests: number;
}

/**
 * 一個變體跑一次送幾個模型請求：每段兩次摘要（索引條目、現況），再加每題一次；探針量法不答題，改成第二段起每段一對探針。
 */
export function requestsOf(variant: FidelityVariant, probe: boolean): number {
  const summaries = variant.segments.length * 2;
  return summaries + (probe ? (variant.segments.length - 1) * 2 : variant.questions.length);
}

function parseVariants(argv: readonly string[]): readonly FidelityVariant[] {
  const at = argv.indexOf('--variants');
  if (at < 0) return FIDELITY_VARIANTS;
  const wanted = (argv[at + 1] ?? '').split(',').filter((id) => id !== '');
  const unknown = wanted.filter(
    (id) => !ALL_FIDELITY_VARIANTS.some((variant) => variant.id === id),
  );
  if (wanted.length === 0 || unknown.length > 0) {
    throw new Error(
      `--variants 認不得 ${unknown.join(', ') || '（空的）'}；可用的是 ${ALL_FIDELITY_VARIANTS.map((variant) => variant.id).join(', ')}`,
    );
  }
  return ALL_FIDELITY_VARIANTS.filter((variant) => wanted.includes(variant.id));
}

function parseSummaryCall(argv: readonly string[]): 'template' | 'replay' {
  const at = argv.indexOf('--summary-call');
  if (at < 0) return 'template';
  const value = argv[at + 1];
  if (value !== 'template' && value !== 'replay') {
    throw new Error(`--summary-call 認不得 ${value ?? '（空的）'}；可用的是 template、replay`);
  }
  return value;
}

/**
 * @throws {Error} 旗標的值認不得，或旗標互相衝突。
 */
export function parseFidelityOptions(argv: readonly string[]): FidelityOptions {
  const samples = parseSamples(argv);
  const probe = argv.includes('--probe');
  const variants =
    probe && !argv.includes('--variants')
      ? FIDELITY_VARIANTS.filter((variant) => variant.id === 'quad')
      : parseVariants(argv);
  const summaryCall = probe && !argv.includes('--summary-call') ? 'replay' : parseSummaryCall(argv);
  const recall = argv.includes('--recall');
  const paired = argv.includes('--paired');
  if (paired && !recall) throw new Error('--paired 要配 --recall');
  if (probe) {
    if (variants.some((variant) => variant.id !== 'quad')) throw new Error('--probe 只跑 quad');
    if (summaryCall !== 'replay') throw new Error('--probe 只能配 --summary-call replay');
    const clash = ['--recall', '--answers'].find((flag) => argv.includes(flag));
    if (clash !== undefined) throw new Error(`--probe 不答題，不能配 ${clash}`);
    if (variants.some((variant) => samples * (variant.segments.length - 1) > PROBE_MAX_PAIRS)) {
      throw new Error(`--probe 一次最多 ${PROBE_MAX_PAIRS} 對，--samples 調小`);
    }
  }
  const questions = variants.reduce((sum, variant) => sum + variant.questions.length, 0) * samples;
  const requests =
    variants.reduce((sum, variant) => sum + requestsOf(variant, probe), 0) * samples +
    (paired ? questions : 0);
  return { samples, variants, summaryCall, recall, paired, probe, requests };
}
