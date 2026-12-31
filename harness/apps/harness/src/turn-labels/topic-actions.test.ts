import { describe, expect, it } from 'vitest';

import { MAX_TOPIC_LABEL_LENGTH } from '@nexus/wire';
import type { TurnTopic, TurnTopicAction, TurnTopicList } from '@nexus/wire';

import { applyTopicAction, changedLabelTaken } from './topic-actions.js';

const LEAVE: TurnTopic = { id: 'leave', label: '請假' };
const TRIP: TurnTopic = { id: 'trip', label: '出差' };
const OLD: TurnTopic = { id: 'old', label: '舊的', disabled: true };
const SICK: TurnTopic = { id: 'sick', label: '病假', mergedInto: 'leave' };
const LIST: TurnTopicList = { version: 5, topics: [LEAVE, TRIP, OLD, SICK] };

const apply = (action: TurnTopicAction, list = LIST) => applyTopicAction(list, action);
/** 做成之後，那一個主題變成什麼、別的有沒有動。 */
function changed(action: TurnTopicAction, list = LIST): readonly TurnTopic[] {
  const result = apply(action, list);
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.topics.filter(
    (topic) => !list.topics.some((was) => JSON.stringify(was) === JSON.stringify(topic)),
  );
}

describe('applyTopicAction', () => {
  it('新增：id 由這裡給，短、不重複；別的不動', () => {
    expect(changed({ action: 'add', label: '薪資' })).toEqual([{ id: 't5', label: '薪資' }]);
    const taken = {
      version: 1,
      topics: [
        { id: 't3', label: '甲' },
        { id: 'b', label: '乙' },
      ],
    };
    expect(changed({ action: 'add', label: '薪資' }, taken)).toEqual([{ id: 't4', label: '薪資' }]);
  });

  it('一百個一百字的名稱以外，id 不吃掉清單的位元組：每個 id 最多 5 個字元', () => {
    let list: TurnTopicList = { version: 1, topics: [LEAVE] };
    for (let index = 0; index < 999; index += 1) {
      const result = apply({ action: 'add', label: `名稱${String(index)}` }, list);
      if (!result.ok) throw new Error('該新增得了');
      list = { version: 1, topics: result.topics };
    }
    const ids = list.topics.map(({ id }) => id);
    expect(new Set(ids).size).toBe(1000);
    expect(Math.max(...ids.map((id) => id.length))).toBe(5);
  });

  it.each([
    ['請假', '已經有「請假」。'],
    [' 請假 ', '已經有「請假」。'],
    ['舊的', '已經有「舊的」，已經停用。'],
    ['病假', '已經有「病假」，已經合併。'],
    ['其他', '「其他」是保留的名稱，請換一個。'],
    ['未標記', '「未標記」是保留的名稱，請換一個。'],
    ['其\u200B他', '「其\u200B他」是保留的名稱，請換一個。'],
    ['\u200B', '名稱要有看得見的字。'],
    ['ＯＴＨＥＲ', '「ＯＴＨＥＲ」是保留的名稱，請換一個。'],
  ])('新增、改名都不能叫「%s」', (label, message) => {
    const taken = { ok: false, error: 'label_taken', message };
    expect(apply({ action: 'add', label })).toEqual(taken);
    expect(apply({ action: 'rename', topic: TRIP, label })).toEqual(taken);
  });

  it('改名：id、停用與合併都留著；改成自己（只差大小寫）可以', () => {
    expect(changed({ action: 'rename', topic: OLD, label: '新的' })).toEqual([
      { id: 'old', label: '新的', disabled: true },
    ]);
    const list = { version: 1, topics: [{ id: 'it', label: 'it' }] };
    expect(changed({ action: 'rename', topic: list.topics[0]!, label: 'IT' }, list)).toEqual([
      { id: 'it', label: 'IT' },
    ]);
  });

  it('停用、恢復、合併、解除合併：只動那一格', () => {
    expect(changed({ action: 'disable', topic: TRIP })).toEqual([{ ...TRIP, disabled: true }]);
    expect(changed({ action: 'restore', topic: OLD })).toEqual([{ id: 'old', label: '舊的' }]);
    expect(changed({ action: 'merge', topic: TRIP, into: LEAVE })).toEqual([
      { ...TRIP, mergedInto: 'leave' },
    ]);
    expect(changed({ action: 'unmerge', topic: SICK })).toEqual([{ id: 'sick', label: '病假' }]);
  });

  it('又停用又合併的（只有整份換掉做得出來）：恢復留著合併，解除合併留著停用', () => {
    const both: TurnTopic = { id: 'both', label: '兩樣', disabled: true, mergedInto: 'leave' };
    const list = { version: 1, topics: [LEAVE, both] };
    expect(changed({ action: 'restore', topic: both }, list)).toEqual([
      { id: 'both', label: '兩樣', mergedInto: 'leave' },
    ]);
    expect(changed({ action: 'unmerge', topic: both }, list)).toEqual([
      { id: 'both', label: '兩樣', disabled: true },
    ]);
  });

  it('那一個剛被別人改過：不做，不管改的是名稱、停用還是合併；別的被改過照做', () => {
    for (const seen of [
      { ...TRIP, label: '出差費' },
      { ...TRIP, disabled: true as const },
      { ...TRIP, mergedInto: 'leave' },
      { id: 'gone', label: '沒有' },
    ]) {
      expect(apply({ action: 'rename', topic: seen, label: '新名稱' })).toEqual({
        ok: false,
        error: 'version_conflict',
      });
      expect(apply({ action: 'merge', topic: LEAVE, into: seen }).ok).toBe(false);
    }
    expect(
      apply(
        { action: 'merge', topic: { id: 'a', label: '甲' }, into: { ...LEAVE, label: '假' } },
        {
          version: 1,
          topics: [{ id: 'a', label: '甲' }, LEAVE],
        },
      ),
    ).toEqual({ ok: false, error: 'version_conflict' });
    const others = { version: 9, topics: [{ ...LEAVE, label: '假別' }, TRIP, OLD, SICK] };
    expect(apply({ action: 'disable', topic: TRIP }, others).ok).toBe(true);
  });

  it('做不得的：說得出是哪一個、為什麼，用名稱不用 id', () => {
    const only = { version: 1, topics: [TRIP, OLD] };
    for (const [action, list, message] of [
      [{ action: 'disable', topic: LEAVE }, LIST, '有別的標籤併進「請假」，先解除合併才能停用。'],
      [{ action: 'disable', topic: OLD }, LIST, '「舊的」已經不在使用中。'],
      [{ action: 'disable', topic: TRIP }, only, '至少要留一個使用中的標籤。'],
      [{ action: 'restore', topic: TRIP }, LIST, '「出差」沒有停用。'],
      [{ action: 'unmerge', topic: TRIP }, LIST, '「出差」沒有合併。'],
      [
        { action: 'merge', topic: LEAVE, into: TRIP },
        LIST,
        '有別的標籤併進「請假」，先解除合併才能併到別的。',
      ],
      [{ action: 'merge', topic: OLD, into: TRIP }, LIST, '「舊的」已經不在使用中。'],
      [{ action: 'merge', topic: TRIP, into: TRIP }, LIST, '不能併到自己。'],
      [{ action: 'merge', topic: TRIP, into: OLD }, LIST, '「舊的」不在使用中。'],
      [{ action: 'merge', topic: TRIP, into: SICK }, LIST, '「病假」不在使用中。'],
    ] as const) {
      expect(apply(action, list), message).toEqual({ ok: false, error: 'invalid', message });
    }
  });
});

