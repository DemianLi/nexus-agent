import { OTHER_TOPIC_ID } from '@nexus/wire';
import { expect, test } from 'vitest';

import {
  filterOf,
  NO_CONDITIONS,
  toggledTopic,
  UNLABELED,
} from '@/features/conversation-search/filter';
import { toggledLabel } from '@/features/conversation-search/label-editor';

test('沒填的條件不送；空白不算有填', () => {
  expect(filterOf(NO_CONDITIONS, {})).toEqual({});
  expect(filterOf({ ...NO_CONDITIONS, user: ' ', keyword: '  ' }, { from: '2026-01-01' })).toEqual({
    from: '2026-01-01',
  });
});

test('每一種條件各自換成 server 的那一格', () => {
  expect(
    filterOf(
      {
        user: '',
        keyword: ' 特休 ',
        topics: ['procedure', 'policy'],
        outcomes: ['failed'],
        statuses: ['unanswered'],
        ratings: ['negative'],
        owners: ['embed', 'none'],
      },
      { from: '2026-01-01', to: '2026-01-02' },
    ),
  ).toEqual({
    from: '2026-01-01',
    to: '2026-01-02',
    keyword: '特休',
    topics: ['procedure', 'policy'],
    outcomes: ['failed'],
    statuses: ['unanswered'],
    ratings: ['negative'],
    owners: [{ kind: 'embed' }, { kind: 'none' }],
  });
});

test('指名了使用者就只看那個帳號，不看擁有者種類；未標記是沒有標籤，不是一個主題', () => {
  expect(filterOf({ ...NO_CONDITIONS, user: ' alice ', owners: ['embed'] }, {})).toEqual({
    owners: [{ kind: 'account', userId: 'alice' }],
  });
  expect(filterOf({ ...NO_CONDITIONS, topics: [UNLABELED] }, {})).toEqual({ labeled: false });
});

test('未標記跟主題不能一起選；再按一次放掉', () => {
  expect(toggledTopic(['a', 'b'], UNLABELED)).toEqual([UNLABELED]);
  expect(toggledTopic([UNLABELED], 'a')).toEqual(['a']);
  expect(toggledTopic(['a'], 'b')).toEqual(['a', 'b']);
  expect(toggledTopic(['a', 'b'], 'a')).toEqual(['b']);
  expect(toggledTopic([UNLABELED], UNLABELED)).toEqual([]);
});

test('更正時「其他」只能單獨選', () => {
  expect(toggledLabel(['a', 'b'], OTHER_TOPIC_ID)).toEqual([OTHER_TOPIC_ID]);
  expect(toggledLabel([OTHER_TOPIC_ID], 'a')).toEqual(['a']);
  expect(toggledLabel(['a'], 'b')).toEqual(['a', 'b']);
  expect(toggledLabel([OTHER_TOPIC_ID], OTHER_TOPIC_ID)).toEqual([]);
});
