/**
 * 隨機產生的 root 日誌：每一題隨機挑一種跑法，標籤、更正、評分、壓縮、目標續行與重啟隨機插在中間。種子固定，紅了重跑得出同一份。
 */

import { buildForkSeed, interruptedTurnClosers } from '@nexus/core';
import type { SessionEvent } from '@nexus/core';

import { LogScript, T0 } from './turn-stats.fixture.js';

/** 固定種子的亂數（mulberry32）。 */
export function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const WORDS = ['採購', '差勤', '報帳', '公文', '請假', 'VPN', '會議室', '印表機', '合約', '預算'];
const TOPICS = ['policy', 'procedure', 'it-support', 'document', 'other'];

export type Random = () => number;

const pick = <T>(random: Random, from: readonly T[]): T =>
  from[Math.floor(random() * from.length)]!;
const upTo = (random: Random, max: number): number => Math.floor(random() * max);

const sentence = (random: Random): string =>
  Array.from({ length: 1 + upTo(random, 4) }, () => pick(random, WORDS)).join('的');

/** 一輪裡的工作：幾次模型呼叫，各自可能叫幾個同時跑的工具。工具 id 刻意常常重複。 */
function work(script: LogScript, random: Random, ids: string[]): void {
  for (let step = 1 + upTo(random, 3); step > 0; step -= 1) {
    ids.push(script.reply(random() < 0.2 ? '' : sentence(random), upTo(random, 9)));
    const calls = Array.from({ length: upTo(random, 3) }, (_, at) => `call-${String(at)}`);
    for (const callId of calls) {
      script.add('tool/call', { callId, name: 'read_file', arguments: '{}' });
      script.wait(upTo(random, 4));
    }
    for (const callId of random() < 0.5 ? calls : calls.reverse()) {
      script.wait(upTo(random, 6)).add('tool/result', { callId, isError: false });
    }
    script.wait(upTo(random, 3));
  }
}

function pause(script: LogScript, random: Random): void {
  script.add('tool/call', { callId: 'call-0', name: 'write_file', arguments: '{}' });
  script.wait(upTo(random, 5)).add('interrupt/raised', { interruptId: 'i' });
  script.wait(upTo(random, 5)).end();
}

/** 行程死在一輪中間、之後續接：補結寫回，再接 `session/end-seed`。 */
function restart(script: LogScript): void {
  script.events.push(...interruptedTurnClosers(script.events));
  script.wait(50).add('session/end-seed');
}

const ENDINGS = [
  'completed',
  'completed',
  'completed',
  'max-tokens',
  'failed',
  'blocked',
  'aborted',
  'crashed',
  'approved',
  'approved-after-restart',
  'abandoned-approval',
] as const;

/**
 * 往一份日誌接 `turns` 題。
 *
 * @param open - 最後一題停在哪：`running` 是沒有收尾，`waiting` 是停著等人。
 */
export function extendLog(
  script: LogScript,
  random: Random,
  turns: number,
  open?: 'running' | 'waiting',
): void {
  for (let index = 0; index < turns; index += 1) {
    script.wait(1 + upTo(random, 40_000_000));
    const ids: string[] = [];
    const seq = script.ask(sentence(random));
    script.wait(upTo(random, 3));
    if (random() < 0.9) work(script, random, ids);
    if (open !== undefined && index === turns - 1) {
      if (open === 'waiting') pause(script, random);
      else script.add('model/start');
      return;
    }
    const ending = pick(random, ENDINGS);
    switch (ending) {
      case 'completed':
        script.end();
        break;
      case 'failed':
        script.add('model/start');
        script.wait(3).add('turn/failed', { message: '壞了' });
        break;
      case 'aborted':
        script.add('model/start');
        script.wait(4);
        // 講到一半被停下來的那則不能評，不放進 `ids`。
        script.say(sentence(random), { interrupted: true });
        script.end('aborted');
        break;
      case 'crashed':
        script.add('model/start');
        script.wait(2).add('tool/call', { callId: 'x', name: 'grep', arguments: '{}' });
        restart(script);
        break;
      case 'approved':
      case 'approved-after-restart':
        pause(script, random);
        if (ending === 'approved-after-restart') restart(script);
        script.wait(1 + upTo(random, 500_000)).resume();
        script.add('tool/call', { callId: 'call-0', name: 'write_file', arguments: '{}' });
        script.wait(upTo(random, 7)).add('tool/result', { callId: 'call-0', isError: false });
        work(script, random, ids);
        script.end();
        break;
      case 'abandoned-approval':
        pause(script, random);
        break;
      default:
        script.end(ending);
    }
    if (random() < 0.6) {
      const topics = [...new Set([pick(random, TOPICS), pick(random, TOPICS)])];
      script.label(seq, topics, pick(random, ['answered', 'partial', 'unanswered']));
    }
    if (random() < 0.15) script.label(seq, ['data'], 'partial', 'turn/label-correction');
    if (random() < 0.3 && ids.length > 0) {
      const target = pick(random, ids);
      script.rate(target, pick(random, ['positive', 'negative']));
      if (random() < 0.3) script.add('feedback/message-delete', { messageId: target });
    }
    if (random() < 0.2) script.add('compaction/summary', { cutoff: 1 });
    if (random() < 0.15 && ending !== 'abandoned-approval') {
      script.add('turn/start', { kind: 'goal', text: '繼續', goalId: 'g', revision: 1, round: 1 });
      script.reply('目標續行的回覆');
      script.end();
    }
  }
}

/** 從一份日誌某一題正常收尾的地方分叉；沒有可以分的回 `undefined`。 */
export function forkOf(
  events: readonly SessionEvent[],
  random: Random,
  prefix: string,
): LogScript | undefined {
  const cuts = events.filter(
    (event, at) =>
      event.type === 'turn/end' &&
      events.slice(0, at).findLast((e) => e.type === 'turn/start' || e.type === 'interrupt/raised')
        ?.type === 'turn/start',
  );
  if (cuts.length === 0) return undefined;
  const cut = pick(random, cuts);
  return new LogScript(buildForkSeed(events, cut.seq), Math.max(T0, cut.time), prefix);
}