describe('changedLabelTaken：整份換掉時的同名', () => {
  const same = [
    { id: 'a', label: '甲' },
    { id: 'b', label: '甲' },
  ];

  it('新加的、改了名的不能同名；原本就同名、這次沒動的照收', () => {
    expect(changedLabelTaken(same, [...same, { id: 'c', label: '丙' }])).toBeUndefined();
    expect(changedLabelTaken(same, [...same, { id: 'c', label: '甲' }])).toBe('已經有「甲」。');
    expect(changedLabelTaken([TRIP, LEAVE], [{ ...TRIP, label: '請假' }, LEAVE])).toBe(
      '已經有「請假」。',
    );
    expect(changedLabelTaken([TRIP], [{ ...TRIP, label: '其他' }])).toContain('保留');
  });

  it('前面改的沒撞到，後面的照查', () => {
    expect(
      changedLabelTaken([], [LEAVE, TRIP, { id: 'x', label: '出差' }, { id: 'y', label: '出差' }]),
    ).toBe('已經有「出差」。');
  });

  it('兩個互換名稱可以', () => {
    expect(
      changedLabelTaken(
        [TRIP, LEAVE],
        [
          { ...TRIP, label: '請假' },
          { ...LEAVE, label: '出差' },
        ],
      ),
    ).toBeUndefined();
  });

  it('名稱上限不影響比對', () => {
    const long = '長'.repeat(MAX_TOPIC_LABEL_LENGTH);
    expect(changedLabelTaken([], [{ id: 'a', label: long }])).toBeUndefined();
  });
});
