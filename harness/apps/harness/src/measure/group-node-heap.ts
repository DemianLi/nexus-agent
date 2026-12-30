/**
 * 把被量的 Node 的 `--max-old-space-size` 調低幾檔，一組 10 條的最高用量與代價。跑法同 `group-node-scenarios.ts`，入口換成這一支。
 * `SCENARIO`：
 *
 * - `heap-selfcheck`：128 要記得到「行程死掉」，512 讀到的 `heap_size_limit` 要不同。
 * - `heap-memory`：k＝10，剛開好、聊 1 輪、聊 20 輪（同上一次的 `memory`），多記 CPU、GC、停頓。
 * - `heap-biglog`：第 10 格開大日誌，別條忙著；每檔另加一份約額度 95% 的。
 * - `heap-ten`：10 格各開一份約 10 MiB 的，再同時各送一句。
 * - `heap-long`：聊到 80 輪，窗口 32K，假模型會回摘要。
 *
 * Node 死掉是結果：記下死在哪一步，接著跑下一次。環境變數：CAPS（MiB，逗號隔開）、R、IDLE_MS、TEMPLATE、SIZES（輪數）。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { projectKey, sessionPathsIn } from '../jsonl-session-store.js';
import { installBigLog } from './group-node-biglog.js';
import {
  Group,
  HARNESS,
  OUT,
  capacityRow,
  llm,
  log,
  modelRow,
  now,
  peakOf,
  read,
  runTurn,
  sleep,
  totalPss,
} from './group-node-driver.js';
import type { HeapSample, Reading } from './group-node-driver.js';
import { STALL_MS, maxSilence, spread, turnProblems } from './group-node.js';
import type { Script, TurnResult } from './group-node.js';

const SCENARIO = process.env.SCENARIO ?? 'heap-selfcheck';
const R = Number(process.env.R ?? '3');
const IDLE_MS = Number(process.env.IDLE_MS ?? '30000');
const CAPS = (process.env.CAPS ?? '2867,1024,768,512,384,256').split(',').map(Number);
const TEN = Array.from({ length: 10 }, (_, i) => i + 1);
const NINE = TEN.slice(0, 9);
const MIB = 1048576;
const mib = (bytes: number): number => Math.round((bytes / MIB) * 10) / 10;
const TICKS = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }));

const runs: unknown[] = [];
function record(run: object): void {
  runs.push(run);
  writeFileSync(
    `${OUT}/${SCENARIO}.json`,
    `${JSON.stringify({ scenario: SCENARIO, node: process.version, model: modelRow, tokens: llm.tokens, answerSummary: llm.answerSummary, runs })}\n`,
  );
}

const text = (slot: number, turn: number, chunks = 20, gapMs = 25): Script => ({
  slot,
  turn,
  mode: 'text',
  chunks,
  gapMs,
});
const tools = (slot: number, turn: number): Script => ({
  slot,
  turn,
  mode: 'tools',
  chunks: 10,
  gapMs: 0,
});
const brief = (r: TurnResult): Omit<TurnResult, 'reply'> => {
  const { reply: _reply, ...rest } = r;
  return rest;
};
const latency = (rs: readonly TurnResult[]) => ({
  ok: rs.filter((r) => turnProblems(r).length === 0).length,
  first: spread(rs.flatMap((r) => (r.firstMs === null ? [] : [r.firstMs]))),
  total: spread(rs.map((r) => r.totalMs)),
});
const total = (r: Reading | undefined): number | null =>
  r === undefined || r.nodes === 0 ? null : Math.round((totalPss(r) / 1024) * 10) / 10;

// ── 行程死掉 ─────────────────────────────────────────────

class Died extends Error {}

/** 一次量測：帶著「現在在哪一步」，Node 一死就讓等著的那一步拋 {@link Died}。 */
class Run {
  step = '起 Node';
  readonly #death: Promise<never>;
  constructor(readonly group: Group) {
    this.#death = group
      .wait((m) => m.event === 'node-exit')
      // 斷線要一點時間傳到還在等的那幾輪。
      .then(() => sleep(2_000))
      .then(() => {
        throw new Died(this.step);
      });
    this.#death.catch(() => undefined);
  }
  /** 做一步；Node 在途中死掉就拋。 */
  async at<T>(step: string, action: () => Promise<T>): Promise<T> {
    this.step = step;
    const value = await Promise.race([action(), this.#death]);
    if (this.group.exited !== undefined) throw new Died(step);
    return value;
  }
  death(): object | undefined {
    const { exited, logFile, samples } = this.group;
    if (exited === undefined) return undefined;
    const lines = readFileSync(logFile, 'utf8').split('\n');
    return {
      step: this.step,
      ...exited,
      fatal: lines.filter((l) => /FATAL ERROR|heap out of memory|\[致命\]/u.test(l)).slice(0, 3),
      lastGc: lines.filter((l) => /Mark-Compact|Scavenge/u.test(l)).slice(-2),
      last: sampleMiB(samples.at(-1)),
    };
  }
}

const sampleMiB = (s: HeapSample | undefined) =>
  s === undefined
    ? null
    : {
        heapUsed: mib(s.heapUsed),
        heapTotal: mib(s.heapTotal),
        external: mib(s.external),
        arrayBuffers: mib(s.arrayBuffers),
      };

/** 最高的那一次讀數，連同 Node 自己那時報的 heap；`apartMs` 是兩者差幾毫秒（同步卡住時會大）。 */
function peakWithHeap(group: Group, peak: Reading | undefined) {
  if (peak === undefined || peak.nodes === 0) return null;
  const near = group.samples.reduce<HeapSample | undefined>(
    (best, s) =>
      best === undefined || Math.abs(s.at - peak.at) < Math.abs(best.at - peak.at) ? s : best,
    undefined,
  );
  return {
    totalMiB: total(peak),
    nodePssMiB: Math.round(peak.node.pss / 102.4) / 10,
    compositionsPssMiB: Math.round(peak.compositions.pss / 102.4) / 10,
    ...sampleMiB(near),
    apartMs: near === undefined ? null : Math.abs(near.at - peak.at),
  };
}

const heapLimitOf = async (group: Group): Promise<number> =>
  mib(((await group.tell({ op: 'stats' })) as { heapLimit: number }).heapLimit);

/** 執行檔名可能有空白與括號，從最後一個右括號後面數：utime、stime 是第 14、15 格。 */
function cpuMs(pid: number): number {
  const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return ((Number(fields[11]) + Number(fields[12])) * 1000) / TICKS;
}

/** 開始量一段的 CPU、GC 與停頓；回收尾的函式。 */
async function costs(group: Group) {
  await group.tell({ op: 'gc-start' });
  await group.tell({ op: 'eld-start' });
  const cpu = cpuMs(group.node.pid!);
  const from = now();
  return async () => {
    const wallMs = Math.round(now() - from);
    const spent = Math.round(cpuMs(group.node.pid!) - cpu);
    const eld = (await group.tell({ op: 'eld-read' })) as { maxMs: number };
    const gc = (await group.tell({ op: 'gc-read' })) as Record<string, number>;
    return {
      wallMs,
      cpuMs: spent,
      maxPauseMs: Math.round(eld.maxMs),
      gc: Object.fromEntries(Object.entries(gc).map(([k, v]) => [k, Math.round(v * 10) / 10])),
    };
  };
}

const say = (
  group: Group,
  make: (slot: number) => Script,
  only: readonly number[] = TEN,
): Promise<TurnResult[]> =>
  Promise.all(
    [...group.slots.values()]
      .filter((s) => only.includes(s.slot))
      .map((s) => runTurn(s.client, s.thread, make(s.slot))),
  );

/** 每一格的日誌裡：壓縮在第幾輪觸發、量到最多幾個 token、門檻多少。 */
function compactions(group: Group, threads: readonly string[]) {
  const dir = join(group.at.home, 'sessions', projectKey(HARNESS.replace(/\/$/u, '')));
  return threads.map((thread) => {
    const path = sessionPathsIn(dir, thread).log;
    if (!existsSync(path)) return null;
    const at: number[] = [];
    let turn = 0;
    let maxTokens = 0;
    let maxMessages = 0;
    let thresholds: unknown;
    for (const line of readFileSync(path, 'utf8').trimEnd().split('\n').slice(1)) {
      let event: { type: string; data: Record<string, unknown> };
      try {
        event = JSON.parse(line) as typeof event;
      } catch {
        continue; // 行程死在寫到一半。
      }
      if (event.type === 'turn/start') turn += 1;
      if (event.type === 'compaction/summary') at.push(turn);
      if (event.type === 'context/measure') {
        maxTokens = Math.max(maxTokens, event.data.approxTokens as number);
        maxMessages = Math.max(maxMessages, event.data.messageCount as number);
        thresholds = event.data.thresholds;
      }
    }
    return { at, turns: turn, maxTokens, maxMessages, thresholds };
  });
}

/** 起一組、跑 `body`、記一筆。`body` 往 `out` 填，所以中途死掉也留得下前面的。 */
async function once(
  name: string,
  cap: number,
  round: number,
  body: (run: Run, out: Record<string, unknown>) => Promise<void>,
): Promise<Record<string, unknown>> {
  const tag = `${SCENARIO}-${name}${String(cap)}-${String(round)}`;
  log('──', tag);
  const out: Record<string, unknown> = { capMiB: cap, round };
  const group = await Group.start(tag, capacityRow(), cap);
  const run = new Run(group);
  try {
    out.heapLimitMiB = await run.at('讀 heap_size_limit', () => heapLimitOf(group));
    await body(run, out);
  } catch (error) {
    // 等到一半逾時、但 Node 還在的，照實記成錯，不當成死掉。
    if (group.exited === undefined) out.error = String((error as Error).stack).slice(0, 600);
  } finally {
    out.death = run.death() ?? null;
    out.maxHeapTotalMiB = mib(Math.max(0, ...group.samples.map((s) => s.heapTotal)));
    out.maxExternalMiB = mib(Math.max(0, ...group.samples.map((s) => s.external)));
    await group.stop();
    record(out);
    if (out.death !== null || out.error !== undefined) log('死掉或出錯', out.death, out.error);
  }
  return out;
}

// ── 自證 ─────────────────────────────────────────────

async function selfcheck(): Promise<void> {
  for (const cap of [128, 512])
    await once('', cap, 1, async (run, out) => {
      for (const slot of TEN) await run.at(`開第 ${String(slot)} 格`, () => run.group.open(slot));
      // 128 要一直聊到死；512 聊同樣的輪數就停，證明死的是上限不是量具。
      for (let turn = 1; turn <= 40; turn += 1) {
        await run.at(`第 ${String(turn)} 輪`, () => say(run.group, (slot) => tools(slot, turn)));
        out.turns = turn;
      }
    });
}

// ── 1. 最高用量與變慢多少 ─────────────────────────────────

async function memory(cap: number, round: number): Promise<void> {
  await once('', cap, round, async (run, out) => {
    const { group } = run;
    const stages: unknown[] = [];
    const problems: string[] = [];
    Object.assign(out, { stages, problems });
    let peak = peakOf(group);
    const settle = async (stage: string): Promise<void> => {
      const high = peakWithHeap(group, peak());
      await run.at(`${stage}，閒置`, () => sleep(IDLE_MS));
      const idle = read(group);
      const { heapUsed } = (await group.tell({ op: 'stats' })) as { heapUsed: number };
      stages.push({ stage, peak: high, idleMiB: total(idle), idleHeapUsed: mib(heapUsed) });
      log(stage, high, '閒置', total(idle), 'heap', mib(heapUsed));
      peak = peakOf(group);
    };
    for (const slot of TEN) await run.at(`開第 ${String(slot)} 格`, () => group.open(slot));
    await settle('剛開好');
    const first = await run.at('第 1 輪', () => say(group, (slot) => text(slot, 1)));
    problems.push(...first.flatMap(turnProblems));
    await settle('聊 1 輪');
    const done = await costs(group);
    const totals: number[] = [];
    for (let turn = 2; turn <= 20; turn += 1) {
      const rs = await run.at(`第 ${String(turn)} 輪`, () =>
        say(group, (slot) => tools(slot, turn)),
      );
      problems.push(...rs.flatMap(turnProblems));
      totals.push(...rs.map((r) => r.totalMs));
    }
    out.costs = { ...(await done()), turnMs: spread(totals) };
    await settle('聊 20 輪');
    const { heapUsed } = (await group.tell({ op: 'gc' })) as { heapUsed: number };
    await sleep(2_000);
    out.afterGc = { heapUsed: mib(heapUsed), totalMiB: total(read(group)) };
    const threads = [...group.slots.values()].map((s) => s.thread);
    const same = await run.at('第 21 輪', () => say(group, (slot) => text(slot, 21)));
    problems.push(...same.flatMap(turnProblems));
    out.turn21 = latency(same);
    out.compactions = compactions(group, threads);
    log('花費', out.costs, '第 21 輪', out.turn21, '壓縮', (out.compactions as unknown[])[0]);
    if (problems.length > 0) log('問題', problems.slice(0, 5));
  });
}

// ── 2. 聊更久 ─────────────────────────────────────────────

async function long(cap: number, round: number): Promise<void> {
  const turns = Number(process.env.TURNS ?? '80');
  await once('', cap, round, async (run, out) => {
    const { group } = run;
    const points: unknown[] = [];
    const problems: string[] = [];
    Object.assign(out, { points, problems });
    llm.maxPromptTokens = 0;
    llm.summaries = 0;
    for (const slot of TEN) await run.at(`開第 ${String(slot)} 格`, () => group.open(slot));
    const threads = [...group.slots.values()].map((s) => s.thread);
    try {
      for (let from = 1; from <= turns; from += 10) {
        const peak = peakOf(group);
        const since = Date.now();
        const done = await costs(group);
        const totals: number[] = [];
        for (let turn = from; turn < from + 10; turn += 1) {
          const rs = await run.at(`第 ${String(turn)} 輪`, () =>
            say(group, (slot) => tools(slot, turn)),
          );
          problems.push(...rs.flatMap(turnProblems));
          totals.push(...rs.map((r) => r.totalMs));
        }
        const cost = await done();
        const window = group.samples.filter((s) => s.at >= since).map((s) => s.heapUsed);
        points.push({
          turn: from + 9,
          peak: peakWithHeap(group, peak()),
          nowMiB: total(read(group)),
          heapUsed: mib(((await group.tell({ op: 'stats' })) as { heapUsed: number }).heapUsed),
          // 這 10 輪裡最低的一次，最接近剛回收完還留著的量。
          heapUsedMin: mib(Math.min(...window)),
          heapUsedMax: mib(Math.max(...window)),
          turnMs: spread(totals),
          ...cost,
        });
        log(points.at(-1));
      }
      await run.at('閒置', () => sleep(IDLE_MS));
      const idle = total(read(group));
      const { heapUsed } = (await group.tell({ op: 'gc' })) as { heapUsed: number };
      await sleep(2_000);
      out.end = { idleMiB: idle, afterGcHeapUsed: mib(heapUsed), afterGcMiB: total(read(group)) };
      out.lastTurn = latency(await run.at('多一輪', () => say(group, (s) => text(s, turns + 1))));
    } finally {
      out.llm = { maxPromptTokens: llm.maxPromptTokens, summaries: llm.summaries };
      out.compactions = compactions(group, threads);
      log('壓縮', (out.compactions as unknown[])[0], out.llm, out.end, problems.slice(0, 3));
    }
  });
}

// ── 3. 大的舊對話 ─────────────────────────────────────────

const budgetsSince = (group: Group, at: number) =>
  group.budgets
    .filter((b) => b.at >= at)
    .map((b) => ({ budgetMiB: mib(b.budgetBytes), heapUsedMiB: mib(b.heapUsed) }));

type Outcome = '被拒' | '打開時死掉' | '送第一句時死掉' | '都成功' | '其他錯誤';

async function biglog(
  cap: number,
  turns: number,
  round: number,
  near?: { readonly target: number; readonly attempt: number },
): Promise<Record<string, unknown>> {
  const name = near === undefined ? `${String(turns)}t-` : `near${String(near.attempt)}-`;
  return once(name, cap, round, async (run, out) => {
    const { group } = run;
    const big = installBigLog(group.at.home, HARNESS, turns);
    Object.assign(out, { turns, logMiB: mib(big.bytes), near });
    for (const slot of NINE) await run.at(`開第 ${String(slot)} 格`, () => group.open(slot));
    const problems = (
      await run.at('第 1 輪', () => say(group, (slot) => tools(slot, 1), NINE))
    ).flatMap(turnProblems);
    out.problems = problems;
    let stop = false;
    const chat: { at: number; result: TurnResult }[] = [];
    const chatting = NINE.map(async (slot, i) => {
      await sleep(i * 300);
      const at = group.slots.get(slot)!;
      for (let turn = 2; !stop && group.exited === undefined; turn += 1) {
        const t0 = now();
        chat.push({ at: t0, result: await runTurn(at.client, at.thread, text(slot, turn, 5, 0)) });
        await sleep(Math.max(0, 3_000 - (now() - t0)));
      }
    });
    const nine = NINE.map((slot) => group.slots.get(slot)!);
    const windowOf = async <T>(label: string, action: () => Promise<T>) => {
      await group.tell({ op: 'eld-start' });
      const from = now();
      const peak = peakOf(group);
      let value: T | { error: string } | undefined;
      try {
        value = await run.at(label, () =>
          action().catch((error: unknown) => ({ error: String((error as Error).message) })),
        );
        const eld = (await run.at(label, () => group.tell({ op: 'eld-read' }, 120_000))) as {
          maxMs: number;
        };
        const until = now();
        await run.at(label, () => sleep(1_200));
        return { value, ms: until - from, eld, until };
      } finally {
        const until = now();
        const heard = nine.map((s) =>
          maxSilence(
            s.heard.filter((t) => t > from - 1_500),
            until,
          ),
        );
        out[label] = {
          ms: Math.round(until - from),
          value,
          peak: peakWithHeap(group, peak()),
          leafSilenceMs: spread(heard),
          overStall: heard.filter((x) => x > STALL_MS).length,
          others: spread(
            chat
              .filter((c) => c.at < until && c.at + c.result.totalMs > from)
              .map((c) => c.result.totalMs),
          ),
        };
      }
    };
    const setPause = (label: string, eld: { maxMs: number }): void => {
      (out[label] as Record<string, unknown>).maxPauseMs = Math.round(eld.maxMs);
    };
    let outcome: Outcome = '打開時死掉';
    try {
      await run.at('別條先聊', () => sleep(9_000));
      const opening = Date.now();
      const opened = await windowOf('打開', async () => {
        const slot = await group.open(10, { thread: big.thread, limitMs: 240_000 });
        const abort = new AbortController();
        await slot.client.openEvents(big.thread, { signal: abort.signal });
        const history = await slot.client.threadHistory(big.thread);
        abort.abort();
        return { openMs: slot.openMs, history: history.kind };
      }).finally(() => {
        out.budgets = budgetsSince(group, opening);
      });
      setPause('打開', opened.eld);
      if ('error' in opened.value) {
        outcome = /日誌有|thread_log/u.test(opened.value.error) ? '被拒' : '其他錯誤';
      } else {
        outcome = '送第一句時死掉';
        const said = await windowOf('第一句', async () => {
          const at = group.slots.get(10)!;
          return brief(await runTurn(at.client, at.thread, text(10, 900, 5, 0), 240_000));
        });
        setPause('第一句', said.eld);
        outcome =
          'outcome' in said.value && said.value.outcome === 'completed' ? '都成功' : '其他錯誤';
      }
    } finally {
      stop = true;
      out.outcome = outcome;
      await Promise.race([Promise.all(chatting), sleep(10_000)]);
      problems.push(...chat.flatMap((c) => turnProblems(c.result)));
      out.problemCount = problems.length;
      problems.splice(5);
      log(outcome, out.logMiB, 'MiB 額度', out.budgets, out['打開'], out['第一句']);
    }
  });
}

/**
 * 約額度 95% 的一份。額度跟著當下的 heap 飄：被拒就降 5 個百分點再試；打開了但其實不到九成，就照那一次的額度再試一份。
 * 真正的比例是 `logMiB` 除以那一次的 `budgets`。
 */
async function nearBudget(cap: number, round: number, guess: number): Promise<void> {
  const perTurn = Number(process.env.TURN_MIB ?? '1.075');
  let budget = guess;
  let target = 0.95;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const turns = Math.max(2, Math.floor((budget * target) / perTurn));
    const out = await biglog(cap, turns, round, { target, attempt });
    const seen = (out.budgets as { budgetMiB: number }[] | undefined)?.at(-1)?.budgetMiB;
    if (seen === undefined) return;
    budget = seen;
    if (out.outcome === '被拒') target -= 0.05;
    else if (out.outcome !== '都成功' || (out.logMiB as number) / seen >= 0.9) return;
  }
}

// ── 4. 十條都有一點長 ─────────────────────────────────────

async function ten(cap: number, round: number): Promise<void> {
  const turns = Number(process.env.TURNS ?? '10');
  await once('', cap, round, async (run, out) => {
    const { group } = run;
    const slots: Record<string, unknown>[] = [];
    out.slots = slots;
    const threads = new Map<number, string>();
    let peak = peakOf(group);
    try {
      for (const slot of TEN) {
        const big = installBigLog(group.at.home, HARNESS, turns);
        const entry: Record<string, unknown> = {
          slot,
          logMiB: mib(big.bytes),
          outcome: '打開時死掉',
        };
        slots.push(entry);
        const from = Date.now();
        try {
          entry.error = await run.at(`開第 ${String(slot)} 格`, async () => {
            const at = await group.open(slot, { thread: big.thread, limitMs: 240_000 });
            return at.client.openEvents(big.thread).then(
              () => undefined,
              (error: unknown) => String((error as Error).message),
            );
          });
          if (entry.error === undefined) {
            entry.outcome = '打開了';
            threads.set(slot, big.thread);
          } else
            entry.outcome = /日誌有|thread_log/u.test(String(entry.error)) ? '被拒' : '其他錯誤';
        } finally {
          entry.budgets = budgetsSince(group, from);
          entry.heap = sampleMiB(group.samples.at(-1));
        }
      }
    } finally {
      out.openPeak = peakWithHeap(group, peak());
      log(
        '開好',
        slots.map((s) => [s.slot, s.outcome, s.budgets]),
        out.openPeak,
      );
    }
    peak = peakOf(group);
    const done = await costs(group);
    for (const slot of threads.keys()) slots[slot - 1]!.outcome = '送話時死掉';
    try {
      const said = await run.at('同時送一句', async () => {
        const rs = await say(group, (slot) => text(slot, 900, 5, 0), [...threads.keys()]);
        // 連線可能比行程的 exit 事件先斷：等一下，死掉就歸死掉。
        if (rs.some((r) => r.outcome === 'cut')) await sleep(5_000);
        return rs;
      });
      for (const r of said) {
        // 送第一句時產品先把整段歷史（連這一句）壓成摘要，主請求裡沒有腳本，假模型回的是固定短句；所以只看有沒有完成，回了什麼另記。
        slots[r.slot - 1]!.outcome = r.outcome === 'completed' ? '都成功' : '其他錯誤';
        slots[r.slot - 1]!.reply = r.reply.slice(0, 20);
        slots[r.slot - 1]!.turn = brief(r);
      }
      out.costs = await done();
    } finally {
      out.speakPeak = peakWithHeap(group, peak());
      log(
        '送完',
        slots.map((s) => [s.slot, s.outcome]),
        out.speakPeak,
        out.costs,
      );
    }
  });
}

// ── 跑 ─────────────────────────────────────────────

/** 第奇數輪照順序、偶數輪倒過來，第三輪再換起點：同一檔不會總排在同一個位置。 */
const ordered = (round: number): number[] => {
  const by = Math.floor(round / 2) * 3;
  const shifted = [...CAPS.slice(by % CAPS.length), ...CAPS.slice(0, by % CAPS.length)];
  return round % 2 === 0 ? [...CAPS].reverse() : shifted;
};

const started = now();
log('負載', readFileSync('/proc/loadavg', 'utf8').trim());
if (SCENARIO === 'heap-selfcheck') await selfcheck();
if (SCENARIO === 'heap-long') {
  // 出貨清單裡 32K 那一列（`cordis.yml` 的 90b）的窗口與輸出上限。
  Object.assign(modelRow, { contextWindow: 32_768, maxTokens: 4_096 });
  llm.answerSummary = true;
  llm.tokens = 'cjk';
}
for (let round = 1; round <= R && SCENARIO !== 'heap-selfcheck'; round += 1) {
  for (const cap of ordered(round)) {
    if (SCENARIO === 'heap-memory') await memory(cap, round);
    if (SCENARIO === 'heap-long') await long(cap, round);
    if (SCENARIO === 'heap-ten') await ten(cap, round);
    if (SCENARIO === 'heap-biglog') {
      const sizes = (process.env.SIZES ?? '10,47,93,230').split(',').map(Number);
      let budget: number | undefined;
      for (const turns of round % 2 === 0 ? sizes.reverse() : sizes) {
        const out = await biglog(cap, turns, round);
        budget = (out.budgets as { budgetMiB: number }[] | undefined)?.at(-1)?.budgetMiB ?? budget;
      }
      if (budget !== undefined && process.env.NEAR !== '0') await nearBudget(cap, round, budget);
    }
  }
}
log('完成', SCENARIO, Math.round((now() - started) / 1000), '秒');
process.exit(0);
