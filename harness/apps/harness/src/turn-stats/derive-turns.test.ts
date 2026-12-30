import { describe, expect, it } from 'vitest';

import { labelableTurns } from '../turn-labels/turn-label-llm.js';
import { deriveTurns } from './derive-turns.js';
import { extendLog, seededRandom } from './random-logs.fixture.js';
import { LogScript, T0 } from './turn-stats.fixture.js';

const outcomes = (script: LogScript) => deriveTurns(script.events).map((turn) => turn.outcome);
const waits = (script: LogScript) => deriveTurns(script.events).map((turn) => turn.waitMs);

describe('跟貼標籤用同一套切法', () => {
  it('隨機日誌：收尾了的每一題，題號、時刻、提問跟 labelableTurns 相同，跑完的連回答也相同', () => {
    let compared = 0;
    for (let seed = 0; seed < 200; seed += 1) {
      const script = new LogScript();
      extendLog(script, seededRandom(seed), 8);
      const mine = new Map(deriveTurns(script.events).map((turn) => [turn.turnSeq, turn]));
      for (const turn of labelableTurns(script.events)) {
        const row = mine.get(turn.turnSeq);
        expect(row).toMatchObject({ askedAt: turn.time, question: turn.question });
        if (row?.outcome === 'completed') expect(row.answer).toBe(turn.answer);
        compared += 1;
      }
      // 那一支不列還沒收尾的；其餘一題不差。
      const closed = [...mine.values()].filter(
        ({ outcome }) => outcome !== 'waiting' && outcome !== 'unclosed',
      );
      expect(labelableTurns(script.events).map((turn) => turn.turnSeq)).toEqual(
        closed.map((turn) => turn.turnSeq),
      );
    }
    expect(compared).toBeGreaterThan(1000);
  });
});

describe('結果', () => {
  it.each([
    [undefined, 'completed'],
    ['max-tokens', 'completed'],
    ['max-turns', 'completed'],
    ['blocked', 'failed'],
    ['aborted', 'interrupted'],
    ['interrupted', 'interrupted'],
  ])('turn/end 的 reason 是 %s：%s', (reason, outcome) => {
    const script = new LogScript();
    script.ask('問');
    script.end(reason);
    expect(outcomes(script)).toEqual([outcome]);
  });

  it('turn/failed 是失敗，寫出來的半段回答照收', () => {
    const script = new LogScript();
    script.ask('問');
    script.reply('寫到一半');
    script.add('turn/failed', { message: '壞了' });
    expect(deriveTurns(script.events)).toMatchObject([{ outcome: 'failed', answer: '寫到一半' }]);
  });

  it('停在核准點：等著、核准跑完是完成、直接送下一題是中斷', () => {
    const script = new LogScript();
    script.ask('一');
    script.add('interrupt/raised', { interruptId: 'i' });
    script.end();
    expect(outcomes(script)).toEqual(['waiting']);
    const approved = new LogScript(script.events);
    approved.add('session/end-seed');
    expect(outcomes(approved)).toEqual(['waiting']);
    approved.resume();
    expect(outcomes(approved)).toEqual(['unclosed']);
    approved.end();
    expect(outcomes(approved)).toEqual(['completed']);
    const skipped = new LogScript(script.events);
    skipped.answered('二', '答');
    expect(outcomes(skipped)).toEqual(['interrupted', 'completed']);
  });

  it('停著等人時按停止是中斷', () => {
    const script = new LogScript();
    script.ask('一');
    script.add('interrupt/raised', { interruptId: 'i' });
    script.end();
    script.resume();
    script.end('aborted');
    expect(outcomes(script)).toEqual(['interrupted']);
  });

  it('沒有收尾：什麼都沒接是 unclosed，重啟過或接了別的輪是中斷', () => {
    const script = new LogScript();
    script.ask('一');
    script.reply('半段');
    expect(outcomes(script)).toEqual(['unclosed']);
    const restarted = new LogScript(script.events);
    restarted.add('session/end-seed');
    expect(outcomes(restarted)).toEqual(['interrupted']);
    const goal = new LogScript(script.events);
    goal.add('turn/start', { kind: 'goal', text: '繼續' });
    expect(outcomes(goal)).toEqual(['interrupted']);
  });

  it('目標續行不是一題，它的回覆也不算進上一題', () => {
    const script = new LogScript();
    script.answered('問', '答');
    script.add('turn/start', { kind: 'goal', text: '繼續' });
    script.reply('續行的話');
    script.end();
    expect(deriveTurns(script.events)).toMatchObject([{ question: '問', answer: '答' }]);
  });
});

