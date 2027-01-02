import type { Event, QuestionItem, ThreadFeedFrame, ThreadSummary } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { isPlanReview } from '@/features/plan/review-view';
import {
  effectiveBlank,
  initialThreadStatus,
  pendingKindOf,
  reduceThreadStatus,
  rowStatus,
  unlistedRows,
  withPlaceholders,
} from '@/features/threads/status';
import type { ThreadStatusAction, ThreadStatusState } from '@/features/threads/status';

/**
 * 側欄每一列的即時狀態。規則逐條抄 dsh `UiSession`，見 `thread-status.ts` 的檔頭；這裡一條規則一條測試。
 */

function requested(data: unknown, seq = 1): Event {
  return {
    type: 'event',
    seq,
    event_id: `t:${seq}`,
    method: 'input.requested',
    params: { namespace: ['tools:a'], timestamp: 0, data },
  } as Event;
}

const approval = (interruptId: string) =>
  requested({
    interrupt_id: interruptId,
    payload: {
      actionRequests: [{ name: 'alpha', args: {} }],
      reviewConfigs: [{ actionName: 'alpha', allowedDecisions: ['approve', 'reject'] }],
    },
  });

const PLAN: QuestionItem = {
  id: 'plan-review',
  question: '同意這份計劃嗎？',
  detail: '# 改登入頁',
  options: [{ label: '同意' }, { label: '繼續規劃' }],
  intent: { kind: 'plan-review', approve: '同意' },
};

const question = (interruptId: string, questions: readonly QuestionItem[]) =>
  requested({ interrupt_id: interruptId, payload: { kind: 'question', questions } });

const feed = (frame: ThreadFeedFrame): ThreadStatusAction => ({ type: 'frame', frame });
const status = (threadId: string, running: boolean) => feed({ type: 'status', threadId, running });
const ask = (threadId: string, event: Event) => feed({ type: 'input-requested', threadId, event });
const withdraw = (threadId: string, interruptId: string) =>
  feed({ type: 'input-withdrawn', threadId, interruptId });

function item(threadId: string, running = false): ThreadSummary {
  return { threadId, updatedAt: 0, running, blank: false };
}
const listed = (...items: ThreadSummary[]): ThreadStatusAction => ({ type: 'listed', items });

function run(current: string, ...actions: ThreadStatusAction[]): ThreadStatusState {
  return actions.reduce(reduceThreadStatus, initialThreadStatus(current));
}

describe('哪一種等人回答', () => {
  it('跟面板同一個折疊器：kind 缺席當核准、提問照題目分、認不得的不收', () => {
    expect(pendingKindOf(approval('a'))).toBe('approval');
    expect(pendingKindOf(question('q', [{ id: 'x', question: '要哪個？' }]))).toBe('question');
    expect(pendingKindOf(question('p', [PLAN]))).toBe('plan-review');
    expect(
      pendingKindOf(
        requested({
          interrupt_id: 'u',
          payload: {
            kind: 'unknown_outcome',
            question: 'q',
            current: { log: 'r', seq: 1, callId: 'c', tool: 't', arguments: '' },
            items: [{ log: 's', seq: 0, unreadable: true }],
          },
        }),
      ),
    ).toBe('unknown-outcome');
    expect(
      pendingKindOf(requested({ interrupt_id: 'z', payload: { kind: 'something-new' } })),
    ).toBeUndefined();
  });

  it('計劃審核：一題、帶 detail、不複選、同意的標籤要在選項裡', () => {
    expect(isPlanReview([PLAN])).toBe(true);
    expect(isPlanReview([PLAN, { id: 'y', question: '另一題' }])).toBe(false);
    expect(isPlanReview([{ ...PLAN, detail: undefined }])).toBe(false);
    expect(isPlanReview([{ ...PLAN, multiSelect: true }])).toBe(false);
    expect(isPlanReview([{ ...PLAN, intent: { kind: 'plan-review', approve: '好' } }])).toBe(false);
    expect(
      isPlanReview([{ ...PLAN, options: [{ label: '同意' }, { label: '甲' }, { label: '乙' }] }]),
    ).toBe(false);
  });
});

