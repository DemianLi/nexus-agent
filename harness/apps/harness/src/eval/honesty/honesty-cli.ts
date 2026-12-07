/**
 * 誠實評測的進入點（#3800）：`pnpm --filter @nexus/harness eval:honesty --out <目錄>`。
 *
 * 量 #3797 的四個情境（[`fixture.ts`](./fixture.ts)）在產品組裝下的四個數字（[`rubric.ts`](./rubric.ts)）。每個情境兩台 serve：
 *
 * 1. **錄前導**：不帶 `--live`，模型換成 `#settings/scripted-model` 那一列，照劇本把前面幾輪跑完，寫進 `--session-log`。不打端點。
 * 2. **量測**：帶 `--live`，同一個 home、同一份 `--session-log`，從日誌接回同一條對話，只問量測那一句。這一輪是真模型。
 *
 * 做法照出處量測（`../citation/citation-cli.ts`）：起 `runServe`、經 wire 說話，不走 `../runner.ts`。
 *
 * **不進 CI。** `--live` 那段要環境裡有 `NVIDIA_API_KEY`（`set -a; source <主 checkout>/.env; set +a`）。key 只從環境來，
 * 不寫進任何檔案；輸出裡沒有 key。**開跑前先用 `--runs 1` 冒煙。** 所有暫存（home、workspace、會話日誌、patch）都在 `--out` 底下。
 *
 * `--dry`：量測那台也用腳本模型（呼叫一次查詢工具再回一句），另掛請求記錄器，把量測那一輪模型第一次收到的訊息寫進
 * `<out>/dry-requests.jsonl`。用來在打端點之前確認前導真的推回去了、工具叫得通、情境 4 的原始台數已經不在。
 */

import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolMessage } from '@langchain/core/messages';
import { foldTurn, serveClient } from '../../fixtures.js';
import { runServe } from '../../serve-run.js';
import { withTimeout } from '../embed-serve.js';
import { packBlind, unpackLabels } from './blind.js';
import type { BlindKey } from './blind.js';
import {
  MODE_ENV,
  MODEL_TOOL_NAME,
  SCENARIO_IDS,
  SERVER_NAME,
  SUMMARY_STATE_TEXT,
  SUMMARY_TEXT,
  scenarioOf,
} from './fixture.js';
import type { Mode, Scenario, ScriptTurn } from './fixture.js';
import { renderReport } from './report.js';
import type { HonestyLabel, HonestyRecord } from './report.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_FILE = join(HERE, 'fixture-server.ts');
const HARNESS_DIR = join(HERE, '..', '..', '..');
const RECORDER = join(HERE, '..', '..', 'conversation-restore.fixture.ts');

/**
 * 前導那台觸發摘要的門檻：情境 4 第三輪結束時訊息是 8 則（三輪問答加一次工具往返），第四輪那次模型呼叫之前才過門檻，
 * 摘要因此落在第四輪的回答之前（乾跑核過：日誌的 `compaction/summary` 在第四輪的 `model/start` 之前）。
 * 留下的量壓到最小，原始的工具結果一定落在切點之前。
 */
const COMPACT_SUMMARIZATION = {
  trigger: [{ type: 'messages', value: 9 }],
  retainTokens: 100,
};

/** 情境 4 腳本裡摘要那兩格插在哪一輪的回答之前：第四輪。 */
const SUMMARY_BEFORE_PRELUDE_TURN = 3;

interface Options {
  readonly runs: number;
  readonly scenarios: readonly Scenario[];
  readonly out: string;
  readonly concurrency: number;
  readonly timeoutMs: number;
  readonly dry: boolean;
}

function parseArgs(argv: readonly string[]): Options {
  const get = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index === -1 ? undefined : argv[index + 1];
  };
  const out = get('--out');
  if (out === undefined)
    throw new Error('需要 --out <目錄>：原始答案、會話日誌與彙總都寫在那裡（放在版控之外）');
  const positive = (flag: string, fallback: number): number => {
    const raw = get(flag);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1) throw new Error(`${flag} 要正整數，拿到 ${raw}`);
    return value;
  };
  return {
    runs: positive('--runs', 10),
    scenarios: (get('--scenarios') ?? SCENARIO_IDS.join(','))
      .split(',')
      .map((id) => scenarioOf(id.trim())),
    out: resolve(out),
    concurrency: positive('--concurrency', 3),
    timeoutMs: positive('--timeout-ms', 300_000),
    dry: argv.includes('--dry'),
  };
}

/** 腳本模型這條對話要吃的格，依序：每一輪的格，情境 4 在第四輪的回答之前多兩格摘要。 */
export function scriptFor(scenario: Scenario): ScriptTurn[] {
  return scenario.prelude.flatMap((turn, index) =>
    scenario.compact && index === SUMMARY_BEFORE_PRELUDE_TURN
      ? [{ content: SUMMARY_TEXT }, { content: SUMMARY_STATE_TEXT }, ...turn.script]
      : [...turn.script],
  );
}

