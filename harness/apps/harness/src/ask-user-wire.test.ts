/**
 * `ask_user_question` **走真的線**：模型呼叫 → 中斷 → 折疊器 → 上行 → 工具拿到答案。
 *
 * 為什麼要有這一份，而不是靠 `@nexus/plugin-ask-user` 的單元測試：那一份把 `interrupt()`
 * 換成了替身，證得了「我們交給它什麼」，證不了**這顆中斷在線上活得下來**——
 * 判別式要穿過 pump、`input.requested` 的 payload、折疊器三層，而三層之間掉東西
 * 不會有人報錯。
 *
 * **這裡也是判別式那兩個字串唯一對得起來的地方**：`@nexus/wire` 不相依 `@nexus/core`
 * （它要在瀏覽器裡跑），所以 `question` 這個值在兩邊各寫了一份。
 */

import {
  QUESTION_INTERRUPT_KIND,
  APPROVAL_INTERRUPT_KIND,
  SessionRegistry,
  type SessionEvent,
} from '@nexus/core';
import { ASK_USER_QUESTION_TOOL_NAME } from '@nexus/plugin-ask-user';
import { createAskUserPlugin } from './ask-user.fixture.js';
import type { ConversationState, Event, WireClient } from '@nexus/wire';
import {
  APPROVAL_PENDING_KIND,
  QUESTION_PENDING_KIND,
  answerResponse,
  appendAnswers,
  appendQuestionCancel,
  cancelResponse,
  emptyConversation,
  isQuestionPending,
  reduceConversation,
} from '@nexus/wire';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

import { PrunedMemorySaver } from './pruned-memory-saver.js';
import { createNexusAgent } from './agent-factory.js';
import { historyFrames } from './conversation-history.js';
import {
  humanChannelPlugin,
  pullUntil,
  settled,
  wireHandlerOver,
  wireClientOver,
} from './fixtures.js';
import { ScriptedChatModel } from './scripted-model.js';
import { DEFAULT_TOOL_TEXT_MAX_BYTES } from './settings/tool-text.js';

const BASE_URL = 'http://ask.test';

const QUESTIONS = [
  { id: 'name', question: '訪客姓名？', header: '姓名' },
  { id: 'day', question: '哪一天？', options: [{ label: '週一' }, { label: '週二' }] },
];

interface Session {
  readonly client: WireClient;
  readonly events: AsyncGenerator<Event, void, undefined>;
  readonly frames: Event[];
  state: ConversationState;
  /** root 那份會話日誌：模型那一側的原樣（見 {@link toolMessageOf}）。 */
  log(): readonly SessionEvent[];
  close(): Promise<void>;
}

async function open(
  threadId: string,
  args: Record<string, unknown> = { questions: QUESTIONS },
  agentLoop?: 'langgraph' | 'native',
): Promise<Session> {
  const built = await createNexusAgent({
    ...(agentLoop !== undefined && { agentLoop }),
    model: new ScriptedChatModel({
      turns: [
        {
          content: '我先問一下。',
          toolCalls: [{ name: ASK_USER_QUESTION_TOOL_NAME, args }],
        },
        { content: '收工。' },
        { content: '再收一次工。' },
      ],
    }),
    checkpointer: new PrunedMemorySaver(),
    plugins: [humanChannelPlugin(), createAskUserPlugin()],
  });
  // **日誌要接在 pump 自己那一份註冊表上**：handler 建完 pump 才把它交過來（`wire-handler.ts`），
  // 另外建一份的話圍堵寫的是別人，pump 一顆 `tool/result` 都收不到——工具卡的終態就退回只看基座的
  // frame，卡上的結果文字也不會出現。產品路徑（`serve-run.ts`）走的就是這一條。
  let sessions: SessionRegistry | undefined;
  const handler = wireHandlerOver(built, { onSessions: (registry) => (sessions = registry) });
  const client = wireClientOver(handler, BASE_URL);
  const events = await client.openEvents(threadId);
  await client.runStart(threadId, '幫我登記一位訪客');
  return {
    client,
    events,
    frames: [],
    state: emptyConversation(),
    log: () =>
      sessions
        ?.list()
        .filter((entry) => entry.address.kind === 'root')
        .map((entry) => entry.log.events)[0] ?? [],
    close: () => handler.close(),
  };
}

