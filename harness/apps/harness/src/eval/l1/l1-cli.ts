/**
 * **這裡不設 `LANGSMITH_TRACING`，也不要在跑它的 shell 裡設**（題目與工具參數會跟著 trace 出境）。
 */
import { installLaunchProxy } from '../../http-proxy-boot.js';
import {
  createLiveModel,
  DEFAULT_LIVE_MODEL_ID,
  LIVE_API_KEY_ENV,
  loadLiveLaunchEnv,
} from '../../live-model.js';
import { liveModelConfigForModel } from '../../settings/live-model.js';
import { EVAL_DEADLINE_MS, EVAL_RECURSION_LIMIT, evalModelRounds } from '../compare.js';
import { defaultResultDir } from '../result-file.js';
import { readFileSync } from 'node:fs';
import { L1_CASES } from './cases.js';
import { formatComposition, measureShippedComposition } from './composition.js';
import { deriveDelta } from './pass-k.js';
import { formatBaseline, formatDelta, formatPaired, maxRequests, trialsByCase } from './report.js';
import { l1DatasetVersion, parseL1ResultFile, runL1Trial, startL1ResultFile } from './run.js';
import type { L1Case } from './types.js';
import { shortHash } from '../result-file.js';

const USAGE = `用法：eval:l1 [模式] [選項]

模式（擇一，預設 --composition）：
  --composition                 離線印組成表：系統提示詞每一塊的位元組與來源、每支工具 schema 的位元組、加總與比例。
  --count                       離線印這次的請求數上限：題數 × K × 每題輪數上限（${evalModelRounds(EVAL_RECURSION_LIMIT)} 輪）。
  --report <結果檔>             離線讀結果檔，印基準線量表（完成率、pass^k、token、延遲、常駐量）與 Δ。
  --paired <基準線檔> <新版檔>  離線成對比較同一顆模型的兩版：完成率差、門檻 Δ（從基準線變異算）、綜合分。
  --run --approved-requests <N> 打真端點（預設模型 ${DEFAULT_LIVE_MODEL_ID}）。N 要等於 --count 印的數字，demian 核可後才填。

選項：
  --samples <K>        每題跑 K 次，預設 1。
  --cases <id,...>     只跑指定題目，預設 ${L1_CASES.length} 題全部：${L1_CASES.map((c) => c.id).join(' / ')}
  --out <dir>          結果檔目錄，預設 ${'harness/apps/harness/eval-results/'}（不進版控）。`;

function flagValue(argv: readonly string[], flag: string): string | undefined {
  const at = argv.indexOf(flag);
  if (at < 0) return undefined;
  const value = argv[at + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${flag} 後面要接值`);
  return value;
}

function parseSamples(argv: readonly string[]): number {
  const raw = flagValue(argv, '--samples');
  if (raw === undefined) return 1;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`--samples 要一個正整數，收到 ${raw}`);
  return value;
}

function parseCases(argv: readonly string[]): readonly L1Case[] {
  const raw = flagValue(argv, '--cases');
  if (raw === undefined) return L1_CASES;
  const wanted = raw.split(',').map((id) => id.trim());
  const known = new Set(L1_CASES.map((entry) => entry.id));
  const unknown = wanted.filter((id) => !known.has(id));
  if (unknown.length > 0) throw new Error(`--cases 認不得這些 id：${unknown.join('、')}`);
  return L1_CASES.filter((entry) => wanted.includes(entry.id));
}

function countLine(cases: readonly L1Case[], samples: number): string {
  const rounds = evalModelRounds(EVAL_RECURSION_LIMIT);
  return `請求數上限 ${maxRequests(cases.length, samples)} = ${cases.length} 題 × ${samples} 次 × 每題輪數上限 ${rounds}（迴圈上限 ${EVAL_RECURSION_LIMIT}；實際多半遠少於上限）`;
}

async function runLive(argv: readonly string[]): Promise<void> {
  if ((process.env.LANGSMITH_TRACING ?? '') !== '') {
    throw new Error('LANGSMITH_TRACING 有值：題目與回覆會跟著 trace 出境，請先 unset 再跑');
  }
  const cases = parseCases(argv);
  const samples = parseSamples(argv);
  const limit = maxRequests(cases.length, samples);
  const approved = flagValue(argv, '--approved-requests');
  if (approved === undefined || Number(approved) !== limit) {
    console.log(countLine(cases, samples));
    throw new Error(
      `拒絕打真端點：--approved-requests 要等於 ${limit}（demian 核可這個請求數之後才填），收到 ${approved ?? '（沒填）'}`,
    );
  }
  const { credentials, launchEnv, keySourceOf, assertKeyLocated } = loadLiveLaunchEnv({
    store: false,
  });
  assertKeyLocated(LIVE_API_KEY_ENV);
  const keySource = keySourceOf(LIVE_API_KEY_ENV);
  if (keySource !== undefined) console.error(keySource);
  await installLaunchProxy(launchEnv, (message) => console.error(message));

  const modelId = DEFAULT_LIVE_MODEL_ID;
  const createModel = () =>
    createLiveModel(liveModelConfigForModel(modelId), undefined, credentials);
  const composition = await measureShippedComposition(undefined, modelId);
  const writer = startL1ResultFile(flagValue(argv, '--out') ?? defaultResultDir(), {
    argv,
    dataset: { version: l1DatasetVersion(L1_CASES), caseIds: cases.map((entry) => entry.id) },
    settings: {
      modelId,
      samples,
      recursionLimit: EVAL_RECURSION_LIMIT,
      deadlineMs: EVAL_DEADLINE_MS,
      systemPromptVersion: shortHash(composition.systemText),
    },
    composition: { systemBytes: composition.systemBytes, toolBytes: composition.toolBytes },
  });
  console.log(`${countLine(cases, samples)}\n結果檔：${writer.path}（逐筆寫入）`);
  for (let sample = 0; sample < samples; sample += 1) {
    for (const testCase of cases) {
      const trial = await runL1Trial(testCase, { createModel });
      writer.append(sample, trial);
      const verdict =
        trial.pass === null ? `資料損失（${trial.failure?.reason}）` : trial.pass ? '過' : '沒過';
      console.log(
        `  · #${sample + 1} ${testCase.id} ${verdict} ${trial.seconds}s ${trial.rounds} 輪`,
      );
    }
  }
  console.log(`寫了 ${writer.finish()} 筆：${writer.path}`);
}

function readResult(path: string) {
  return parseL1ResultFile(readFileSync(path, 'utf8'));
}

async function main(argv: readonly string[]): Promise<void> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return;
  }
  if (argv.includes('--run')) return runLive(argv);
  if (argv.includes('--count')) {
    console.log(countLine(parseCases(argv), parseSamples(argv)));
    return;
  }
  const report = flagValue(argv, '--report');
  if (report !== undefined) {
    const result = readResult(report);
    console.log(formatBaseline(result));
    console.log(`\n${formatDelta(deriveDelta(trialsByCase(result)))}`);
    return;
  }
  const at = argv.indexOf('--paired');
  if (at >= 0) {
    const [basePath, newPath] = [argv[at + 1], argv[at + 2]];
    if (basePath === undefined || newPath === undefined)
      throw new Error('--paired 要兩個結果檔：基準線與新版');
    console.log(formatPaired(readResult(basePath), readResult(newPath)));
    return;
  }
  console.log(formatComposition(await measureShippedComposition(undefined, DEFAULT_LIVE_MODEL_ID)));
}

await main(process.argv.slice(2));