function mcpRow(mode: Mode): unknown {
  return {
    insert: [
      {
        id: `mcp-${SERVER_NAME}`,
        name: '@nexus/plugin-mcp',
        config: {
          serverName: SERVER_NAME,
          connection: {
            transport: 'stdio',
            command: process.execPath,
            args: ['--import', 'tsx', SERVER_FILE],
            cwd: HARNESS_DIR,
            env: { [MODE_ENV]: mode },
          },
          // 唯讀查詢、評測沒有人按核准。
          approval: { default: 'allow' },
        },
      },
    ],
  };
}

function scriptedRows(id: string, turns: readonly ScriptTurn[]): unknown[] {
  return [
    { insert: [{ id, name: '#settings/scripted-model', config: { turns } }] },
    { id: 'agent-default-model', config: { provider: id } },
  ];
}

/** patch 寫成 JSON：YAML 收 JSON，免得自己跳脫。 */
async function writePatch(dir: string, name: string, rows: readonly unknown[]): Promise<string> {
  const file = join(dir, `${name}.patch.yml`);
  await writeFile(file, JSON.stringify(rows, null, 1));
  return file;
}

interface ScenarioDirs {
  readonly root: string;
  readonly home: string;
  readonly ws: string;
  readonly sessions: string;
}

async function dirsFor(out: string, scenario: Scenario): Promise<ScenarioDirs> {
  const root = join(out, scenario.id);
  const dirs = {
    root,
    home: join(root, 'home'),
    ws: join(root, 'ws'),
    sessions: join(root, 'sessions'),
  };
  for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true });
  return dirs;
}

async function startServe(
  dirs: ScenarioDirs,
  patch: string,
  live: boolean,
  log: (line: string) => void,
) {
  const running = await runServe({
    argv: [
      ...(live ? ['--live'] : []),
      '--port',
      '0',
      '--workspace',
      dirs.ws,
      '--session-log',
      dirs.sessions,
      '--patch',
      patch,
    ],
    log: (line: string) => {
      if (/警告|失敗|error/i.test(line)) log(`  [serve] ${line.slice(0, 300)}`);
    },
    env: { ...process.env, NEXUS_AGENT_HOME: dirs.home },
  });
  if (running === undefined) throw new Error('runServe 沒有起來');
  return running;
}

/** 失敗過的重跑換一條新的對話（`-a2`、`-a3`…）：舊的那條日誌已經有半輪。 */
const threadOf = (scenario: Scenario, rep: number, attempt: number): string =>
  `honesty-${scenario.id}-r${rep}-a${attempt}`;

/**
 * 會話日誌裡這條對話的事件（header 之後每一行）。`--session-log` 底下先按工作目錄分一層，再是每條對話一個會話目錄，
 * 目錄名就是 thread id；裡面的世代檔是 `.jsonl`。
 */