/**
 * 模型**實際收到的那則 ToolMessage**（`status` 與 `content`）。
 *
 * **這裡讀的是模型那一側，`ToolEntry.status` 讀的是畫面那一側。** 兩邊說的是同一件事
 * （pump 會把
 * `kwargs.status === 'error'` 分類成 `failed`），但**它們的來源不同**：這一份是圍堵記進會話
 * 日誌的那一則，那一格是折疊器的狀態機。所以兩邊各驗各的——只驗其中一邊，另一邊靜靜地
 * 分岔不會有人知道。
 *
 * **從日誌讀，不從工具卡讀**：序列化的 ToolMessage 不上線（卡上只剩抽好的文字），
 * 模型那一側的原樣在日誌裡。
 */
function toolMessageOf(session: Session): { status?: string; content?: string } {
  const results = session.log().filter((event) => event.type === 'tool/result');
  const last = results.at(-1);
  if (last === undefined || last.type !== 'tool/result')
    throw new Error('日誌裡一顆 tool/result 都沒有');
  const message = last.data.message;
  if (message === undefined) throw new Error('那顆 tool/result 沒有帶訊息');
  const data = message.data as { status?: string; content?: string };
  return { status: data.status, content: data.content };
}

/**
 * 這一次呼叫**最後**的樣子。
 *
 * **同一個 `callId` 只該有一個條目。** 線上會來兩顆 `tool-started`（中斷一次、resume 之後
 * 重跑一次），折疊器把第二顆當成同一次呼叫的續行。這個 helper
 * 保留「取最後一個」的寫法，因為它**不該**是承重的那條；真正釘住只有一個的是下面那條驗收。
 */
function lastToolEntry(
  session: Session,
): Extract<(typeof session.state.entries)[number], { kind: 'tool' }> {
  const tools = session.state.entries.filter((entry) => entry.kind === 'tool');
  const last = tools[tools.length - 1];
  if (last === undefined || last.kind !== 'tool') throw new Error('一則工具紀錄都沒有');
  return last;
}

describe('判別式的兩個字串', () => {
  it('**`@nexus/core` 與 `@nexus/wire` 各寫一份，這裡是唯一對得起來的地方**', () => {
    // wire 不相依 core（它跑在瀏覽器裡），所以型別擋不到抄錯一個字母。抄錯的樣子是
    // 每一顆問答中斷都變成「認不得的 kind」——整條對話 `failed`，而單元測試兩邊各自綠。
    expect(QUESTION_PENDING_KIND).toBe(QUESTION_INTERRUPT_KIND);
    expect(APPROVAL_PENDING_KIND).toBe(APPROVAL_INTERRUPT_KIND);
  });
});

