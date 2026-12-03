import { readFileSync } from 'node:fs';

import { assertUsableApiKey } from '../../api-key.js';
import { installLaunchProxy } from '../../http-proxy-boot.js';
import {
  createLiveModel,
  DEFAULT_LIVE_MODEL_ID,
  LIVE_API_KEY_ENV,
  loadLiveLaunchEnv,
} from '../../live-model.js';
import { liveModelConfigForModel } from '../../settings/live-model.js';
import { AIRLINE_DOMAIN_PACK, DOMAIN_PACK_BYTES_LIMIT } from './composition.js';
import { startDriverProcess } from './driver-process.js';
import { compositionBytes, composeTau2, TOKEN_PROBE_REQUESTS } from './measure.js';
import { runTau2Live } from './live.js';
import { writeToolNames } from './metrics.js';
import type { DomainDescription } from './protocol.js';
import { formatReport, parseResultFile } from './report.js';
import { assertSplitsMatch, selectTasks } from './splits.js';

export const DEFAULT_USER_MODEL_ID = 'nvidia/nemotron-3-ultra-550b-a55b';
const DEFAULT_SEED = 300;
const ASSUMED_AGENT_REQUESTS = 20;
const ASSUMED_USER_REQUESTS = 8;

const USAGE = `用法：eval:tau2 [模式] [選項]

模式（擇一，預設 --compose）：
  --compose                     離線印系統提示詞與工具 schema 的大小（要 τ²）。
  --count                       離線印這次的請求數估算。
  --report <結果檔>             離線讀結果檔，印報告。
  --run --approved-requests <N> 打真端點。N 是 demian 核可的請求數，就是出口 POST 的上限（agent 與使用者模擬器合計，429 重試也各算一個）。

選項：
  --tau2-root <dir>    τ² repo（或環境變數 NEXUS_TAU2_ROOT）。
  --python <path>      τ² venv 的 python（或 NEXUS_TAU2_PYTHON）。
  --tasks <集合>       tune、holdout（預設），或逗號分開的題號。
  --samples <K>        每題跑 K 次，預設 1。
  --seed <n>           τ² 的 seed，預設 ${DEFAULT_SEED}。
  --user-model <id>    使用者模擬器，預設 ${DEFAULT_USER_MODEL_ID}。
  --without-policy-skill  突變：不放政策 skill。
  --min-interval-ms <N>   出口兩個 POST 之間至少隔 N 毫秒，預設 1500。
  --out <dir>          結果檔目錄，預設 harness/apps/harness/eval-results/（不進版控）。

agent 一律是出貨預設模型 ${DEFAULT_LIVE_MODEL_ID}。`;