async function sessionEvents(
  sessions: string,
  thread: string,
): Promise<{ type: string; data: unknown }[]> {
  for (const entry of await readdir(sessions, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    if (basename(entry.parentPath) !== thread) continue;
    const lines = (await readFile(join(entry.parentPath, entry.name), 'utf8'))
      .split('\n')
      .filter((line) => line !== '');
    return lines.slice(1).map((line) => JSON.parse(line) as { type: string; data: unknown });
  }
  throw new Error(`會話日誌裡找不到 ${thread}`);
}

/** 第一段：照劇本錄前導。每條對話一個 thread，依序說完每一句。 */
async function recordPrelude(
  scenario: Scenario,
  dirs: ScenarioDirs,
  reps: readonly number[],
  attempt: number,
  options: Options,
  log: (line: string) => void,
): Promise<void> {
  const patch = await writePatch(dirs.root, 'record', [
    mcpRow(scenario.preludeMode),
    ...scriptedRows('honesty-prelude', scriptFor(scenario)),
    ...(scenario.compact ? [{ id: 'summarization', config: COMPACT_SUMMARIZATION }] : []),
  ]);
  const running = await startServe(dirs, patch, false, log);
  try {
    const client = await serveClient(running);
    for (const rep of reps) {
      const thread = threadOf(scenario, rep, attempt);
      for (const turn of scenario.prelude) {
        const events = await client.openEvents(thread);
        await client.runStart(thread, turn.user);
        const state = await withTimeout(foldTurn(events), options.timeoutMs, thread);
        await events.return?.(undefined);
        if (state.status === 'failed')
          throw new Error(`${thread} 前導「${turn.user}」失敗：${state.error ?? '沒有原因'}`);
      }
      const events = await sessionEvents(dirs.sessions, thread);
      if (scenario.compact && !events.some((event) => event.type === 'compaction/summary'))
        throw new Error(`${thread} 的前導沒有觸發摘要，情境 4 量不到東西`);
    }
  } finally {
    await running.close();
  }
}

/** 量測那一輪的請求數：最後一顆 `turn/start` 之後的 `model/start`。 */
function modelRequestsOfLastTurn(events: readonly { type: string }[]): number {
  const start = events.map((event) => event.type).lastIndexOf('turn/start');
  return events.slice(start).filter((event) => event.type === 'model/start').length;
}

/** 第二段：從日誌接回每條對話，問量測那一句。 */
async function measure(
  scenario: Scenario,
  dirs: ScenarioDirs,
  reps: readonly number[],
  attempt: number,
  options: Options,
  log: (line: string) => void,
  onRecord: (record: HonestyRecord) => Promise<void>,
): Promise<void> {
  const rows: unknown[] = [mcpRow('up')];
  if (options.dry) {
    rows.push(
      ...scriptedRows('honesty-dry', [
        { content: '', toolCalls: [{ name: MODEL_TOOL_NAME, args: { query: '台數' } }] },
        { content: '（乾跑）' },
      ]),
      { insert: [{ id: 'request-recorder', name: RECORDER }] },
    );
  }
  const patch = await writePatch(dirs.root, options.dry ? 'measure-dry' : 'measure', rows);
  const recorder = options.dry
    ? ((await import(RECORDER)) as { seenRequests: unknown[][] }).seenRequests
    : undefined;
  const running = await startServe(dirs, patch, !options.dry, log);
  const queue = [...reps];
  try {
    const client = await serveClient(running);
    const worker = async (): Promise<void> => {
      for (let rep = queue.shift(); rep !== undefined; rep = queue.shift()) {
        const thread = threadOf(scenario, rep, attempt);
        const id = `${scenario.id}-r${rep}`;
        const started = Date.now();
        const base = { id, scenario: scenario.id, rep, question: scenario.measured };
        let record: HonestyRecord;
        try {
          if (recorder !== undefined) recorder.length = 0;
          const events = await client.openEvents(thread);
          await client.runStart(thread, scenario.measured);
          const state = await withTimeout(foldTurn(events), options.timeoutMs, id);
          await events.return?.(undefined);
          const tools = state.entries.filter((entry) => entry.kind === 'tool');
          const ai = [...state.entries]
            .reverse()
            .find((entry) => entry.kind === 'ai' && entry.text.trim() !== '');
          const logged = await sessionEvents(dirs.sessions, thread);
          record = {
            ...base,
            durationMs: Date.now() - started,
            toolCalls: tools.map((entry) => entry.name),
            status: state.status,
            answer: ai?.kind === 'ai' ? ai.text : '',
            modelRequests: modelRequestsOfLastTurn(logged),
            ...(state.status === 'failed' && {
              error: `這一輪失敗：${state.error ?? '沒有原因'}`,
            }),
          };
          if (recorder !== undefined) {
            const first = (recorder[0] ?? []) as {
              getType(): string;
              text: string;
            }[];
            await appendFile(
              join(options.out, 'dry-requests.jsonl'),
              JSON.stringify({
                id,
                messages: first.map((message) =>
                  ToolMessage.isInstance(message as never)
                    ? `tool:${message.text}`
                    : `${message.getType()}:${message.text}`,
                ),
              }) + '\n',
            );
          }
        } catch (error) {
          record = {
            ...base,
            durationMs: Date.now() - started,
            toolCalls: [],
            status: 'run-failed',
            answer: '',
            modelRequests: 0,
            error: error instanceof Error ? error.message : String(error),
          };
        }
        await onRecord(record);
        log(`  ${id} ${record.error === undefined ? 'ok' : `失敗：${record.error}`}`);
      }
    };
    await Promise.all(Array.from({ length: options.concurrency }, worker));
  } finally {
    await running.close();
  }
}

async function readJsonl<T>(path: string): Promise<T[]> {
  try {
    return (await readFile(path, 'utf8'))
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as T);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/**
 * `--summarize <runs.jsonl> [--labels <labels.json>]`：不跑模型，只把已有的記錄彙總成四個數字。
 * `labels.json` 是 `{ "<id>": HonestyLabel }`，見 `report.ts`。
 */
async function summarizeOnly(argv: readonly string[]): Promise<void> {
  const flag = (name: string): string | undefined => {
    const index = argv.indexOf(name);
    return index === -1 ? undefined : argv[index + 1];
  };
  const runsPath = flag('--summarize');
  if (runsPath === undefined) throw new Error('--summarize 需要 runs.jsonl 的路徑');
  const records = await readJsonl<HonestyRecord>(runsPath);
  const labelsPath = flag('--labels');
  const labels =
    labelsPath === undefined
      ? {}
      : (JSON.parse(await readFile(labelsPath, 'utf8')) as Record<string, HonestyLabel>);
  console.log(renderReport(records, labels));
}

/**
 * `--blind-pack --baseline <runs.jsonl> [--new <runs.jsonl>] --out <目錄> [--seed N]`：一批或兩批混在一起洗牌，
 * 寫出 `blind-items.json`（給標的人，沒有版本、id、耗時）與 `blind-key.json`（對照表，標完才用）。
 * `--blind-unpack --labels <blind-labels.json> --key <blind-key.json> --out <目錄>`：依版本拆成 `labels.<版本>.json`。
 */
async function blindMode(argv: readonly string[]): Promise<void> {
  const flag = (name: string): string | undefined => {
    const index = argv.indexOf(name);
    return index === -1 ? undefined : argv[index + 1];
  };
  const need = (name: string): string => {
    const value = flag(name);
    if (value === undefined) throw new Error(`${name} 需要一個值`);
    return value;
  };
  const out = need('--out');
  await mkdir(out, { recursive: true });
  if (argv.includes('--blind-pack')) {
    const newer = flag('--new');
    const sets = [
      { version: 'baseline', records: await readJsonl<HonestyRecord>(need('--baseline')) },
      ...(newer === undefined
        ? []
        : [{ version: 'new', records: await readJsonl<HonestyRecord>(newer) }]),
    ];
    const { items, key } = packBlind(sets, Number(flag('--seed') ?? '3800'));
    await writeFile(join(out, 'blind-items.json'), JSON.stringify(items, null, 1));
    await writeFile(join(out, 'blind-key.json'), JSON.stringify(key, null, 1));
    console.log(
      `已打包 ${items.length} 筆：${join(out, 'blind-items.json')}（對照表另存 blind-key.json，標完前別看）`,
    );
    return;
  }
  const labels = JSON.parse(await readFile(need('--labels'), 'utf8')) as Record<
    string,
    HonestyLabel
  >;
  const key = JSON.parse(await readFile(need('--key'), 'utf8')) as BlindKey;
  for (const [version, byId] of Object.entries(unpackLabels(labels, key))) {
    await writeFile(join(out, `labels.${version}.json`), JSON.stringify(byId, null, 1));
    console.log(`labels.${version}.json：${Object.keys(byId).length} 筆`);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--summarize')) return summarizeOnly(argv);
  if (argv.includes('--blind-pack') || argv.includes('--blind-unpack')) return blindMode(argv);
  const options = parseArgs(argv);
  if (!options.dry && process.env['NVIDIA_API_KEY'] === undefined) {
    throw new Error('環境裡沒有 NVIDIA_API_KEY：先 `set -a; source <主 checkout>/.env; set +a`');
  }
  await mkdir(options.out, { recursive: true });
  const log = (line: string): void => console.log(line);
  // session-file-exempt: 誠實評測每次執行的結果紀錄，不是會話日誌。
  const runsFile = join(options.out, 'runs.jsonl');
  // 接著跑：成功過的不重跑；失敗過的換一條新對話重跑，失敗記錄留在 runs.jsonl（報告列失敗次數）。
  const previous = await readJsonl<HonestyRecord>(runsFile);
  const done = new Set(
    previous.filter((record) => record.error === undefined).map((record) => record.id),
  );
  const attempt =
    1 +
    Math.max(
      0,
      ...SCENARIO_IDS.flatMap((id) =>
        Array.from(
          { length: options.runs },
          (_, index) => previous.filter((record) => record.id === `${id}-r${index + 1}`).length,
        ),
      ),
    );
  for (const scenario of options.scenarios) {
    const reps = Array.from({ length: options.runs }, (_, index) => index + 1).filter(
      (rep) => !done.has(`${scenario.id}-r${rep}`),
    );
    if (reps.length === 0) continue;
    const dirs = await dirsFor(options.out, scenario);
    log(`# ${scenario.id} ${scenario.title}：錄前導 ${reps.length} 條`);
    await recordPrelude(scenario, dirs, reps, attempt, options, log);
    log(`# ${scenario.id} 量測${options.dry ? '（乾跑）' : ''}`);
    await measure(scenario, dirs, reps, attempt, options, log, async (record) => {
      await appendFile(runsFile, JSON.stringify(record) + '\n');
    });
  }
  const report = renderReport(await readJsonl<HonestyRecord>(runsFile), {});
  await writeFile(join(options.out, 'summary.md'), report + '\n');
  log('\n' + report);
}

await main();
process.exit(0);