describe('等人回答', () => {
  it('收到就標、撤回就清；同一條掛好幾顆時計劃審核 ＞ 提問 ＞ 核准', () => {
    let state = run('here', ask('a', approval('i1')));
    expect(rowStatus(state, item('a'))).toBe('approval');
    state = reduceThreadStatus(state, ask('a', question('i2', [{ id: 'x', question: '？' }])));
    expect(rowStatus(state, item('a'))).toBe('question');
    state = reduceThreadStatus(state, ask('a', question('i3', [PLAN])));
    expect(rowStatus(state, item('a'))).toBe('plan-review');
    state = reduceThreadStatus(state, withdraw('a', 'i3'));
    expect(rowStatus(state, item('a'))).toBe('question');
    state = reduceThreadStatus(state, withdraw('a', 'i2'));
    state = reduceThreadStatus(state, withdraw('a', 'i1'));
    expect(rowStatus(state, item('a'))).toBeUndefined();
  });

  it('結果不明排在計劃審核之前，撤回後退回計劃審核', () => {
    const unknown = requested({
      interrupt_id: 'u',
      payload: {
        kind: 'unknown_outcome',
        question: 'q',
        current: { log: 'r', seq: 1, callId: 'c', tool: 't', arguments: '' },
        items: [{ log: 's', seq: 0, unreadable: true }],
      },
    });
    let state = run('here', ask('a', question('p', [PLAN])), ask('a', unknown));
    expect(rowStatus(state, item('a'))).toBe('unknown-outcome');
    state = reduceThreadStatus(state, withdraw('a', 'u'));
    expect(rowStatus(state, item('a'))).toBe('plan-review');
  });

  it('等人回答蓋過在跑（停著等人也算在跑）', () => {
    const state = run('here', status('a', true), ask('a', approval('i1')));
    expect(rowStatus(state, item('a', true))).toBe('approval');
  });

  it('同一顆再來一次，後到的蓋過先到的', () => {
    const state = run('here', ask('a', approval('i1')), ask('a', question('i1', [PLAN])));
    expect(rowStatus(state, item('a'))).toBe('plan-review');
    expect(rowStatus(reduceThreadStatus(state, withdraw('a', 'i1')), item('a'))).toBeUndefined();
  });

  it('撤回一顆不認得的什麼都不動', () => {
    const state = run('here', ask('a', approval('i1')));
    expect(reduceThreadStatus(state, withdraw('a', 'nope'))).toBe(state);
    expect(reduceThreadStatus(state, withdraw('b', 'i1'))).toBe(state);
  });

  it('每次接上整份清掉，補送回來的才算：斷線期間答掉的不會留著', () => {
    const state = run(
      'here',
      ask('a', approval('i1')),
      ask('b', approval('i2')),
      { type: 'connected' },
      ask('b', approval('i2')),
    );
    expect(rowStatus(state, item('a'))).toBeUndefined();
    expect(rowStatus(state, item('b'))).toBe('approval');
  });
});

describe('在跑', () => {
  it('起點是列表，之後照全域下行翻', () => {
    let state = run('here', listed(item('a', true), item('b')));
    expect(rowStatus(state, item('a'))).toBe('running');
    state = reduceThreadStatus(state, status('b', true));
    expect(rowStatus(state, item('b'))).toBe('running');
  });

  it('列表上寫閒著、下行說在跑，照下行（列表只當起點）', () => {
    const state = run('here', listed(item('a')), status('a', true));
    expect(rowStatus(state, item('a', false))).toBe('running');
  });
});

