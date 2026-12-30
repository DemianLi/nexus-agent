/**
 * `group-node-driver.ts` 上的四項量測與量具自證。`SCENARIO` 選哪一項：
 *
 * - `selfcheck`：故意做壞，兩個檢查都要紅。
 * - `memory`：每多一條增加多少記憶體（含真的 per-thread 對照）。
 * - `fault`：關掉或弄壞第 1 格，另外 9 格怎樣。
 * - `biglog`：第 10 格開大日誌時別條停多久。
 * - `release`：放掉幾格之後記憶體還不還。
 *
 * 結果寫 `<OUT>/<SCENARIO>.json`，每做完一次就重寫一次。
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  Baseline,
  Group,
  HARNESS,
  NODE_FLAGS,
  OUT,
  capacityRow,
  llm,
  log,
  now,
  peakOf,
  read,
  runTurn,
  sleep,
  totalPss,
} from './group-node-driver.js';
import type { Reading, Subject } from './group-node-driver.js';
import { STALL_MS, maxSilence, spread, turnProblems } from './group-node.js';
import type { Script, TurnResult } from './group-node.js';
import { installBigLog, makeTemplate } from './group-node-biglog.js';

const SCENARIO = process.env.SCENARIO ?? 'selfcheck';
const R = Number(process.env.R ?? '3');
const IDLE_MS = Number(process.env.IDLE_MS ?? '30000');
const TEN = Array.from({ length: 10 }, (_, i) => i + 1);
const runs: unknown[] = [];

function flush(): void {
  writeFileSync(
    `${OUT}/${SCENARIO}.json`,
    `${JSON.stringify(
      {
        scenario: SCENARIO,
        node: process.version,
        flags: NODE_FLAGS,
        llm: { requests: llm.requests, bad: llm.bad, mixed: llm.mixed },
        runs,
      },
      null,
      1,
    )}\n`,
  );
}
function record(run: unknown): void {
  runs.push(run);
  flush();
}
const brief = (r: TurnResult): Omit<TurnResult, 'reply'> => {
  const { reply: _reply, ...rest } = r;
  return rest;
};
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
const slotsOf = (group: Group, only?: readonly number[]) =>
  [...group.slots.values()].filter((s) => only === undefined || only.includes(s.slot));
const say = (
  group: Group,
  make: (slot: number) => Script,
  only?: readonly number[],
): Promise<TurnResult[]> =>
  Promise.all(slotsOf(group, only).map((s) => runTurn(s.client, s.thread, make(s.slot))));
const threadsOf = (group: Group): Map<number, string> =>
  new Map(slotsOf(group).map((s) => [s.slot, s.thread]));
const latency = (rs: readonly TurnResult[]) => ({
  first: spread(rs.flatMap((r) => (r.firstMs === null ? [] : [r.firstMs]))),
  total: spread(rs.map((r) => r.totalMs)),
});

// ── 自證 ─────────────────────────────────────────────

async function selfcheck(): Promise<void> {
  const group = await Group.start('selfcheck');
  try {
    for (const slot of [1, 2, 3]) await group.open(slot);
    const good = await say(group, (slot) => tools(slot, 1));
    const clean = good.flatMap(turnProblems);
    llm.collideAs = 1;
    const collided = (await say(group, (slot) => text(slot, 2))).flatMap(turnProblems);
    llm.collideAs = undefined;
    const pids = group.compositionPids();
    const evidence = {
      node: group.node.pid,
      compositions: pids,
      distinct: new Set(pids).size,
      leaseHolders: group.logHolders(),
      audit: group.audit(threadsOf(group)),
      kernel: readFileSync(group.logFile, 'utf8')
        .split('\n')
        .filter((l) =>
          /葉子 \d+ 連上橋|葉子握手成功|內核：skills Loading → Active|begin，世代/u.test(l),
        ),
    };
    const quiet = slotsOf(group).map((s) => maxSilence(s.heard, now()));
    await group.tell({ op: 'eld-start' });
    await sleep(500);
    const from = now();
    const blocked = group.tell({ op: 'block', ms: 16_000 });
    await sleep(100);
    const waited = say(group, (slot) => text(slot, 3));
    await blocked;
    const until = now();
    const eld = await group.tell({ op: 'eld-read' });
    await sleep(200);
    const silent = slotsOf(group).map((s) =>
      maxSilence(
        s.heard.filter((at) => at > from - 2_000),
        until,
      ),
    );
    const turns = await waited;
    record({
      clean,
      collided,
      evidence,
      quietMs: quiet,
      block16s: {
        eld,
        silentMs: silent,
        overStall: silent.every((ms) => ms > STALL_MS),
        turns: turns.map(brief),
      },
      red: {
        cleanIsGreen: clean.length === 0,
        mixCaught: collided.length === 2 && collided.every((p) => p.includes('混到')),
        stallCaught:
          silent.every((ms) => ms > STALL_MS) && (eld as { maxMs: number }).maxMs > 15_900,
      },
    });
    log('自證', (runs[0] as { red: unknown }).red);
  } finally {
    await group.stop();
  }
}

// ── 1. 記憶體 ─────────────────────────────────────────────

interface Stage {
  readonly stage: string;
  readonly peak: Reading | undefined;
  readonly idle: Reading;
  readonly heapUsed?: number;
}

async function settle(
  subject: Subject,
  stage: string,
  peak: () => Reading | undefined,
  heap?: () => Promise<number>,
): Promise<Stage> {
  const high = peak();
  await sleep(IDLE_MS);
  const idle = read(subject);
  const stats = heap === undefined ? undefined : await heap();
  log(
    stage,
    '最高',
    Math.round(totalPss(high!) / 1024),
    '閒置',
    Math.round(totalPss(idle) / 1024),
    'MiB',
  );
  return { stage, peak: high, idle, ...(stats !== undefined && { heapUsed: stats }) };
}

const heapOf =
  (group: Group, op = 'stats') =>
  async (): Promise<number> =>
    ((await group.tell({ op })) as { heapUsed: number }).heapUsed;

async function memory(arm: 'group' | 'per-thread', k: number, round: number): Promise<void> {
  const tag = `memory-${arm}-${String(k)}-${String(round)}`;
  log('──', tag);
  const slots = TEN.slice(0, k);
  const stages: Stage[] = [];
  const problems: string[] = [];
  const opens: number[] = [];
  let filledMs: number | undefined;
  let firstSlotMs: number | undefined;
  let subject: Subject & { stop(): Promise<void> };
  let turnAll: (make: (slot: number) => Script) => Promise<TurnResult[]>;
  let heap: (() => Promise<number>) | undefined;
  let group: Group | undefined;
  let peak: () => Reading | undefined;
  if (arm === 'group') {
    group = await Group.start(tag);
    const g = group;
    subject = g;
    heap = heapOf(g);
    peak = peakOf(g);
    for (const slot of slots) {
      opens.push((await g.open(slot)).openMs);
      if (slot === 1) firstSlotMs = now() - g.spawnedAt;
    }
    filledMs = now() - g.spawnedAt;
    turnAll = (make) => say(g, make);
  } else {
    const baseline = await Baseline.start(tag);
    subject = baseline;
    peak = peakOf(baseline);
    const threads = slots.map(() => randomUUID());
    for (const thread of threads) opens.push(await baseline.open(thread));
    turnAll = (make) =>
      Promise.all(threads.map((thread, i) => runTurn(baseline.client, thread, make(i + 1))));
  }
  try {
    stages.push(await settle(subject, '剛開好', peak, heap));
    peak = peakOf(subject);
    const first = await turnAll((slot) => text(slot, 1));
    problems.push(...first.flatMap(turnProblems));
    stages.push(await settle(subject, '聊 1 輪', peak, heap));
    peak = peakOf(subject);
    for (let turn = 2; turn <= 20; turn += 1) {
      problems.push(...(await turnAll((slot) => tools(slot, turn))).flatMap(turnProblems));
    }
    stages.push(await settle(subject, '聊 20 輪', peak, heap));
    // 另外多記的一欄：叫過 GC 之後。排在最後，不影響前面的讀數。
    let afterGc: { heapUsed: number; reading: Reading } | undefined;
    if (group !== undefined) {
      const heapUsed = await heapOf(group, 'gc')();
      await sleep(2_000);
      afterGc = { heapUsed, reading: read(group) };
    }
    const same = await turnAll((slot) => text(slot, 21));
    problems.push(...same.flatMap(turnProblems));
    record({
      arm,
      k,
      round,
      pids: { nodes: subject.nodePids(), compositions: subject.compositionPids() },
      openMs: opens,
      ...(firstSlotMs !== undefined && { firstSlotMs, filledMs }),
      stages,
      afterGc,
      latencyFirstTurn: latency(first),
      latencyTurn21: latency(same),
      raw: { first: first.map(brief), same: same.map(brief) },
      problems,
      ...(group !== undefined && {
        lease: group.logHolders(),
        audit: group.audit(threadsOf(group)),
        stats: await group.tell({ op: 'stats' }),
      }),
    });
    if (problems.length > 0) log('問題', problems);
  } finally {
    await subject.stop();
  }
}

// ── 2. 弄壞一格 ─────────────────────────────────────────────

const FAULT_ROWS = (dir: string, hang: boolean): string => `- insert:
    - id: group-node-fault
      name: './${relative(dir, join(HARNESS, 'lib/measure/group-node-fault.fixture.js'))}'
      config:
        hangOnDispose: ${String(hang)}
`;

type Fault = 'none' | 'close' | 'close-last' | 'kill' | 'kill-busy' | 'hang' | 'block';

async function fault(kind: Fault, round: number): Promise<void> {
  const tag = `fault-${kind}-${String(round)}`;
  const group = await Group.start(tag);
  const target = kind === 'close-last' ? 10 : 1;
  const others = TEN.filter((slot) => slot !== target);
  try {
    for (const slot of TEN) {
      const rows =
        slot === 1 && (kind === 'hang' || kind === 'block')
          ? FAULT_ROWS(group.at.dir, kind === 'hang')
          : undefined;
      await group.open(slot, rows === undefined ? {} : { rows });
    }
    const threads = threadsOf(group);
    const warm = (await say(group, (slot) => tools(slot, 1))).flatMap(turnProblems);
    await group.tell({ op: 'eld-start' });
    const from = now();
    // 60 塊、每塊隔 100 毫秒：字慢慢吐約 6 秒。
    const running = say(group, (slot) => text(slot, 2, 60, 100), others);
    await sleep(1_500);
    const at = slotsOf(group, [target])[0]!;
    let detail: unknown;
    let busy: Promise<TurnResult> | undefined;
    const struck = now();
    if (kind === 'close' || kind === 'close-last' || kind === 'hang')
      detail = await group.close(target);
    if (kind === 'kill-busy') {
      busy = runTurn(at.client, at.thread, text(target, 2, 60, 100), 20_000);
      await sleep(1_500);
    }
    if (kind === 'kill' || kind === 'kill-busy') {
      at.composition.kill('SIGKILL');
      detail = { exit: await at.compositionExit };
      if (kind === 'kill') detail = { ...(detail as object), closed: await at.closed };
    }
    if (kind === 'block')
      busy = runTurn(
        at.client,
        at.thread,
        { ...text(target, 2), mode: 'block', blockMs: 20_000 },
        60_000,
      );
    const actionMs = now() - struck;
    const during = await running;
    const own = await busy;
    const end = now();
    const eld = group.exited === undefined ? await group.tell({ op: 'eld-read' }) : undefined;
    const silence = slotsOf(group, others).map((s) =>
      maxSilence(
        s.heard.filter((t) => t > from - 1_500),
        end,
      ),
    );
    if (kind === 'kill-busy') detail = { ...(detail as object), closed: await at.closed };
    const after = await say(group, (slot) => tools(slot, 3), others);
    const audit = group.audit(threads);
    const problems = [
      ...warm,
      ...during.flatMap(turnProblems),
      ...after.flatMap(turnProblems),
      ...audit.problems,
      ...llm.mixed,
    ];
    record({
      kind,
      round,
      target,
      actionMs,
      detail,
      nodeAlive: group.exited === undefined,
      during: {
        ok: during.filter((r) => turnProblems(r).length === 0).length,
        total: spread(during.map((r) => r.totalMs)),
        gap: spread(during.map((r) => r.maxGapMs)),
      },
      own: own === undefined ? undefined : brief(own),
      after: {
        ok: after.filter((r) => turnProblems(r).length === 0).length,
        total: spread(after.map((r) => r.totalMs)),
      },
      eld,
      leafSilenceMs: spread(silence),
      overStall: silence.filter((ms) => ms > STALL_MS).length,
      audit: { files: audit.files, logs: audit.logs },
      problems,
    });
    log(
      tag,
      '進行中',
      during.length,
      '對',
      during.filter((r) => turnProblems(r).length === 0).length,
      '之後對',
      after.filter((r) => turnProblems(r).length === 0).length,
      '最久',
      spread(during.map((r) => r.totalMs)),
      problems.slice(0, 3),
    );
  } finally {
    await group.stop();
  }
}

/** 全域派送器的還原順序：關掉中間幾格之後，別格還連不連得到模型。 */
async function closeOrder(order: readonly number[], round: number): Promise<void> {
  const group = await Group.start(`order-${order.join('-')}-${String(round)}`);
  try {
    for (const slot of TEN) await group.open(slot);
    const steps: unknown[] = [];
    for (const slot of order) {
      const closed = await group.close(slot);
      const after = group.exited === undefined ? await say(group, (s) => text(s, slot + 100)) : [];
      const ok = after.filter((r) => turnProblems(r).length === 0).length;
      steps.push({
        closed: slot,
        closeMs: closed.ms,
        left: after.length,
        ok,
        sample: after.flatMap(turnProblems).slice(0, 2),
        first: spread(after.map((r) => r.totalMs)),
      });
      log('關', slot, '剩', after.length, '成功', ok);
      if (ok < after.length) break;
    }
    record({
      kind: 'order',
      order,
      round,
      nodeAlive: group.exited === undefined,
      steps,
      logTail: readFileSync(group.logFile, 'utf8')
        .split('\n')
        .filter((l) => /TRANSPORT|destroyed|closed|致命/u.test(l))
        .slice(-5),
    });
  } finally {
    await group.stop();
  }
}