describe('ask_user_question 走真的線', () => {
  it('中斷帶著 `kind` 與整批問題上線，折疊器折成一顆問答', async () => {
    const session = await open('a1');
    await pullUntil(session, (s) => s.state.status === 'awaiting-input');

    const frame = session.frames.find((candidate) => candidate.method === 'input.requested');
    const payload = (frame?.params as { data: { payload?: { kind?: string } } }).data.payload;
    // 先證線上那一顆真的帶了判別式——少了它，下面折出問答就只是折疊器的預設值在說話。
    expect(payload?.kind).toBe(QUESTION_INTERRUPT_KIND);

    const pending = session.state.pendings[0];
    if (pending === undefined || !isQuestionPending(pending)) {
      throw new Error(`掛著的不是問答：${JSON.stringify(pending)}`);
    }
    expect(pending.questions).toEqual(QUESTIONS);
    await session.close();
  });

  it('**答案原封不動走到工具手上**——空的 `selected` 是跳過，不會在路上被補成別的', async () => {
    const session = await open('a2');
    await pullUntil(session, (s) => s.state.status === 'awaiting-input');
    const pending = session.state.pendings[0];
    if (pending === undefined) throw new Error('沒有掛著的問答');

    const answers = [
      { id: 'name', selected: [], custom: '阿明' },
      { id: 'day', selected: ['週二'] },
    ];
    session.state = appendAnswers(session.state, pending.interruptId, answers);
    await session.client.inputRespond('a2', {
      namespace: [...pending.namespace],
      interrupt_id: pending.interruptId,
      response: answerResponse(answers),
    });
    await pullUntil(session, (s) => settled(2)(s.state));

    const message = toolMessageOf(session);
    expect(message.status).toBe('success');
    expect(JSON.parse(String(message.content))).toEqual({
      answers: [
        { id: 'name', selected: [], custom: '阿明' },
        { id: 'day', selected: ['週二'] },
      ],
    });
    // **畫面那一側拿到同一段字**：卡上的結果文字就是模型收到的那一則的內容，
    // web 的提問卡靠它逐題配答案。少了這一格，重新整理之後答案就不見了。
    expect(lastToolEntry(session).text).toBe(message.content);
    // 沒有殘留——答完了就不該還掛著一張卡。
    expect(session.state.pendings).toEqual([]);

    // **重新整理之後還在**：同一份日誌重播出來的卡，狀態是完成、文字是
    // 同一串，web 的提問卡靠它逐題配答案。這條路上這顆呼叫的 `tool/call` 有**兩顆**（中斷一次、
    // resume 重跑一次），所以它同時也釘住重播那側把它們折成同一張卡。
    const replayed = historyFrames(session.log(), DEFAULT_TOOL_TEXT_MAX_BYTES)
      .reduce(reduceConversation, emptyConversation())
      .entries.filter((entry) => entry.kind === 'tool');
    expect(replayed).toHaveLength(1);
    const card = replayed[0];
    expect(card?.kind === 'tool' ? card.status : undefined).toBe('done');
    expect(JSON.parse(String(card?.kind === 'tool' ? card.text : ''))).toEqual({
      answers: [
        { id: 'name', selected: [], custom: '阿明' },
        { id: 'day', selected: ['週二'] },
      ],
    });
    await session.close();
  });

  it('**掛著的時候不說失敗，也不把中斷酬載當錯誤字印出來**', async () => {
    const session = await open('a4');
    await pullUntil(session, (s) => s.state.status === 'awaiting-input');

    const tools = session.state.entries.filter((entry) => entry.kind === 'tool');
    const tool = tools[0];
    if (tool === undefined || tool.kind !== 'tool') throw new Error('一則工具紀錄都沒有');
    // 沒有任何東西失敗，它只是還沒回。
    expect(tool.status).toBe('suspended');
    // **這一句釘的是另一個病**：那顆 `tool-error` 的 `message` 是整串序列化的
    // `GraphInterrupt`，接到 `error` 上的話畫面會把 `[{"id":...,"kind":"question"...}]`
    // 當成錯誤訊息印給人看。
    expect(tool.error).toBeUndefined();
    // 而且這一刻只有一個條目——第二顆 `tool-started` 還沒來。
    expect(tools).toHaveLength(1);
    await session.close();
  });

  it('**放棄整組讓工具收到錯誤**，而不是一份「每題都跳過」的答案', async () => {
    const session = await open('a3');
    await pullUntil(session, (s) => s.state.status === 'awaiting-input');
    const pending = session.state.pendings[0];
    if (pending === undefined) throw new Error('沒有掛著的問答');

    session.state = appendQuestionCancel(session.state, pending.interruptId);
    await session.client.inputRespond('a3', {
      namespace: [...pending.namespace],
      interrupt_id: pending.interruptId,
      response: cancelResponse(),
    });
    await pullUntil(session, (s) => settled(2)(s.state));

    const message = toolMessageOf(session);
    // **承重的是 `status`**：只看內容的話，一則普通的工具結果也可能夾著這串字，
    // 而模型分不分得出「這次失敗了」靠的正是這一格。
    expect(message.status).toBe('error');
    expect(String(message.content)).toContain('放棄');
    await session.close();
  });
});

