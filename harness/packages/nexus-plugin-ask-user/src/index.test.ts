/**
 * `ask_user_question` 的單元面：**送出去的酬載**與**四條出口**，加上樹上這一列的接線。
 *
 * `interrupt()` 在這裡是替身，因為這一層要驗的是「我們交給它什麼、拿回來怎麼解」，
 * 不是 LangGraph 的暫停機制——那條走真的線的在 `harness/apps/harness/src/ask-user-wire.test.ts`。
 *
 * **工具是從真的 Loader 掛上來的**：行程級的工具登記處與答題管道各一列（真的提供者），`ask-user` 是函式插件模組本身。
 * 這裡自己塞一個替身服務的話，`inject` 與 `apply` 當下抓管道那一段就沒有人走過。
 */

import type { StructuredToolInterface } from '@langchain/core/tools';
import type { ApprovalChannel } from '@nexus/approval-channel';
import { contractOf, validateManifest } from '@nexus/sdk';
import { langChainToolOf } from '@nexus/tool-adapter';
import type { JsonValue, NexusTool, ToolRegisterOptions } from '@nexus/tools';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const interrupted: unknown[] = [];
let resumeWith: unknown;

vi.mock('@langchain/langgraph', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@langchain/langgraph')>()),
  interrupt: (payload: unknown) => {
    interrupted.push(payload);
    return resumeWith;
  },
}));

const askUser = await import('./index.js');
const {
  ASK_USER_OUTPUT_SCHEMA,
  ASK_USER_QUESTION_TOOL_NAME,
  CANCELLED_MESSAGE,
  DELEGATED_CALLER_ERROR,
  DELEGATED_CALLER_MESSAGE,
  NO_CHANNEL_MESSAGE,
  repairAskArguments,
} = askUser;

interface Registered {
  readonly tool: NexusTool;
  readonly options: ToolRegisterOptions | undefined;
}

async function mount(channel: ApprovalChannel | undefined, signal = new AbortController().signal) {
  const entries: Registered[] = [];
  await askUser.apply(
    {
      tools: {
        register: (tool: NexusTool, options?: ToolRegisterOptions) => {
          entries.push({ tool, options });
          return () => undefined;
        },
      },
      approvalChannel: { current: () => channel },
      log: { info: () => undefined },
    },
    {},
    signal,
  );
  return { entries };
}

async function toolOf(
  channelKind: 'human' | 'policy-never' | 'no-channel',
): Promise<StructuredToolInterface> {
  const { entries } = await mount({ kind: channelKind });
  const entry = entries.find((item) => item.tool.name === ASK_USER_QUESTION_TOOL_NAME);
  if (entry === undefined) throw new Error('工具沒有註冊上去');
  return langChainToolOf(entry.tool);
}

/**
 * 從工具回傳值取出錯誤內容，**並且斷言它真的是一則 `status: 'error'`**。
 *
 * 只比對字串的話，把 ToolMessage 換成一個普通的字串回傳照樣綠——而那個差別正是模型會
 * 不會知道這次失敗了。
 */
async function errorTextOf(result: unknown): Promise<string> {
  const message = result as { status?: string; content?: unknown };
  expect(message.status).toBe('error');
  return String(message.content);
}

const ONE_QUESTION = {
  questions: [
    {
      id: 'q1',
      question: '哪一天？',
      header: '日期',
      options: [{ label: '週一', description: '比較早' }, { label: '週二' }],
      multi_select: true,
    },
  ],
};

beforeEach(() => {
  interrupted.length = 0;
  resumeWith = { answers: [{ id: 'q1', selected: ['週一'] }] };
});

describe('送出去的酬載', () => {
  it('**帶 `kind`，而且是問答那一個**——判別式缺了，折疊器會把它當核准畫出來', async () => {
    await (await toolOf('human')).invoke(ONE_QUESTION);
    expect((interrupted[0] as { kind: string }).kind).toBe('question');
  });

  it('五個欄位原樣帶出，`multi_select` 在裡面變成 `multiSelect`', async () => {
    await (await toolOf('human')).invoke(ONE_QUESTION);
    expect(interrupted[0]).toEqual({
      kind: 'question',
      questions: [
        {
          id: 'q1',
          question: '哪一天？',
          header: '日期',
          options: [{ label: '週一', description: '比較早' }, { label: '週二' }],
          multiSelect: true,
        },
      ],
    });
  });

  it('沒給的可選欄位不會補成 undefined 混進去', async () => {
    await (await toolOf('human')).invoke({ questions: [{ id: 'q1', question: '姓名？' }] });
    expect(interrupted[0]).toEqual({
      kind: 'question',
      questions: [{ id: 'q1', question: '姓名？' }],
    });
  });
});