// ── 3. 大日誌 ─────────────────────────────────────────────

async function biglog(
  turns: number,
  busy: boolean,
  budgetMiB: number | undefined,
  round: number,
): Promise<void> {
  const tag = `biglog-${String(turns)}-${busy ? 'busy' : 'idle'}-${String(budgetMiB ?? 'auto')}-${String(round)}`;
  const group = await Group.start(
    tag,
    capacityRow(budgetMiB === undefined ? '' : `    sessionLogBudgetMiB: ${String(budgetMiB)}\n`),
  );
  try {
    const big = installBigLog(group.at.home, HARNESS, turns);
    const nine = TEN.slice(0, 9);
    for (const slot of nine) await group.open(slot);
    const problems = (await say(group, (slot) => tools(slot, 1))).flatMap(turnProblems);
    let stop = false;
    const chat: { at: number; result: TurnResult }[] = [];
    const chatting = busy
      ? nine.map(async (slot, i) => {
          await sleep(i * 300);
          const at = slotsOf(group, [slot])[0]!;
          for (let turn = 2; !stop; turn += 1) {
            const t0 = now();
            chat.push({
              at: t0,
              result: await runTurn(at.client, at.thread, text(slot, turn, 5, 0)),
            });
            await sleep(Math.max(0, 3_000 - (now() - t0)));
          }
        })
      : [];
    await sleep(busy ? 9_000 : 1_500);
    const windowOf = async <T>(label: string, action: () => Promise<T>) => {
      await group.tell({ op: 'eld-start' });
      const from = now();
      const peak = peakOf(group);
      const value = await action().catch((error: unknown) => ({
        error: String((error as Error).message).slice(0, 300),
      }));
      const ms = now() - from;
      const eld =
        group.exited === undefined ? await group.tell({ op: 'eld-read' }, 120_000) : undefined;
      const until = now();
      await sleep(1_200);
      const silence = slotsOf(group, nine).map((s) =>
        maxSilence(
          s.heard.filter((t) => t > from - 1_500),
          until,
        ),
      );
      const comp = slotsOf(group, nine).map((s) =>
        maxSilence(
          s.compositionHeard.filter((t) => t > from - 1_500),
          until,
        ),
      );
      return {
        label,
        from,
        until,
        ms,
        value,
        eld,
        leafSilenceMs: spread(silence),
        overStall: silence.filter((x) => x > STALL_MS).length,
        compositionSilenceMs: spread(comp),
        peakMiB: Math.round(totalPss(peak()!) / 1024),
        nodeAlive: group.exited === undefined,
      };
    };
    const opened = await windowOf('打開', async () => {
      const slot = await group.open(10, { thread: big.thread, limitMs: 240_000 });
      const abort = new AbortController();
      await slot.client.openEvents(big.thread, { signal: abort.signal });
      const history = await slot.client.threadHistory(big.thread);
      abort.abort();
      return { openMs: slot.openMs, history: history.kind };
    });
    const isOpen = 'openMs' in opened.value;
    const sentence =
      isOpen && group.exited === undefined
        ? await windowOf('第一句', async () => {
            const at = slotsOf(group, [10])[0]!;
            const result = brief(await runTurn(at.client, at.thread, text(10, 900, 5, 0), 120_000));
            return result;
          })
        : undefined;
    stop = true;
    await Promise.all(chatting);
    const inside = (w: { from: number; until: number } | undefined) =>
      w === undefined
        ? null
        : spread(
            chat
              .filter((c) => c.at < w.until && c.at + c.result.totalMs > w.from)
              .map((c) => c.result.totalMs),
          );
    const before = spread(
      chat.filter((c) => c.at + c.result.totalMs < opened.from).map((c) => c.result.totalMs),
    );
    const after =
      group.exited === undefined ? await say(group, (slot) => tools(slot, 950), nine) : [];
    problems.push(...chat.flatMap((c) => turnProblems(c.result)), ...after.flatMap(turnProblems));
    record({
      turns,
      logMiB: Math.round((big.bytes / 1048576) * 10) / 10,
      events: big.events,
      busy,
      budgetMiB: budgetMiB ?? 'auto',
      round,
      opened,
      sentence,
      chat: { before, open: inside(opened), sentence: inside(sentence) },
      afterOk:
        after.length === 0 ? 'Node 不在' : after.filter((r) => turnProblems(r).length === 0).length,
      nodeAlive: group.exited === undefined,
      exited: group.exited,
      problems: problems.slice(0, 10),
      problemCount: problems.length,
    });
    log(
      tag,
      `${String(Math.round(big.bytes / 1048576))} MiB`,
      '打開',
      Math.round(opened.ms),
      opened.value,
      'eld',
      opened.eld,
      '沉默',
      opened.leafSilenceMs,
      '第一句',
      sentence?.value ?? null,
      sentence?.eld ?? null,
      problems.slice(0, 2),
    );
  } finally {
    await group.stop();
  }
}