describe('掛著與收尾各自說對了什麼', () => {
  it('**放棄之後那一格是「失敗」不是「完成」，而且同一個 callId 只剩一個條目**', async () => {
    const session = await open('a5');
    await pullUntil(session, (s) => s.state.status === 'awaiting-input');
    const pending = session.state.pendings[0];
    if (pending === undefined) throw new Error('沒有掛著的問答');

    session.state = appendQuestionCancel(session.state, pending.interruptId);
    await session.client.inputRespond('a5', {
      namespace: [...pending.namespace],
      interrupt_id: pending.interruptId,
      response: cancelResponse(),
    });
    await pullUntil(session, (s) => settled(2)(s.state));

    const tools = session.state.entries.filter((entry) => entry.kind === 'tool');
    // **這一條與上面「掛著不說失敗」是一對。** 少了它，一個把所有工具都畫成
    // 「執行中」或「等你回答」的實作也會綠——那才是這一項真正要擋的東西。
    const tool = tools[0];
    if (tool === undefined || tool.kind !== 'tool') throw new Error('一則工具紀錄都沒有');
    expect(tool.status).toBe('failed');
    expect(String(tool.error)).toContain('放棄');
    // resume 之後基座會再發一顆 `tool-started`；那是同一次呼叫的續行，不是第二次呼叫。
    expect(tools).toHaveLength(1);
    expect(tools.map((entry) => (entry.kind === 'tool' ? entry.callId : ''))).toEqual(['call_1_0']);
    await session.close();
  });

  it('**答完的那一格是「完成」**——不是把每一格都畫成失敗', async () => {
    const session = await open('a6');
    await pullUntil(session, (s) => s.state.status === 'awaiting-input');
    const pending = session.state.pendings[0];
    if (pending === undefined) throw new Error('沒有掛著的問答');

    const answers = [
      { id: 'name', selected: [], custom: '阿明' },
      { id: 'day', selected: ['週二'] },
    ];
    session.state = appendAnswers(session.state, pending.interruptId, answers);
    await session.client.inputRespond('a6', {
      namespace: [...pending.namespace],
      interrupt_id: pending.interruptId,
      response: answerResponse(answers),
    });
    await pullUntil(session, (s) => settled(2)(s.state));

    const tool = session.state.entries.find((entry) => entry.kind === 'tool');
    if (tool === undefined || tool.kind !== 'tool') throw new Error('一則工具紀錄都沒有');
    expect(tool.status).toBe('done');
    expect(tool.error).toBeUndefined();
    await session.close();
  });
});

/**
 * **停在提問時按停止：線上帶的碼就是畫面要比的那個值**。
 *
 * 畫面判「這張提問卡是停在提問時被停止的」比碼不比字。所以這一條**用字面值斷言**：pump
 * 對提問改送別的碼（例如換成「已開始的中止」）時，這裡會紅，而不是讓畫面靜靜比不到。工具是真的
 * `ask_user_question`，不是等核准的工具。
 */