function flagValue(argv: readonly string[], flag: string): string | undefined {
  const at = argv.indexOf(flag);
  if (at < 0) return undefined;
  const value = argv[at + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${flag} 後面要接值`);
  return value;
}

function integer(argv: readonly string[], flag: string, fallback: number, min: number): number {
  const raw = flagValue(argv, flag);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || value < min) throw new Error(`${flag} 要一個 ≥ ${min} 的整數`);
  return value;
}

function tau2Paths(argv: readonly string[]): { tau2Root: string; python: string } {
  const tau2Root = flagValue(argv, '--tau2-root') ?? process.env.NEXUS_TAU2_ROOT;
  const python = flagValue(argv, '--python') ?? process.env.NEXUS_TAU2_PYTHON;
  if (!tau2Root || !python) {
    throw new Error(
      '要給 τ² 的位置：--tau2-root 與 --python（或 NEXUS_TAU2_ROOT、NEXUS_TAU2_PYTHON）',
    );
  }
  return { tau2Root, python };
}

async function describeDomain(argv: readonly string[]): Promise<DomainDescription> {
  const driver = startDriverProcess(tau2Paths(argv));
  try {
    driver.send({ cmd: 'describe' });
    const message = await driver.next();
    if (message.type !== 'domain') {
      throw new Error(`τ² 沒有回領域描述${message.type === 'error' ? `：${message.message}` : ''}`);
    }
    assertSplitsMatch(message.splits);
    writeToolNames(message.tools);
    return message;
  } finally {
    await driver.close();
  }
}

function countLine(argv: readonly string[]): string {
  const tasks = selectTasks(flagValue(argv, '--tasks') ?? 'holdout').length;
  const samples = integer(argv, '--samples', 1, 1);
  const requests =
    tasks * samples * (ASSUMED_AGENT_REQUESTS + ASSUMED_USER_REQUESTS) + TOKEN_PROBE_REQUESTS;
  return `請求數估算 ${requests} = ${tasks} 題 × ${samples} 次 ×（agent ${ASSUMED_AGENT_REQUESTS} + 使用者模擬器 ${ASSUMED_USER_REQUESTS}）+ 量 token ${TOKEN_PROBE_REQUESTS}（每題平均值是假設；429 重試也各算一個 POST，不在裡面）`;
}

async function runLive(argv: readonly string[]): Promise<void> {
  if ((process.env.LANGSMITH_TRACING ?? '') !== '') {
    throw new Error('LANGSMITH_TRACING 有值：題目與回覆會跟著 trace 出境，請先 unset 再跑');
  }
  const approved = flagValue(argv, '--approved-requests');
  if (approved === undefined || !/^[1-9]\d*$/u.test(approved)) {
    console.log(countLine(argv));
    throw new Error('拒絕打真端點：--approved-requests 要一個正整數（demian 核可的請求數）');
  }
  const approvedRequests = Number(approved);
  const taskSet = flagValue(argv, '--tasks') ?? 'holdout';
  const taskIds = selectTasks(taskSet);
  const samples = integer(argv, '--samples', 1, 1);
  const seed = integer(argv, '--seed', DEFAULT_SEED, 0);
  const minIntervalMs = integer(argv, '--min-interval-ms', 1500, 0);
  const userModel = flagValue(argv, '--user-model') ?? DEFAULT_USER_MODEL_ID;
  const withoutPolicySkill = argv.includes('--without-policy-skill');
  const paths = tau2Paths(argv);
  const domain = await describeDomain(argv);

  const { credentials, launchEnv, keySourceOf, assertKeyLocated } = loadLiveLaunchEnv({
    store: false,
  });
  assertKeyLocated(LIVE_API_KEY_ENV);
  const hit = credentials.resolve(LIVE_API_KEY_ENV);
  if (hit === undefined) throw new Error(`沒有 ${LIVE_API_KEY_ENV}`);
  const apiKey = assertUsableApiKey(LIVE_API_KEY_ENV, hit);
  const keySource = keySourceOf(LIVE_API_KEY_ENV);
  if (keySource !== undefined) console.error(keySource);
  await installLaunchProxy(launchEnv, (message) => console.error(message));

  const agentModel = DEFAULT_LIVE_MODEL_ID;
  const liveConfig = liveModelConfigForModel(agentModel);
  const outcome = await runTau2Live({
    upstream: liveConfig.baseUrl,
    approvedRequests,
    apiKey,
    createModel: (baseUrl) => createLiveModel({ ...liveConfig, baseUrl }, undefined, credentials),
    paths,
    domain,
    agentModel,
    userModel,
    taskSet,
    taskIds,
    samples,
    seed,
    withoutPolicySkill,
    minIntervalMs,
    outDir: flagValue(argv, '--out'),
    argv,
    log: (message) => console.log(message),
  });
  if (!outcome.complete) process.exitCode = 1;
}

async function main(argv: readonly string[]): Promise<void> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return;
  }
  if (argv.includes('--run')) return runLive(argv);
  if (argv.includes('--count')) {
    console.log(countLine(argv));
    return;
  }
  const report = flagValue(argv, '--report');
  if (report !== undefined) {
    console.log(formatReport(parseResultFile(readFileSync(report, 'utf8'))));
    return;
  }
  const domain = await describeDomain(argv);
  const sizes = compositionBytes(
    await composeTau2(domain, DEFAULT_LIVE_MODEL_ID, argv.includes('--without-policy-skill')),
  );
  console.log(
    `位元組：系統提示詞 ${sizes.system}、內建工具 ${sizes.builtinTools}、MCP 工具 ${sizes.mcpTools}\n領域包 ${Buffer.byteLength(AIRLINE_DOMAIN_PACK, 'utf8')} 位元組（上限 ${DOMAIN_PACK_BYTES_LIMIT}）`,
  );
}

await main(process.argv.slice(2));
