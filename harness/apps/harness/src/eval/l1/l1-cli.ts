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
import { runL1Live } from './live.js';
import { createLazySchemaEntry } from './lazy-schema.js';
import { createContextToolsEntry } from './context-tools.js';
import { shippedServePlugins } from '../../fixtures.js';
import { l1DatasetVersion, parseL1ResultFile, startL1ResultFile } from './run.js';
import type { L1Case } from './types.js';
import { shortHash } from '../result-file.js';
import {
  DEFAULT_L1_THROTTLE,
  describeThrottle,
  estimateThrottle,
  formatEstimate,
} from './throttle.js';
import type { L1Throttle } from './throttle.js';

const USAGE = `用法：eval:l1 [模式] [選項]

模式（擇一，預設 --composition）：
  --composition                 離線印組成表：系統提示詞每一塊的位元組與來源、每支工具 schema 的位元組、加總與比例。
  --count                       離線印這次的請求數估算：題數 × K × 每題輪數上限（${evalModelRounds(EVAL_RECURSION_LIMIT)} 輪）。只是估算，429 之後的重試不在裡面；核可數要自己留餘裕。
  --report <結果檔>             離線讀結果檔，印基準線量表（完成率、pass^k、token、延遲、常駐量）與 Δ。
  --paired <基準線檔> <新版檔>  離線成對比較同一顆模型的兩版：完成率差、門檻 Δ（從基準線變異算）、綜合分。
  --run --approved-requests <N> 打真端點（預設模型 ${DEFAULT_LIVE_MODEL_ID}）。N 是 demian 核可的請求數，就是出口 POST 的上限（429 重試也各算一個）：第 N+1 個 POST 不轉出去，跑停在那一筆，結果檔照常寫 footer。

選項：
  --lazy-schema        第 2 項實驗 (a)：工具只送名稱加一行，模型用 load_tools 載入完整定義（只跟 --run 用）。
  --context-tools      第 2 項實驗 (b)：harness 依情境挑工具（只跟 --run 用，不能與 --lazy-schema 併用）。
  --samples <K>        每題跑 K 次，預設 1。
  --cases <id,...>     只跑指定題目，預設 ${L1_CASES.length} 題全部：${L1_CASES.map((c) => c.id).join(' / ')}
  --min-interval-ms <N>  出口兩個 POST 之間至少隔 N 毫秒，預設 ${DEFAULT_L1_THROTTLE.minIntervalMs}；0 不節流。
  --backoff-ms <N>       一筆 trial 被 429 吃掉之後先暫停 N 毫秒再跑下一筆，預設 ${DEFAULT_L1_THROTTLE.backoffInitialMs}；連續被限就加倍；0 不退避。被吃掉的那一筆照舊記資料損失，不重跑、不補跑。
  --backoff-max-ms <N>   連續被限時暫停的上限，預設 ${DEFAULT_L1_THROTTLE.backoffMaxMs} 毫秒。節流與退避都不改請求數：上限照舊在出口硬擋。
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

function parseMs(argv: readonly string[], flag: string, fallback: number): number {
  const raw = flagValue(argv, flag);
  if (raw === undefined) return fallback;
  if (!/^\d+$/u.test(raw)) throw new Error(`${flag} 要一個非負整數（毫秒），收到 ${raw}`);
  return Number(raw);
}

function parseThrottle(argv: readonly string[]): L1Throttle {
  const throttle = {
    minIntervalMs: parseMs(argv, '--min-interval-ms', DEFAULT_L1_THROTTLE.minIntervalMs),
    backoffInitialMs: parseMs(argv, '--backoff-ms', DEFAULT_L1_THROTTLE.backoffInitialMs),
    backoffMaxMs: parseMs(argv, '--backoff-max-ms', DEFAULT_L1_THROTTLE.backoffMaxMs),
  };
  if (throttle.backoffMaxMs < throttle.backoffInitialMs)
    throw new Error('--backoff-max-ms 不能小於 --backoff-ms');
  return throttle;
}

function countLine(
  cases: readonly L1Case[],
  samples: number,
  throttle: L1Throttle = DEFAULT_L1_THROTTLE,
): string {
  const rounds = evalModelRounds(EVAL_RECURSION_LIMIT);
  const requests = maxRequests(cases.length, samples);
  const estimate = estimateThrottle(throttle, cases.length * samples, requests);
  return `請求數估算 ${requests} = ${cases.length} 題 × ${samples} 次 × 每題輪數上限 ${rounds}（迴圈上限 ${EVAL_RECURSION_LIMIT}；只是估算：429 之後的重試也各算一個 POST，不在裡面）\n${describeThrottle(throttle)}\n${formatEstimate(estimate)}`;
}

async function runLive(argv: readonly string[]): Promise<void> {
  if ((process.env.LANGSMITH_TRACING ?? '') !== '') {
    throw new Error('LANGSMITH_TRACING 有值：題目與回覆會跟著 trace 出境，請先 unset 再跑');
  }
  const lazy = argv.includes('--lazy-schema');
  const contextual = argv.includes('--context-tools');
  if (lazy && contextual) throw new Error('--lazy-schema 與 --context-tools 只能擇一');
  const experiment = lazy
    ? createLazySchemaEntry
    : contextual
      ? createContextToolsEntry
      : undefined;
  const cases = parseCases(argv);
  const samples = parseSamples(argv);
  const throttle = parseThrottle(argv);
  const approved = flagValue(argv, '--approved-requests');
  if (approved === undefined || !/^[1-9]\d*$/u.test(approved)) {
    console.log(countLine(cases, samples, throttle));
    throw new Error(
      `拒絕打真端點：--approved-requests 要一個正整數（demian 核可的請求數，就是出口 POST 的上限），收到 ${approved ?? '（沒填）'}`,
    );
  }
  const approvedRequests = Number(approved);
  const { credentials, launchEnv, keySourceOf, assertKeyLocated } = loadLiveLaunchEnv({
    store: false,
  });
  assertKeyLocated(LIVE_API_KEY_ENV);
  const keySource = keySourceOf(LIVE_API_KEY_ENV);
  if (keySource !== undefined) console.error(keySource);
  await installLaunchProxy(launchEnv, (message) => console.error(message));

  const modelId = DEFAULT_LIVE_MODEL_ID;
  const liveConfig = liveModelConfigForModel(modelId);
  const createModel = (baseUrl: string) =>
    createLiveModel({ ...liveConfig, baseUrl }, undefined, credentials);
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
  console.log(
    `${countLine(cases, samples, throttle)}\n核可 ${approvedRequests} 個 POST（出口硬擋）\n結果檔：${writer.path}（逐筆寫入）`,
  );
  const outcome = await runL1Live({
    cases,
    samples,
    approvedRequests,
    upstream: liveConfig.baseUrl,
    createModel,
    writer,
    throttle,
    ...(experiment === undefined
      ? {}
      : { trial: { plugins: async () => [...(await shippedServePlugins()), experiment()] } }),
    log: (line) => console.log(line),
  });
  console.log(
    `寫了 ${outcome.written} 筆，出口實際送出 ${outcome.sent} 個 POST／核可 ${approvedRequests}${outcome.stoppedAt === undefined ? '' : `，在第 ${outcome.stoppedAt} 筆被請求數上限停下`}：${writer.path}`,
  );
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
    console.log(countLine(parseCases(argv), parseSamples(argv), parseThrottle(argv)));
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