describe('停在提問時按停止：碼跨線（#667）', () => {
  const STOPPED_ON_QUESTION = 'ABORTED_BEFORE_DISPATCH';

  it('即時與重新整理那顆 `tool-finished` 都帶同一個碼，卡上的 `errorCode` 也是它', async () => {
    const session = await open('a-stop');
    await pullUntil(session, (s) => s.state.status === 'awaiting-input');
    // 停在提問的那一輪先在日誌上收完（中斷那一輪照樣寫 `turn/end`），這時按停止走的才是收回那條路。
    await vi.waitFor(() => {
      expect(session.log().some((event) => event.type === 'turn/end')).toBe(true);
    });
    await session.client.runCancel('a-stop');
    await pullUntil(session, (s) => s.state.status === 'stopped');

    const finishedOf = (frames: readonly Event[]) =>
      frames
        .filter(
          (frame) =>
            frame.method === 'tools' &&
            (frame.params.data as { event?: unknown }).event === 'tool-finished',
        )
        .map((frame) => frame.params.data as Record<string, unknown>);

    const live = finishedOf(session.frames);
    expect(live.at(-1)).toMatchObject({ failed: true, code: STOPPED_ON_QUESTION });
    expect(lastToolEntry(session)).toMatchObject({
      name: ASK_USER_QUESTION_TOOL_NAME,
      status: 'failed',
      errorCode: STOPPED_ON_QUESTION,
    });

    const history = historyFrames(session.log(), DEFAULT_TOOL_TEXT_MAX_BYTES);
    expect(finishedOf(history).at(-1)).toMatchObject({ failed: true, code: STOPPED_ON_QUESTION });
    const replayed = history
      .reduce(reduceConversation, emptyConversation())
      .entries.filter((entry) => entry.kind === 'tool');
    expect(replayed.at(-1)).toMatchObject({ status: 'failed', errorCode: STOPPED_ON_QUESTION });
    await session.close();
  });
});

/** 模型寫錯格式的參數，web 的提問卡測試讀同一份（`features/question/view.test.ts`）。 */
const SHAPES = JSON.parse(
  readFileSync(
    new URL(
      '../../../packages/nexus-plugin-ask-user/src/argument-shapes.fixture.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  accepted: {
    name: string;
    args: Record<string, unknown>;
    canonical: { questions: Array<Record<string, unknown> & { id: string }> };
  }[];
  rejected: { name: string; args: Record<string, unknown> }[];
};

describe.each(['langgraph', 'native'] as const)('模型寫錯格式的參數：%s', (agentLoop) => {
  it.each(SHAPES.accepted)('$name：提問卡、交回模型的答案都跟正確格式一樣', async (shape) => {
    const session = await open('shape', shape.args, agentLoop);
    await pullUntil(session, (s) => s.state.status === 'awaiting-input');
    const pending = session.state.pendings[0];
    if (pending === undefined || !isQuestionPending(pending)) {
      throw new Error(`掛著的不是問答：${JSON.stringify(pending)}`);
    }
    expect(pending.questions).toEqual(
      shape.canonical.questions.map(({ multi_select, ...rest }) => ({
        ...rest,
        ...(multi_select !== undefined && { multiSelect: multi_select }),
      })),
    );

    const answers = shape.canonical.questions.map(({ id }) => ({ id, selected: ['一樓'] }));
    session.state = appendAnswers(session.state, pending.interruptId, answers);
    await session.client.inputRespond('shape', {
      namespace: [...pending.namespace],
      interrupt_id: pending.interruptId,
      response: answerResponse(answers),
    });
    await pullUntil(session, (s) => settled(2)(s.state));

    const message = toolMessageOf(session);
    expect(message.status).toBe('success');
    expect(JSON.parse(String(message.content))).toEqual({ answers });
    // 日誌與卡上留的是模型送出的原文。
    expect(JSON.parse(lastToolEntry(session).input)).toEqual(shape.args);
    const replayed = historyFrames(session.log(), DEFAULT_TOOL_TEXT_MAX_BYTES)
      .reduce(reduceConversation, emptyConversation())
      .entries.filter((entry) => entry.kind === 'tool');
    expect(replayed).toHaveLength(1);
    expect(replayed[0]?.kind === 'tool' && JSON.parse(replayed[0].input)).toEqual(shape.args);
    await session.close();
  });

  it.each(SHAPES.rejected)('$name：照樣拒絕，沒有問任何人', async (shape) => {
    const session = await open('shape', shape.args, agentLoop);
    await pullUntil(session, (s) => settled(1)(s.state));
    expect(session.frames.some((frame) => frame.method === 'input.requested')).toBe(false);
    expect(toolMessageOf(session).status).toBe('error');
    await session.close();
  });
});