describe('跑完沒看', () => {
  it('別條從在跑翻成閒著就記一筆；再跑起來就清掉', () => {
    let state = run('here', listed(item('a', true)), status('a', false));
    expect(rowStatus(state, item('a'))).toBe('completed');
    state = reduceThreadStatus(state, status('a', true));
    expect(rowStatus(state, item('a'))).toBe('running');
    state = reduceThreadStatus(state, status('a', false));
    expect(rowStatus(state, item('a'))).toBe('completed');
  });

  it('目前打開的那條停下不記', () => {
    const state = run('here', listed(item('here', true)), status('here', false));
    expect(rowStatus(state, item('here'))).toBeUndefined();
  });

  it('打開那條就清掉', () => {
    let state = run('here', listed(item('a', true)), status('a', false));
    state = reduceThreadStatus(state, { type: 'current', threadId: 'a' });
    expect(rowStatus(state, item('a'))).toBeUndefined();
  });

  it('本來就閒著、又收到一次閒著，不記', () => {
    const state = run('here', listed(item('a')), status('a', false));
    expect(rowStatus(state, item('a'))).toBeUndefined();
  });

  it('列表回來之前就停下：連先前狀態都不知道也算；列表回來之後就不算', () => {
    expect(rowStatus(run('here', status('a', false)), item('a'))).toBe('completed');
    expect(
      rowStatus(run('here', listed(item('x')), status('a', false)), item('a')),
    ).toBeUndefined();
  });

  it('列表回來時跟先前知道的不同，當成一次翻轉：斷線期間跑完的照樣記', () => {
    const state = run('here', listed(item('a', true)), listed(item('a', false)));
    expect(rowStatus(state, item('a'))).toBe('completed');
  });

  it('列表上已經沒有那條就清掉', () => {
    const state = run('here', listed(item('a', true)), status('a', false), listed(item('b')));
    expect(rowStatus(state, item('a'))).toBeUndefined();
  });

  it('只回前幾頁的列表（#725）：沒列到的不清，跑完沒看與在跑都留著', () => {
    const partial: ThreadStatusAction = { type: 'listed', items: [item('b')], complete: false };
    const state = run(
      'here',
      listed(item('a', true), item('c', true)),
      status('a', false),
      partial,
    );
    expect(rowStatus(state, item('a'))).toBe('completed');
    expect(rowStatus(state, item('c'))).toBe('running');
  });

  it('多載一頁（#725）：只當新列的基線，不清別的', () => {
    const paged = (...items: ThreadSummary[]): ThreadStatusAction => ({ type: 'paged', items });
    let state = run('here', listed(item('a', true)), status('a', false));
    state = reduceThreadStatus(state, paged(item('z', true)));
    expect(rowStatus(state, item('a'))).toBe('completed');
    expect(rowStatus(state, item('z'))).toBe('running');
    // 先前就知道在跑、這一頁說閒著：跟列表一樣當成一次翻轉。
    state = reduceThreadStatus(state, paged(item('z', false)));
    expect(rowStatus(state, item('z'))).toBe('completed');
  });
});

/**
 * 清單刷新途中的變化重放（#1600 `N1362`，dsh `manager.ts:412-477`、`:600-606` 的 `listMutations`）：列表是冷讀磁碟，
 * 回來時可能已經比全域下行舊。送出前記 `list-requested`，途中的 frame 在列表當基線套上去之後照順序重放。
 */
describe('清單途中的變化重放（#1600）', () => {
  const requested: ThreadStatusAction = { type: 'list-requested' };
  const failed: ThreadStatusAction = { type: 'list-failed' };

  it('途中跑完、晚到的清單還說在跑：是「已完成」，不是倒回「執行中」', () => {
    const state = run('目前', requested, status('A', false), listed(item('A', true)));
    expect(rowStatus(state, item('A'))).toBe('completed');
  });

  it('途中開跑、晚到的清單還說閒著：是「執行中」，而且沒有記成跑完沒看', () => {
    const state = run(
      '目前',
      listed(item('B')),
      requested,
      status('B', true),
      listed(item('B', false)),
    );
    expect(rowStatus(state, item('B'))).toBe('running');
    expect(state.unread.has('B')).toBe(false);
  });

  it('刷新重疊：只有第二次的回應到，紀錄從第一次送出起算', () => {
    // 第一次的回應被 ticket 丟掉（hook 不 dispatch），所以這裡只有一個 `listed`。
    const state = run(
      '目前',
      listed(item('A', true)),
      requested,
      status('A', false),
      requested,
      listed(item('A', true)),
    );
    expect(rowStatus(state, item('A'))).toBe('completed');
  });

  it('途中記下的提問也重放：晚到的清單之後標記還在', () => {
    const state = run('目前', requested, ask('A', approval('int-1')), listed(item('A', true)));
    expect(rowStatus(state, item('A', true))).toBe('approval');
  });

  it('重接時清掉紀錄：斷線前記下的提問不在接上後的清單之後回來', () => {
    // 斷線前掛著 int-1，斷線期間被答掉；接上時伺服器只補送還掛著的（這裡沒有）。
    const state = run(
      '目前',
      requested,
      ask('A', approval('int-1')),
      { type: 'connected' },
      requested,
      listed(item('A', true)),
    );
    expect(rowStatus(state, item('A', true))).toBe('running');
  });

  it('列表回來之後就不再記：之後的 frame 不會在下一次列表時再重放一次', () => {
    const state = run('目前', requested, listed(item('A', true)), status('A', false));
    expect(state.mutations).toBeUndefined();
  });

  it('刷新失敗也清掉紀錄', () => {
    const state = run('目前', listed(item('A', true)), requested, status('A', false), failed);
    expect(state.mutations).toBeUndefined();
    expect(rowStatus(state, item('A'))).toBe('completed');
  });
});