describe('四條出口', () => {
  it('人答了就把答案原樣交回去——空的 `selected` 是「跳過」，不補預設值', async () => {
    resumeWith = {
      answers: [
        { id: 'q1', selected: [] },
        { id: 'q2', selected: ['甲'], custom: '乙' },
      ],
    };
    const result = await (await toolOf('human')).invoke(ONE_QUESTION);
    expect(JSON.parse(result as string)).toEqual({
      answers: [
        { id: 'q1', selected: [] },
        { id: 'q2', selected: ['甲'], custom: '乙' },
      ],
    });
    // 宣告的 schema 收得下真的輸出——寫得太嚴的話，產品路徑上每一次成功都會被換成錯誤。
    expect(ASK_USER_OUTPUT_SCHEMA.safeParse(JSON.parse(result as string)).success).toBe(true);
  });

  it('輸出 schema 與 rootOnly 隨註冊帶（#252、#324、#1458 Q3）——宿主折進組裝時一起交給註冊點', async () => {
    const { entries } = await mount({ kind: 'human' });
    const entry = entries.find((item) => item.tool.name === ASK_USER_QUESTION_TOOL_NAME);
    expect(entry?.options?.outputSchema).toBe(ASK_USER_OUTPUT_SCHEMA);
    // `rootOnly` 帶自己的句與碼，不是 `true`。
    expect(entry?.options?.rootOnly).toEqual({
      message: DELEGATED_CALLER_MESSAGE,
      error: DELEGATED_CALLER_ERROR,
    });
  });

  it('**放棄整組是錯誤，不是一份空答案**——模型要分得出「人不走這條路」與「每題都跳過」', async () => {
    resumeWith = { cancelled: true };
    expect(await errorTextOf(await (await toolOf('human')).invoke(ONE_QUESTION))).toBe(
      `Error: ${CANCELLED_MESSAGE}`,
    );
    // 而且它真的問過了——沒問就拋的話，這條測的只是參數檢查。
    expect(interrupted).toHaveLength(1);
  });

  it('沒有人在（policy-never）時**連問都不問**，回錯誤而不是靜默通過', async () => {
    expect(await errorTextOf(await (await toolOf('policy-never')).invoke(ONE_QUESTION))).toMatch(
      /沒有人在/,
    );
    expect(interrupted).toEqual([]);
  });

  it('沒有 checkpointer 時也一樣——理由與上一條刻意不同', async () => {
    expect(await errorTextOf(await (await toolOf('no-channel')).invoke(ONE_QUESTION))).toBe(
      'Error: 這次組裝沒有 checkpointer，問了之後接不回來，ask_user_question 所以沒有問。' +
        '這不是有人拒絕回答——是沒有可用的問答管道。',
    );
    expect(interrupted).toEqual([]);
  });

  it('沒人提供答題管道（宿主給 undefined）時呼叫當下拒絕，載入照常、連問都不問（#669）', async () => {
    // 不掛 host-services 的組裝：以前這裡會退成 `{ kind: 'human' }`，工具停在一個沒人接的中斷上。
    const { entries } = await mount(undefined);
    const entry = entries.find((item) => item.tool.name === ASK_USER_QUESTION_TOOL_NAME);
    if (entry === undefined) throw new Error('工具沒有註冊上去');
    expect(await errorTextOf(await langChainToolOf(entry.tool).invoke(ONE_QUESTION))).toBe(
      `Error: ${NO_CHANNEL_MESSAGE}`,
    );
    expect(interrupted).toEqual([]);
  });

  it('空的問題清單當場拋，不會送出一顆沒有問題的中斷', async () => {
    expect(await errorTextOf(await (await toolOf('human')).invoke({ questions: [] }))).toMatch(
      /至少要有一題/,
    );
    expect(interrupted).toEqual([]);
  });

  it('回覆形狀看不懂時拋，不會把 undefined 當成答案交給模型', async () => {
    resumeWith = { decisions: [{ type: 'approve' }] };
    expect(await errorTextOf(await (await toolOf('human')).invoke(ONE_QUESTION))).toMatch(/看不懂/);
  });
});

describe('新契約（v2）：manifest 與 apply（#1458）', () => {
  it('manifest 通過驗證、contract 是 v2；宣告兩個必要依賴：tools（^2.13.0，要帶選項與 repairArguments）與 approvalChannel（^1.0.0）；沒有 default 匯出', () => {
    expect(contractOf(validateManifest(askUser.manifest, 'ask-user'))).toBe('v2');
    expect(askUser.manifest.consumes).toEqual([
      { token: 'tools', range: '^2.13.0' },
      { token: 'approvalChannel', range: '^1.0.0' },
    ]);
    expect(askUser.manifest.provides).toEqual([]);
    expect('default' in askUser).toBe(false);
    expect('inject' in askUser).toBe(false);
  });

  it('signal 已經 abort：什麼都不登記', async () => {
    const controller = new AbortController();
    controller.abort();
    const { entries } = await mount({ kind: 'human' }, controller.signal);
    expect(entries).toEqual([]);
  });

  it('列卸載（signal abort）之後，抓進閉包的答題管道仍可問：已登記的那一份工具照樣問得到（驗收 D 的單元面）', async () => {
    const controller = new AbortController();
    const { entries } = await mount({ kind: 'human' }, controller.signal);
    const entry = entries.find((item) => item.tool.name === ASK_USER_QUESTION_TOOL_NAME);
    if (entry === undefined) throw new Error('工具沒有註冊上去');
    controller.abort();
    await langChainToolOf(entry.tool).invoke(ONE_QUESTION);
    expect(interrupted).toHaveLength(1);
  });
});

describe('repairAskArguments', () => {
  it.each<JsonValue>([null, '嗨', 3, [], {}, { questions: null }])(
    '認不得的原樣交回：%j',
    (args) => {
      expect(repairAskArguments(args)).toBe(args);
    },
  );

  it('不是物件的題目原樣留著給驗證擋，不在改寫時拋', () => {
    const args = { questions: [null, '甲', 3] };
    expect(repairAskArguments(args)).toEqual(args);
  });

  it('不改傳進來的那一份（恢復時對同一份原參數再跑一次，結果相同）', () => {
    const args = { questions: [{ id: 'a', question: 'q', options: ['甲'] }] };
    const first = repairAskArguments(args);
    expect(args.questions[0]?.options).toEqual(['甲']);
    expect(repairAskArguments(args)).toEqual(first);
  });
});
