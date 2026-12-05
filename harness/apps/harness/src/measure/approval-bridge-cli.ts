/**
 * 量組合模式的核准判斷（#2572 Q2a）：同一條鏈在這個行程判與經橋問組合行程各多久、組合行程的 RSS，
 * 以及一對跑一輪（20 次工具呼叫）的時間。不進 CI。
 *
 * ```bash
 * cargo build --offline --locked --release -p nexus-host --bin nexus-composition \
 *   --manifest-path harness/native/sandbox-spawner/Cargo.toml
 * TSX_TSCONFIG_PATH=$PWD/tsconfig.runtime.json \
 * NEXUS_COMPOSITION_BIN=$PWD/harness/native/sandbox-spawner/target/release/nexus-composition \
 *   pnpm --filter @nexus/harness exec node --import tsx src/measure/approval-bridge-cli.ts
 * ```
 *
 * @module
 */

import { execFileSync } from 'node:child_process';

import { gateRulesListener, localApprovalJudge, type ApprovalJudge } from '@nexus/core';
import type { ToolGateRuleSet } from '@nexus/tools';

import { createCompositionApprovalJudge } from '../composition-approval.js';
import { createSessionLogLink } from '../composition-session-store.js';
import { foldTurn } from '../fixtures.js';
import { Composition, joinAsLeaf } from '../kernel-composition-testkit.js';
import { startPaired } from '../kernel-paired.testkit.js';
import { kernelTreeDocument } from '../kernel-tree.js';

const CALLS = 20_000;
const TOOLS = 100;
const TURNS = 10;
const CALLS_PER_TURN = 20;

const SETS: readonly ToolGateRuleSet[] = [
  {
    rules: Array.from({ length: TOOLS }, (_, index) => ({
      match: { kind: 'names', names: [`mcp__server__t${index}`] },
      decision: 'ask',
      reason: ['要讓人看過'],
    })),
  },
  {
    rules: [{ match: { kind: 'names', names: ['submit_record'] }, decision: 'ask', reason: ['x'] }],
  },
];

const at = (sorted: readonly number[], share: number): number =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]!;

function summary(samples: number[]): string {
  samples.sort((a, b) => a - b);
  return `p50 ${at(samples, 0.5).toFixed(1)} µs、p99 ${at(samples, 0.99).toFixed(1)} µs`;
}

async function time(judge: ApprovalJudge, name: string): Promise<number[]> {
  const around = {
    channel: { kind: 'human' } as const,
    humanUnavailable: () => false,
    policy: () => 'ask' as const,
  };
  const exec = { name, args: {}, callId: 'c' };
  for (let i = 0; i < 1000; i += 1) await judge(exec, around);
  const samples: number[] = [];
  for (let i = 0; i < CALLS; i += 1) {
    const from = process.hrtime.bigint();
    await judge(exec, around);
    samples.push(Number(process.hrtime.bigint() - from) / 1000);
  }
  return samples;
}

function rssKiB(composition: Composition): number {
  const rows = execFileSync('ps', ['-axo', 'rss=,command='], { encoding: 'utf8' }).split('\n');
  const mine = rows.find(
    (row) => row.includes('nexus-composition') && row.includes(composition.pairSocket),
  );
  if (mine === undefined) throw new Error('ps 找不到組合行程');
  return Number.parseInt(mine.trim(), 10);
}

async function perCall(): Promise<void> {
  const composition = await Composition.start(kernelTreeDocument(), { externalLeaf: true });
  const client = await joinAsLeaf(composition);
  const link = createSessionLogLink();
  link.connect(client);
  const listeners = SETS.map((set) => ({
    value: gateRulesListener(set, () => undefined),
    origin: { name: 'measure', id: 'measure' } as never,
  }));
  const local = localApprovalJudge(listeners);
  const remote = createCompositionApprovalJudge(link, console.error)(listeners, () => undefined);

  const before = rssKiB(composition);
  for (const name of ['ls', `mcp__server__t${TOOLS - 1}`]) {
    console.log(`${name}｜這個行程判：${summary(await time(local, name))}`);
    console.log(`${name}｜經橋問：    ${summary(await time(remote, name))}`);
  }
  console.log(`組合行程 RSS：送鏈之前 ${before} KiB、問完 ${rssKiB(composition)} KiB`);
  client.close();
  await composition.stop();
}

async function perTurn(): Promise<void> {
  const turn = [
    {
      content: '看一下。',
      toolCalls: Array.from({ length: CALLS_PER_TURN }, (_, index) => ({
        name: 'ls',
        id: `call-${index}`,
        args: { path: '/' },
      })),
    },
    { content: '收工。' },
  ];
  const paired = await startPaired({
    turns: Array.from({ length: TURNS + 1 }, () => turn).flat(),
    extraRows: '- id: submit-record\n  disabled: false\n',
    serveArgs: ['--agent-loop', 'native'],
  });
  const events = await paired.client.openEvents(paired.thread);
  const samples: number[] = [];
  for (let i = 0; i <= TURNS; i += 1) {
    const from = performance.now();
    await paired.client.runStart(paired.thread, `第 ${i} 輪`);
    await foldTurn(events);
    if (i > 0) samples.push(performance.now() - from);
  }
  samples.sort((a, b) => a - b);
  console.log(
    `一輪（${CALLS_PER_TURN} 次 ls、${TURNS} 輪）：中位 ${at(samples, 0.5).toFixed(0)} ms、` +
      `最短 ${samples[0]!.toFixed(0)} ms、最長 ${samples.at(-1)!.toFixed(0)} ms；` +
      `組合行程收到鏈：${String(paired.compositionLog().includes('收到核准閘門鏈'))}`,
  );
  await events.return?.(undefined);
  await paired.close();
}

await perCall();
await perTurn();