describe('等待時間', () => {
  it('同時跑的工具取聯集，模型與工具之間空著的不算', () => {
    const script = new LogScript();
    script.ask('問');
    script.wait(7).reply('', 10);
    for (const callId of ['a', 'b'])
      script.add('tool/call', { callId, name: 'x', arguments: '{}' });
    script.wait(20).add('tool/result', { callId: 'a', isError: false });
    script.wait(5).add('tool/result', { callId: 'b', isError: false });
    script.wait(100).reply('答', 3);
    script.end();
    expect(waits(script)).toEqual([10 + 25 + 3]);
  });

  it('等人核准的時間不算：停下來那一刻截止，核准後重新起算', () => {
    const script = new LogScript();
    script.ask('問');
    script.reply('', 10);
    script.add('tool/call', { callId: 'a', name: 'x', arguments: '{}' });
    script.wait(2).add('interrupt/raised', { interruptId: 'i' });
    script.wait(9).end();
    expect(waits(script)).toEqual([12]);
    script.wait(1_000_000).resume();
    script.add('tool/call', { callId: 'a', name: 'x', arguments: '{}' });
    script.wait(4).add('tool/result', { callId: 'a', isError: false });
    script.end();
    expect(waits(script)).toEqual([16]);
  });

  it('算不出來是 null，不是 0：沒有收尾、沒跑到模型、舊日誌沒記模型呼叫、時鐘倒退', () => {
    const open = new LogScript();
    open.ask('問');
    open.reply('答');
    expect(waits(open)).toEqual([null]);

    const blocked = new LogScript();
    blocked.ask('問');
    blocked.end('blocked');
    expect(waits(blocked)).toEqual([null]);

    const old = new LogScript();
    old.ask('問');
    old.add('tool/call', { callId: 'a', name: 'x', arguments: '{}' });
    old.wait(5).add('tool/result', { callId: 'a', isError: false });
    old.say('答');
    old.end();
    expect(waits(old)).toEqual([null]);

    const backwards = new LogScript();
    backwards.ask('問');
    backwards.reply('答', -5);
    backwards.end();
    expect(waits(backwards)).toEqual([null]);
  });
});

it('分叉繼承來的題目不列，分叉再分叉也是', () => {
  const root = new LogScript();
  root.answered('一', '答');
  const boundary = root.events.length;
  root.add('session/end-seed', { inherited: true });
  root.answered('二', '答');
  expect(deriveTurns(root.events).map((turn) => turn.question)).toEqual(['二']);
  expect(boundary).toBeGreaterThan(0);
  root.add('session/end-seed', { inherited: true });
  root.answered('三', '答');
  expect(deriveTurns(root.events).map((turn) => turn.question)).toEqual(['三']);
});

it('標籤：更正蓋過模型的；多個主題照順序；評分有倒讚就算倒讚', () => {
  const script = new LogScript([], T0);
  const seq = script.ask('問');
  const first = script.reply('甲');
  const second = script.reply('乙');
  script.end();
  script.label(seq, ['policy', 'data'], 'unanswered');
  script.rate(first, 'negative');
  script.wait(1).rate(second, 'positive');
  expect(deriveTurns(script.events)).toMatchObject([
    {
      label: { topics: ['policy', 'data'], status: 'unanswered', source: 'model' },
      rating: 'negative',
    },
  ]);
  script.label(seq, ['document'], 'answered', 'turn/label-correction');
  script.label(seq, ['other'], 'partial');
  expect(deriveTurns(script.events)).toMatchObject([
    { label: { topics: ['document'], status: 'answered', source: 'correction' } },
  ]);
});