/** 額度是每個 `runServe` 自己一本：同一個 Node 裡 `n` 格各開一份 `turns` 輪的。 */
async function biglogMany(turns: number, n: number, round: number): Promise<void> {
  const group = await Group.start(`biglog-many-${String(turns)}x${String(n)}-${String(round)}`);
  const steps: unknown[] = [];
  try {
    await group.open(1);
    for (let i = 0; i < n && group.exited === undefined; i += 1) {
      const big = installBigLog(group.at.home, HARNESS, turns);
      const t0 = now();
      const outcome = await group
        .open(2 + i, { thread: big.thread, limitMs: 240_000 })
        .then(async (slot) => {
          await slot.client.openEvents(big.thread);
          return '開了';
        })
        .catch((error: unknown) => String((error as Error).message).slice(0, 200));
      steps.push({
        i: i + 1,
        logMiB: Math.round(big.bytes / 1048576),
        ms: Math.round(now() - t0),
        outcome,
        nodeAlive: group.exited === undefined,
        ...(group.exited === undefined && { rssMiB: Math.round(read(group).node.rss / 1024) }),
      });
      log('一起開', steps.at(-1));
    }
    const spoken =
      process.env.SPEAK === '1' && group.exited === undefined
        ? await Promise.all(
            slotsOf(group).map((at) =>
              runTurn(at.client, at.thread, text(at.slot, 900, 5, 0), 180_000),
            ),
          )
        : undefined;
    record({
      kind: 'many',
      turns,
      n,
      round,
      steps,
      spoken: spoken?.map(brief),
      exited: group.exited,
    });
    log('一起送', spoken?.map((r) => [r.slot, r.outcome, r.totalMs]) ?? null, group.exited ?? null);
  } finally {
    await group.stop();
  }
}