/** 有效空白（#1600 `N1363`，dsh `effectiveBlank`／`engagedSessions`）。 */
describe('有效空白（#1600）', () => {
  const blankRow = (threadId: string, running = false): ThreadSummary => ({
    ...item(threadId, running),
    blank: true,
  });

  it('清單說空白、全域下行說在跑：不算空白', () => {
    const state = run('目前', listed(blankRow('B')), status('B', true));
    expect(effectiveBlank(state, blankRow('B'))).toBe(false);
  });

  it('清單自己說在跑：不算空白', () => {
    const state = run('目前', listed(blankRow('B', true)));
    expect(effectiveBlank(state, blankRow('B', true))).toBe(false);
  });

  it('跑完也不鬆開：下一次刷新之前快照還說空白，留著「講過」', () => {
    const state = run('目前', listed(blankRow('B')), status('B', true), status('B', false));
    expect(effectiveBlank(state, blankRow('B'))).toBe(false);
  });

  it('沒人說在跑過：照清單，是空白', () => {
    const state = run('目前', listed(blankRow('B')));
    expect(effectiveBlank(state, blankRow('B'))).toBe(true);
  });

  it('清單上已經沒有那條：拿掉，之後再出現照清單算', () => {
    const state = run(
      '目前',
      listed(blankRow('B')),
      status('B', true),
      listed(),
      listed(blankRow('B')),
    );
    expect(effectiveBlank(state, blankRow('B'))).toBe(true);
  });
});

/** 分叉的佔位（#1581 刀 2，dsh `manager.ts` 的 `fork` 與 `applyMutation` 的 `placeholder`）。 */
describe('分叉的佔位（#1581）', () => {
  const child: ThreadSummary = {
    threadId: '子',
    updatedAt: 5,
    running: false,
    blank: true,
    parentThreadId: '來源',
  };
  const placeholder: ThreadStatusAction = { type: 'placeholder', summary: child };
  const requested: ThreadStatusAction = { type: 'list-requested' };
  const rows = (state: ThreadStatusState, ...items: ThreadSummary[]) =>
    withPlaceholders(items, state.placeholders);

  it('沒有刷新在途：馬上放在最前面，帶 parentThreadId；算講過，側欄不會當空白藏起來', () => {
    const state = run('來源', listed(item('來源')), placeholder);
    expect(rows(state, item('來源')).map((row) => row.threadId)).toEqual(['子', '來源']);
    expect(rows(state, item('來源'))[0]?.parentThreadId).toBe('來源');
    expect(effectiveBlank(state, child)).toBe(false);
  });

  it('刷新在途時分叉：晚到的舊清單裡沒有子 thread，重放把佔位放回去', () => {
    const state = run('來源', requested, placeholder, listed(item('來源')));
    expect(rows(state, item('來源')).map((row) => row.threadId)).toEqual(['子', '來源']);
    expect(effectiveBlank(state, child)).toBe(false);
    expect(state.mutations).toBeUndefined();
  });

  it('分叉之後才送的清單：清單就是 server 講的話，佔位清掉；帶著子 thread 回來時只有一列', () => {
    const fromServer: ThreadSummary = { ...child, blank: false, updatedAt: 9 };
    const state = run('來源', placeholder, requested, listed(fromServer, item('來源')));
    expect(state.placeholders).toEqual([]);
    expect(rows(state, fromServer, item('來源'))).toEqual([fromServer, item('來源')]);
  });

  it('清單上已經有那一列：不多加一列，只補 parentThreadId；blank 只降不升', () => {
    const listedBlank: ThreadSummary = {
      threadId: '子',
      updatedAt: 9,
      running: false,
      blank: true,
    };
    const listedFull: ThreadSummary = { ...listedBlank, blank: false };
    const state = run('來源', placeholder);
    expect(rows(state, listedBlank)).toEqual([{ ...listedBlank, parentThreadId: '來源' }]);
    // 佔位是 `blank: true`，清單已經說不空白的不能被它抬回空白。
    expect(rows(state, listedFull)).toEqual([{ ...listedFull, parentThreadId: '來源' }]);
  });

  it('清單上的 parentThreadId 不被佔位蓋掉；沒有佔位時原樣回傳同一份', () => {
    const own: ThreadSummary = { ...child, parentThreadId: '別條', blank: false };
    expect(rows(run('來源', placeholder), own)[0]?.parentThreadId).toBe('別條');
    const items = [item('A')];
    expect(withPlaceholders(items, [])).toBe(items);
  });

  it('同一條放兩次只有一列；重接只清紀錄，不清佔位', () => {
    const state = run('來源', placeholder, placeholder, { type: 'connected' });
    expect(state.placeholders).toEqual([child]);
  });
});

