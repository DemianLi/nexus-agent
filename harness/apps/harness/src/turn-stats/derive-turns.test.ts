import { describe, expect, it } from 'vitest';

import { labelableTurns } from '../turn-labels/turn-label-llm.js';
import { deriveTurns } from './derive-turns.js';
import { extendLog, seededRandom } from './random-logs.fixture.js';
import { LogScript, T0 } from './turn-stats.fixture.js';

const outcomes = (script: LogScript) => deriveTurns(script.events).map((turn) => turn.outcome);
const waits = (script: LogScript) => deriveTurns(script.events).map((turn) => turn.waitMs);

describe('跟貼標籤用同一套切法', () => {
  it('隨機日誌：收尾了的每一題，題號、時刻、提問跟 labelableTurns 相同，跑完的回答是檢索那份的最後一段', () => {
    let compared = 0;
    for (let seed = 0; seed < 200; seed += 1) {
      const script = new LogScript();
      extendLog(script, seededRandom(seed), 8);
      const mine = new Map(deriveTurns(script.events).map((turn) => [turn.turnSeq, turn]));
      for (const turn of labelableTurns(script.events)) {
        const row = mine.get(turn.turnSeq);
        expect(row).toMatchObject({ askedAt: turn.time, question: turn.question });
        // 隨機日誌的回覆都是單行，換行只來自兩則之間。
        if (row?.outcome === 'completed') expect(turn.answer).toBe(row.answer.split('\n').at(-1));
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

describe('回答', () => {
  const said = (content: unknown): string => {
    const script = new LogScript();
    script.ask('問');
    script.say(content as string);
    script.say('  尾巴\n');
    script.end();
    return deriveTurns(script.events)[0]!.answer;
  };

  it('文字去頭尾空白；分塊的只取文字那幾塊，接起來；沒有字的那一則不留空行', () => {
    expect(said('  答 \n')).toBe('答\n尾巴');
    expect(
      said([
        { type: 'text', text: ' 前' },
        { type: 'reasoning', text: '想一想' },
        { type: 'tool_use', name: 'x' },
        { type: 'text', text: '後 ' },
      ]),
    ).toBe('前後\n尾巴');
    expect(said('  ')).toBe('尾巴');
    expect(said([{ type: 'tool_use', name: 'x' }])).toBe('尾巴');
  });
});

describe('接回哪一題', () => {
  it('日誌從目標續行開始、停在核准再接回：沒有題目，不拋', () => {
    const script = new LogScript();
    script.add('turn/start', { kind: 'goal', text: '繼續' });
    script.add('interrupt/raised', { interruptId: 'i' });
    script.end();
    script.resume();
    script.reply('續行的話');
    script.end();
    expect(deriveTurns(script.events)).toEqual([]);
  });

  it('停在核准、收尾還沒寫就重啟：還是等著；已經失敗的重啟後還是失敗', () => {
    const script = new LogScript();
    script.ask('問');
    script.add('interrupt/raised', { interruptId: 'i' });
    script.add('session/end-seed');
    expect(outcomes(script)).toEqual(['waiting']);
    const failed = new LogScript();
    failed.ask('問');
    failed.add('interrupt/raised', { interruptId: 'i' });
    failed.add('turn/failed', { message: '壞了' });
    failed.add('session/end-seed');
    expect(outcomes(failed)).toEqual(['failed']);
  });

  const goalPaused = (): LogScript => {
    const script = new LogScript();
    script.answered('問', '答');
    script.add('turn/start', { kind: 'goal', text: '繼續' });
    script.add('interrupt/raised', { interruptId: 'i' });
    script.end();
    return script;
  };

  it('目標續行停在核准、核准後接回：是續行的，不算進上一題', () => {
    const script = goalPaused();
    script.wait(500).resume();
    script.reply('續行的話', 30);
    script.end('aborted');
    expect(deriveTurns(script.events)).toMatchObject([
      { outcome: 'completed', answer: '答', lastStartAt: script.events[0]!.time },
    ]);
  });

  it('停著等人的那一題，中間插了目標續行，核准後還是接回那一題', () => {
    const script = new LogScript();
    script.ask('問');
    script.add('interrupt/raised', { interruptId: 'i' });
    script.end();
    script.add('turn/start', { kind: 'goal', text: '繼續' });
    script.reply('續行的話');
    script.end();
    expect(outcomes(script)).toEqual(['waiting']);
    script.resume();
    script.reply('答');
    script.end();
    expect(deriveTurns(script.events)).toMatchObject([{ outcome: 'completed', answer: '答' }]);
  });

  it('核准後續跑：最後開跑的時刻是核准那一刻，不是提問那一刻', () => {
    const script = new LogScript();
    script.ask('問');
    script.add('interrupt/raised', { interruptId: 'i' });
    script.end();
    const asked = script.events[0]!.time;
    expect(deriveTurns(script.events)).toMatchObject([{ askedAt: asked, lastStartAt: asked }]);
    script.wait(60_000).resume();
    expect(deriveTurns(script.events)).toMatchObject([
      { askedAt: asked, lastStartAt: asked + 60_000 },
    ]);
  });
});

describe('等待時間', () => {
  const tool = (script: LogScript, callId: string): LogScript => {
    script.add('tool/call', { callId, name: 'x', arguments: '{}' });
    return script;
  };
  const result = (script: LogScript, callId: string): LogScript => {
    script.add('tool/result', { callId, isError: false });
    return script;
  };

  it('先開始的後結束：照開始的先後算聯集，不重複也不漏', () => {
    const script = new LogScript();
    script.ask('問');
    script.reply('', 0);
    tool(script, 'long').wait(5);
    result(tool(script, 'short').wait(5), 'short').wait(10);
    result(script, 'long').end();
    expect(waits(script)).toEqual([20]);
  });

  it('三支工具同時跑，最先開始的最後結束：重疊的不重複算', () => {
    const script = new LogScript();
    script.ask('問');
    tool(script, 'a').wait(100);
    result(tool(script, 'b').wait(100), 'b');
    result(tool(script, 'c').wait(600), 'c').wait(200);
    result(script, 'a').end();
    expect(waits(script)).toEqual([1000]);
  });

  it('工具跑到一半按停止：算到收尾', () => {
    const script = new LogScript();
    script.ask('問');
    script.reply('', 10);
    tool(script, 'a').wait(7).end('aborted');
    expect(waits(script)).toEqual([17]);
  });

  it('停下來之後才輪到的工具還沒開始跑，不算也不當成時鐘倒退', () => {
    const script = new LogScript();
    script.ask('問');
    script.reply('', 10);
    tool(script, 'a').wait(2).add('interrupt/raised', { interruptId: 'i' });
    script.wait(3);
    tool(script, 'b').wait(4).end();
    expect(waits(script)).toEqual([12]);
  });

  it('停下來那一刻才叫、沒跑過的工具不算一段：什麼都沒跑過就是留空', () => {
    const script = new LogScript();
    script.ask('問');
    tool(script, 'a').add('interrupt/raised', { interruptId: 'i' });
    script.wait(3).end();
    expect(waits(script)).toEqual([null]);
  });

  it('核准之後直接來的結果，開始的那一顆已經算過：不再算', () => {
    const script = new LogScript();
    script.ask('問');
    script.reply('', 10);
    tool(script, 'a').wait(2).add('interrupt/raised', { interruptId: 'i' });
    script.end();
    script.wait(500).resume();
    result(script, 'a').end();
    expect(waits(script)).toEqual([12]);
  });

  it('一毫秒都不到是 0，不是算不出來；工具的時鐘倒退是算不出來', () => {
    const instant = new LogScript();
    instant.ask('問');
    instant.reply('答', 0);
    instant.end();
    expect(waits(instant)).toEqual([0]);
    const backwards = new LogScript();
    backwards.ask('問');
    backwards.reply('', 1);
    tool(backwards, 'a').wait(-5).end();
    expect(waits(backwards)).toEqual([null]);
  });

  it('沒寫出回覆、也沒記模型呼叫的，工具的時間照算', () => {
    const script = new LogScript();
    script.ask('問');
    result(tool(script, 'a').wait(5), 'a').end();
    expect(waits(script)).toEqual([5]);
  });

  it('跑到一半重啟：前面跑過多久不知道，留空；停著等人時重啟的照算', () => {
    const cut = new LogScript();
    cut.ask('問');
    cut.reply('半段', 10);
    cut.add('session/end-seed');
    expect(waits(cut)).toEqual([null]);
    const paused = new LogScript();
    paused.ask('問');
    paused.reply('', 10);
    paused.add('interrupt/raised', { interruptId: 'i' });
    paused.end();
    paused.wait(900).add('session/end-seed');
    expect(waits(paused)).toEqual([10]);
    const torn = new LogScript();
    torn.ask('問');
    torn.reply('', 10);
    torn.add('interrupt/raised', { interruptId: 'i' });
    torn.add('session/end-seed');
    expect(waits(torn)).toEqual([null]);
  });

  it('核准之後那一段重新起算：上一段沒結束的不再算，也不拿上一次停下來的時刻', () => {
    const script = new LogScript();
    script.ask('問');
    script.add('model/start');
    script.wait(10).add('interrupt/raised', { interruptId: 'i' });
    script.end();
    script.wait(1_000).resume();
    tool(script, 'a').wait(7).end('aborted');
    expect(waits(script)).toEqual([17]);
  });

  it('同一輪停在兩個核准點：算到第一個為止', () => {
    const script = new LogScript();
    script.ask('問');
    script.reply('', 10);
    script.add('tool/call', { callId: 'a', name: 'x', arguments: '{}' });
    script.wait(2).add('interrupt/raised', { interruptId: 'i' });
    script.wait(7).add('interrupt/raised', { interruptId: 'j' });
    script.end();
    expect(waits(script)).toEqual([12]);
  });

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