// ── 4. 放掉之後 ─────────────────────────────────────────────

async function release(round: number): Promise<void> {
  const group = await Group.start(`release-${String(round)}`);
  const points: unknown[] = [];
  const problems: string[] = [];
  const point = async (label: string): Promise<void> => {
    const reading = read(group);
    const stats = await group.tell({ op: 'stats' });
    points.push({ label, reading, stats });
    log(
      label,
      Math.round(totalPss(reading) / 1024),
      'MiB heap',
      Math.round((stats as { heapUsed: number }).heapUsed / 1048576),
    );
  };
  const chat = async (only: readonly number[], from: number): Promise<void> => {
    for (let turn = from; turn < from + 20; turn += 1) {
      problems.push(...(await say(group, (slot) => tools(slot, turn), only)).flatMap(turnProblems));
    }
  };
  const readTwice = async (label: string): Promise<void> => {
    await sleep(30_000);
    await point(`${label}，30 秒`);
    await sleep(90_000);
    await point(`${label}，120 秒`);
  };
  try {
    for (const slot of TEN) await group.open(slot);
    await chat(TEN, 1);
    await readTwice('第 0 次開滿 10 格');
    for (let cycle = 1; cycle <= 3; cycle += 1) {
      for (const [target, batch] of [
        [1, [2]],
        [5, [3, 4, 5, 6]],
        [9, [7, 8, 9, 10]],
      ] as const) {
        for (const slot of batch) {
          const closed = await group.close(slot);
          if (!closed.settled || closed.failure !== undefined)
            problems.push(`收 ${String(slot)}：${JSON.stringify(closed)}`);
        }
        await readTwice(`第 ${String(cycle)} 次放掉 ${String(target)} 格`);
      }
      await group.tell({ op: 'gc' });
      await sleep(2_000);
      await point(`第 ${String(cycle)} 次放掉 9 格，叫過 GC`);
      const again = TEN.slice(1);
      for (const slot of again) await group.open(slot);
      await chat(again, cycle * 100);
      await readTwice(`第 ${String(cycle)} 次重新開滿`);
    }
    record({ round, points, problems });
  } catch (error) {
    record({ round, points, problems, error: String((error as Error).stack).slice(0, 1_000) });
    log('錯', String((error as Error).stack));
  } finally {
    await group.stop();
  }
}