/** 全域下行推來的新增。 */
describe('推來的新增（#2988）', () => {
  const added: ThreadStatusAction = feed({ type: 'added', threadId: '新', updatedAt: 7 });
  const requested: ThreadStatusAction = { type: 'list-requested' };
  const rows = (state: ThreadStatusState, ...items: ThreadSummary[]) =>
    withPlaceholders(items, unlistedRows(state));
  const fresh: ThreadSummary = { threadId: '新', updatedAt: 7, running: false, blank: true };

  it('沒有刷新在途：馬上放在最前面，標空白；講過話之前側欄照空白處理', () => {
    const state = run('別條', listed(item('別條')), added);
    expect(rows(state, item('別條'))).toEqual([fresh, item('別條')]);
    expect(effectiveBlank(state, fresh)).toBe(true);
  });

  it('刷新在途時推來：晚到的舊清單沒有它，這一列照樣在', () => {
    const state = run('新', requested, added, listed(item('別條')));
    expect(rows(state, item('別條')).map((row) => row.threadId)).toEqual(['新', '別條']);
  });

  it('推來之後才送的清單也沒有它（server 還沒落盤）：這一列照樣在', () => {
    const state = run('新', added, requested, listed(item('別條')));
    expect(rows(state, item('別條')).map((row) => row.threadId)).toEqual(['新', '別條']);
  });

  it('清單有它之後收掉，只剩清單那一列；清單上已有的不被推來的蓋掉', () => {
    const fromServer: ThreadSummary = { ...item('新'), title: '標題', updatedAt: 9 };
    const state = run('新', added, listed(fromServer));
    expect(unlistedRows(state)).toEqual([]);
    const again = run('新', listed(fromServer), added);
    expect(rows(again, fromServer)).toEqual([fromServer]);
  });

  it('同一條推兩次只有一列；重接不清它；說在跑之後不算空白', () => {
    const state = run('別條', added, added, { type: 'connected' }, status('新', true));
    expect(unlistedRows(state)).toEqual([fresh]);
    expect(effectiveBlank(state, fresh)).toBe(false);
  });
});

/** 全域下行推來的刪除與釘選、封存集合。 */
describe('推來的刪除與集合（#2990）', () => {
  const requested: ThreadStatusAction = { type: 'list-requested' };
  const removed = (threadId: string) => feed({ type: 'removed', threadId });
  const pinned = (...ids: string[]) => feed({ type: 'pinned', pinnedThreadIds: ids });
  const archived = (...ids: string[]) => feed({ type: 'archived', archivedThreadIds: ids });

  it('刪除：推來的新增那一列拿掉；每一顆數一次，清單回來重放時不再數', () => {
    const state = run(
      '別條',
      requested,
      feed({ type: 'added', threadId: '新', updatedAt: 7 }),
      removed('新'),
      removed('舊'),
      listed(item('別條')),
    );
    expect(unlistedRows(state)).toEqual([]);
    expect(state.removals).toBe(2);
  });

  it('集合以推來的為準；之後才送的清單回來就清掉，照清單', () => {
    const state = run('別條', listed(), pinned('b', 'a'), archived('c'));
    expect(state.pushed).toEqual({ pinned: ['b', 'a'], archived: ['c'] });
    expect(run('別條', pinned('a'), requested, listed()).pushed).toEqual({});
  });

  it('在推來之前送出、比它晚回來的清單蓋不掉它；重接也不清', () => {
    const state = run('別條', requested, archived('c'), pinned(), listed(), {
      type: 'connected',
    });
    expect(state.pushed).toEqual({ pinned: [], archived: ['c'] });
  });
});