// ── 跑 ─────────────────────────────────────────────

const started = performance.now();
if (SCENARIO === 'selfcheck') await selfcheck();
if (SCENARIO === 'memory') {
  const arms = [
    ['group', 1],
    ['group', 10],
    ['per-thread', 1],
    ['group', 2],
    ['per-thread', 5],
    ['group', 5],
  ] as const;
  for (let round = 1; round <= R; round += 1) {
    // 每一輪換起點、隔輪倒著走，同一臂不會總排在同一個位置。
    const shifted = [...arms.slice(round - 1), ...arms.slice(0, round - 1)];
    for (const [arm, k] of round % 2 === 0 ? shifted.reverse() : shifted) {
      const wanted = process.env.ARMS?.split(',');
      if (wanted === undefined || wanted.includes(`${arm}-${String(k)}`))
        await memory(arm, k, round);
    }
  }
}
if (SCENARIO === 'fault') {
  const kinds: Fault[] = (process.env.KINDS?.split(',') as Fault[] | undefined) ?? [
    'none',
    'close',
    'kill',
    'hang',
    'block',
    'close-last',
    'kill-busy',
  ];
  for (let round = 1; round <= R; round += 1) {
    for (const kind of round % 2 === 0 ? [...kinds].reverse() : kinds) {
      await fault(kind, round).catch((error: unknown) => {
        log('錯', kind, String((error as Error).stack));
        record({ kind, round, error: String((error as Error).message) });
      });
    }
  }
}
if (SCENARIO === 'order') {
  for (let round = 1; round <= R; round += 1) {
    await closeOrder([1, 2, 3, 4, 5, 6, 7, 8, 9], round);
    await closeOrder([10, 9, 8, 7, 6, 5, 4, 3, 2], round);
    await closeOrder([5, 4, 6], round);
  }
}
if (SCENARIO === 'template') await makeTemplate();
if (SCENARIO === 'biglog') {
  if (!existsSync(process.env.TEMPLATE ?? '')) throw new Error('先跑 SCENARIO=template');
  log('範本', statSync(process.env.TEMPLATE!).size);
  const sizes = (process.env.SIZES ?? '10,47,93,230').split(',').map(Number);
  const budget = process.env.BUDGET === undefined ? undefined : Number(process.env.BUDGET);
  for (let round = 1; round <= R; round += 1) {
    for (const turns of round % 2 === 0 ? [...sizes].reverse() : sizes) {
      for (const busy of [false, true]) {
        await biglog(turns, busy, budget, round).catch((error: unknown) => {
          log('錯', turns, String((error as Error).stack));
          record({ turns, busy, round, error: String((error as Error).message) });
        });
      }
    }
  }
}
if (SCENARIO === 'many') {
  for (let round = 1; round <= R; round += 1)
    await biglogMany(Number(process.env.TURNS ?? '93'), Number(process.env.N ?? '5'), round);
}
// 不繞過的話，放到第三格起剩下的都連不到模型（`order` 那一項），就量不下去了。
if (SCENARIO === 'release') process.env.GN_DISPATCHER = 'shared';
if (SCENARIO === 'release') for (let round = 1; round <= R; round += 1) await release(round);
flush();
log('完成', SCENARIO, Math.round((performance.now() - started) / 1000), '秒');
process.exit(0);
