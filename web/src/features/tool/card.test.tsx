import { emptyConversation } from '@nexus/wire';
import type { ConversationState, ToolEntry } from '@nexus/wire';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { ToolCard } from '@/features/tool/card';
import { SubagentControlContext } from '@/features/tool/subagent-control';
import type { SubagentControl } from '@/features/tool/subagent-control';
import { CARD_LINE_MAX_CHARS, CARD_MAX_CHARS } from '@/shared/lib/card-limit';
import { MAX_RENDERED_LINES } from '@/shared/lib/diff-rows';
import {
  PARTIAL_OUTPUT_HEADING,
  SUBAGENT_MAX_TOKENS_REASON,
  SUBAGENT_MAX_TOKENS_TEXT,
  SUBAGENT_MAX_TOKENS_PARTIAL_TEXT,
} from '@/features/tool/max-tokens-view';
import { ABORTED_BEFORE_DISPATCH_CODE } from '@/features/question/view';
import { Transcript } from '@/features/transcript/transcript';
import { axeViolations } from '@/test/axe';

/** 工具卡。四格狀態怎麼從日誌定出來在 `@nexus/wire` 與 harness 的測試裡；這裡只驗畫出來的。 */

afterEach(cleanup);

/**
 * #1682 起是 SG 的 `StepRow`：收著那一行的 label（標題加摘要）是按鈕裡第一個 span，一段字；SG 的明細框用標題當 `pre` 的名稱
 * （patch `0019`：「參數」「結果」「錯誤」），參數框與結果框畫面上不寫標題（patch `0028`）。
 */
const rowLabel = (card: HTMLElement = screen.getByTestId('tool-entry')) =>
  card.querySelector('[data-slot="step-row"] > button > span')?.textContent;

/** SG `DiffView` 畫出來的每一行（#1685 B）：vendor 每行一個 div，空行畫成一個空白。 */
const diffLines = (root: ParentNode = document) =>
  [...root.querySelectorAll('[data-slot="diff-view"] > div')].map((line) => line.textContent);

function tool(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: 'tool',
    id: 'tool-1',
    callId: 'call-1',
    name: 'read_file',
    input: '{"file_path":"src/App.tsx"}',
    status: 'done',
    attribution: { kind: 'root' },
    ...overrides,
  };
}

describe('工具卡', () => {
  it.each([
    ['running', '執行中'],
    ['suspended', '等你回答'],
    ['done', '完成'],
    ['failed', '失敗'],
  ] as const)('四格狀態各自的字：%s → %s', (status, label) => {
    render(<ToolCard entry={tool({ status })} />);
    const card = screen.getByTestId('tool-entry');
    expect(card.getAttribute('data-status')).toBe(status);
    expect(within(card).getByText(label)).toBeTruthy();
  });

  it('收著一行：專屬標題、參數摘要，不寫原始工具名；展開看排好的參數（SG 的參數框）', () => {
    render(<ToolCard entry={tool({ name: 'echo', input: '{"message":"嗨"}' })} />);
    const trigger = screen.getByRole('button', { name: /回聲/ });
    expect(rowLabel()).toBe('回聲 嗨');
    expect(trigger.querySelector('code')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByLabelText('參數')).toBeNull();

    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByLabelText('參數').textContent).toBe('{\n  "message": "嗨"\n}');
  });

  it('失敗時收著那一行就是錯誤的第一行，展開看全文', () => {
    render(<ToolCard entry={tool({ status: 'failed', error: '人拒絕了這次呼叫\n第二行細節' })} />);
    const trigger = screen.getByRole('button', { name: /讀取/ });
    expect(trigger.textContent).toContain('人拒絕了這次呼叫');
    expect(trigger.textContent).not.toContain('第二行細節');
    fireEvent.click(trigger);
    expect(screen.getByText(/第二行細節/)).toBeTruthy();
  });

  it('子代理的工具帶歸屬；未歸屬照講', () => {
    render(
      <>
        <ToolCard
          entry={tool({ attribution: { kind: 'subagent', name: 'writer', callId: 'call-0' } })}
        />
        <ToolCard
          entry={tool({ id: 't2', attribution: { kind: 'unattributed', namespace: ['tools:x'] } })}
        />
      </>,
    );
    expect(screen.getByText('子代理 writer')).toBeTruthy();
    expect(screen.getByText('未歸屬的子代理')).toBeTruthy();
  });

  it('狀態變化不唸：卡片裡沒有 live region', () => {
    const { container } = render(<ToolCard entry={tool({ status: 'running' })} />);
    expect(container.querySelector('[aria-live], [role="status"], [role="alert"]')).toBeNull();
  });
});

describe('對話流裡的工具卡', () => {
  function state(entries: ToolEntry[]): ConversationState {
    return { ...emptyConversation(), status: 'running', entries };
  }

  it('含工具卡（收著與展開）的對話流過 axe', async () => {
    const { container } = render(
      <Transcript
        state={state([
          tool({ id: 'a', status: 'running', name: 'execute', input: '{"command":"pnpm test"}' }),
          tool({
            id: 'b',
            status: 'failed',
            error: '沒有這個檔',
            attribution: { kind: 'subagent', name: 'writer', callId: 'call-0' },
          }),
          tool({ id: 'c', name: 'mcp__github__create_issue', input: '{"title":"壞了"}' }),
        ])}
        isFresh={() => false}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /正在執行 pnpm test/ }));
    expect(await axeViolations(container)).toEqual([]);
  });

  it('停在提問時被停止：等人回答時就在畫面上的那張卡，翻成停止的那一刻打開（實跑抓到的）', () => {
    const ask = {
      name: 'ask_user_question',
      input: JSON.stringify({ questions: [{ id: 'd', question: '哪一天？' }] }),
    };
    const view = render(<ToolCard entry={tool({ ...ask, status: 'suspended' })} />);
    const card = screen.getByTestId('tool-entry');
    const trigger = within(card).getByRole('button', { name: /提問/ });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    view.rerender(
      <ToolCard
        entry={tool({
          ...ask,
          status: 'failed',
          error: 'Error: tool call aborted before dispatch',
          errorCode: ABORTED_BEFORE_DISPATCH_CODE,
        })}
      />,
    );
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(within(card).getByText('哪一天？')).toBeTruthy();
    expect(rowLabel(card)).toBe('提問 已停止，請直接打字回覆');
    expect(within(trigger).getByText('已停止')).toBeTruthy();
  });

  it('被中止的工具（#2247）：徽章不是危險色，模型看的字不上畫面', () => {
    render(
      <ToolCard
        entry={tool({
          name: 'echo',
          status: 'failed',
          error: 'Error: tool call aborted',
          errorCode: 'ABORTED',
        })}
      />,
    );
    const badge = screen.getByText('已停止');
    expect(badge.getAttribute('data-variant')).not.toBe('destructive');
    expect(document.body.textContent).not.toContain('tool call aborted');
  });

  describe('答完的提問卡（§4.3）', () => {
    const ask = tool({
      name: 'ask_user_question',
      input: JSON.stringify({
        questions: [
          { id: 'day', question: '哪一天？', options: [{ label: '週一' }, { label: '週二' }] },
          { id: 'food', question: '要準備什麼？', multi_select: true },
        ],
      }),
    });

    /** 成功的 `ask_user_question` 回的那一段（`ToolEntry.text`）。 */
    const answersText = (answers: unknown) => JSON.stringify({ answers });

    const ANSWERS = [
      { id: 'day', selected: ['週二'] },
      { id: 'food', selected: ['茶'], custom: '氣泡水' },
    ];

    it('線上帶著答案（#439）：收著講答了幾題，展開逐題「問題 → 回答」，不畫參數原文', () => {
      render(<ToolCard entry={{ ...ask, text: answersText(ANSWERS) }} />);
      const card = screen.getByTestId('tool-entry');
      expect(rowLabel(card)).toBe('提問 已回答 2/2 題');
      fireEvent.click(within(card).getByRole('button', { name: /提問/ }));
      expect(
        within(card)
          .getAllByTestId('question-row')
          .map((row) => row.textContent),
      ).toEqual(['哪一天？→ 回答：週二', '要準備什麼？→ 回答：茶、氣泡水']);
      expect(card.textContent).not.toContain('"questions"');
      expect(within(card).queryByText(/讀不出來|對不起來/)).toBeNull();
    });

    it('跳過的那題不算答了：講 1/2，那一行寫「（跳過）」', () => {
      const text = answersText([
        { id: 'day', selected: ['週二'] },
        { id: 'food', selected: [] },
      ]);
      render(<ToolCard entry={{ ...ask, text }} />);
      const card = screen.getByTestId('tool-entry');
      expect(rowLabel(card)).toBe('提問 已回答 1/2 題');
      fireEvent.click(within(card).getByRole('button', { name: /提問/ }));
      expect(
        within(card)
          .getAllByTestId('question-row')
          .map((row) => row.textContent),
      ).toEqual(['哪一天？→ 回答：週二', '要準備什麼？→ 回答：（跳過）']);
    });

    it('沒有 text 的舊日誌：退回本地那一則答案', () => {
      render(
        <ToolCard
          entry={ask}

          answer={{ kind: 'answer', id: 'answer-q', answers: ANSWERS }}
        />,
      );
      const card = screen.getByTestId('tool-entry');
      expect(rowLabel(card)).toBe('提問 已回答 2/2 題');
      fireEvent.click(within(card).getByRole('button', { name: /提問/ }));
      expect(
        within(card)
          .getAllByTestId('question-row')
          .map((row) => row.textContent),
      ).toEqual(['哪一天？→ 回答：週二', '要準備什麼？→ 回答：茶、氣泡水']);
    });

    it('兩份都在時以線上那份為準：本地那則不會蓋掉它', () => {
      render(
        <ToolCard
          entry={{ ...ask, text: answersText(ANSWERS) }}

          answer={{
            kind: 'answer',
            id: 'answer-q',
            answers: [
              { id: 'day', selected: ['週一'] },
              { id: 'food', selected: ['咖啡'] },
            ],
          }}
        />,
      );
      const card = screen.getByTestId('tool-entry');
      fireEvent.click(within(card).getByRole('button', { name: /提問/ }));
      expect(card.textContent).toContain('週二');
      expect(card.textContent).not.toContain('週一→');
    });

    it('結果文字被截過（頭尾還在、中間沒了）：退回「已回答 N 題」，講明讀不出來', () => {
      // harness 超過上限（`#settings/tool-text` 那一列的 `maxBytes`，預設 50000）時取頭尾各半（`harness/apps/harness/src/tool-result-text.ts`）：
      // 開頭 `{"answers":[`、結尾 `]}` 都還在，所以只看頭尾字元會把它當成完整的 JSON。
      const whole = answersText(ANSWERS);
      const truncated = `${whole.slice(0, 14)}\n…（中間 40000 個位元組沒有送出來）\n${whole.slice(-14)}`;
      expect(truncated.startsWith('{')).toBe(true);
      expect(truncated.endsWith('}')).toBe(true);

      render(<ToolCard entry={{ ...ask, text: truncated }} />);
      const card = screen.getByTestId('tool-entry');
      expect(rowLabel(card)).toBe('提問 已回答 2 題');
      fireEvent.click(within(card).getByRole('button', { name: /提問/ }));
      expect(within(card).getAllByTestId('question-row')).toHaveLength(2);
      expect(within(card).getByText('週一')).toBeTruthy();
      expect(within(card).queryByText(/→/)).toBeNull();
      expect(
        within(card).getByText('這次的答案讀不出來：結果文字太長被截過，或不是預期的形狀。'),
      ).toBeTruthy();
    });

    it('答案與題目對不起來：只列題目，講明對不起來', () => {
      const text = answersText([
        { id: 'day', selected: ['週二'] },
        { id: '別的', selected: ['茶'] },
      ]);
      render(<ToolCard entry={{ ...ask, text }} />);
      const card = screen.getByTestId('tool-entry');
      expect(rowLabel(card)).toBe('提問 已回答 2/2 題');
      fireEvent.click(within(card).getByRole('button', { name: /提問/ }));
      expect(within(card).queryByText(/→/)).toBeNull();
      expect(within(card).getByText('答案和題目對不起來，只列題目。')).toBeTruthy();
    });

    it('兩份都沒有：照樣「已回答 N 題」，展開列題目與選項', () => {
      render(<ToolCard entry={ask} />);
      const card = screen.getByTestId('tool-entry');
      expect(rowLabel(card)).toBe('提問 已回答 2 題');
      fireEvent.click(within(card).getByRole('button', { name: /提問/ }));
      expect(within(card).getAllByTestId('question-row')).toHaveLength(2);
      expect(within(card).getByText('週一')).toBeTruthy();
      expect(within(card).queryByText(/→/)).toBeNull();
      expect(
        within(card).getByText('這次的答案讀不出來：結果文字太長被截過，或不是預期的形狀。'),
      ).toBeTruthy();
    });

    it('還沒答完：收著講第一題與題數，不是參數 JSON（#409 第一刀留下的）', () => {
      render(<ToolCard entry={{ ...ask, status: 'suspended' }} />);
      expect(rowLabel()).toBe('提問 哪一天？（共 2 題）');
    });
  });
});

describe('交付檔案的工具卡（#441 第一刀）', () => {
  const present = tool({
    name: 'present',
    input: JSON.stringify({
      files: [{ path: 'out/report.md', description: '這週的週報' }, { path: 'data/report.md' }],
    }),
  });

  it('收著講檔名與總數，展開逐個列檔名、完整路徑、說明，不畫參數原文', () => {
    render(<ToolCard entry={present} />);
    const card = screen.getByTestId('tool-entry');
    const trigger = within(card).getByRole('button', { name: /交付檔案/ });
    expect(trigger.textContent).toContain('report.md、report.md（共 2 個）');
    fireEvent.click(trigger);
    expect(
      within(card)
        .getAllByTestId('presented-file')
        .map((row) => row.textContent),
    ).toEqual(['report.mdout/report.md這週的週報', 'report.mddata/report.md']);
    expect(card.textContent).not.toContain('"files"');
  });

  it('參數還是半截（串流中）：退回通用卡，原文照樣看得到', () => {
    render(
      <ToolCard
        entry={tool({ name: 'present', input: '{"files":[{"path":"out/re', status: 'running' })}
      />,
    );
    const card = screen.getByTestId('tool-entry');
    expect(within(card).queryAllByTestId('presented-file')).toHaveLength(0);
    fireEvent.click(within(card).getByRole('button', { name: /交付檔案/ }));
    expect(screen.queryByLabelText('參數')?.textContent).toContain('out/re');
  });

  it('被拒（檔案不存在）：照一般失敗畫，收著是錯誤的第一行', () => {
    render(
      <ToolCard
        entry={{
          ...present,
          status: 'failed',
          error: 'Error: Cannot present out/report.md: file not found.',
        }}
      />,
    );
    const trigger = screen.getByRole('button', { name: /交付檔案/ });
    expect(trigger.textContent).toContain('file not found');
    expect(within(trigger).getByText('失敗')).toBeTruthy();
  });

  it('展開的交付卡過 axe', async () => {
    const { container } = render(<ToolCard entry={present} />);
    fireEvent.click(screen.getByRole('button', { name: /交付檔案/ }));
    expect(await axeViolations(container)).toEqual([]);
  });
});

describe('待辦清單的工具卡（#575）', () => {
  const todo = tool({
    name: 'todo_write',
    input: JSON.stringify({
      todos: [
        { content: '讀規格', status: 'completed' },
        { content: '寫測試', status: 'in_progress' },
        { content: '跑突變', status: 'in_progress' },
        { content: '開 PR', status: 'pending' },
      ],
    }),
  });

  it('收著講「完成數/總數 · 進行中那一項」，其餘同時進行的另起一格；展開逐項列快照，不畫參數原文', () => {
    render(<ToolCard entry={todo} />);
    const card = screen.getByTestId('tool-entry');
    const trigger = within(card).getByRole('button', { name: /更新待辦/ });
    expect(trigger.textContent).toContain('1/4 完成 · 寫測試');
    // 「+1」不接在會被截斷的那一格（SG 的 label）裡：窄的時候最先被截掉的就是它。它在 trailing 槽，不縮。
    const extra = within(trigger).getByTestId('todo-extra');
    expect(extra.textContent).toBe('+1，另有 1 項進行中');
    expect(extra.closest('.truncate')).toBeNull();
    expect(extra.parentElement).toBe(trigger);
    expect(extra.classList.contains('shrink-0')).toBe(true);
    fireEvent.click(trigger);
    expect(
      within(card)
        .getAllByTestId('todo-item')
        .map((row) => [row.getAttribute('data-status'), row.textContent]),
    ).toEqual([
      ['completed', '已完成：讀規格'],
      ['in_progress', '進行中：寫測試'],
      ['in_progress', '進行中：跑突變'],
      ['pending', '待處理：開 PR'],
    ]);
    expect(card.textContent).not.toContain('"todos"');
    // 快照不閃：歷史裡的「進行中」不代表現在還在跑（面板那一份才看這一輪在不在跑）。
    expect(card.querySelector('.text-shimmer')).toBeNull();
  });

  it('只有一項在進行：沒有「+N」那一格', () => {
    render(
      <ToolCard
        entry={tool({
          name: 'todo_write',
          input: JSON.stringify({ todos: [{ content: '寫測試', status: 'in_progress' }] }),
        })}
      />,
    );
    expect(screen.queryByTestId('todo-extra')).toBeNull();
  });

  it('清空清單：收著與展開都講清單是空的', () => {
    render(<ToolCard entry={tool({ name: 'todo_write', input: '{"todos":[]}' })} />);
    const trigger = screen.getByRole('button', { name: /更新待辦/ });
    expect(trigger.textContent).toContain('清單是空的');
    fireEvent.click(trigger);
    expect(screen.getByText('清單是空的。')).toBeTruthy();
    expect(screen.queryAllByTestId('todo-item')).toHaveLength(0);
  });

  it('參數還是半截（串流中）：退回通用卡，原文照樣看得到', () => {
    render(
      <ToolCard
        entry={tool({ name: 'todo_write', input: '{"todos":[{"content":"讀', status: 'running' })}
      />,
    );
    const card = screen.getByTestId('tool-entry');
    fireEvent.click(within(card).getByRole('button', { name: /更新待辦/ }));
    expect(within(card).queryAllByTestId('todo-item')).toHaveLength(0);
    expect(screen.queryByLabelText('參數')?.textContent).toContain('"content"');
  });

  it('被工具本體拒絕（內容重複）：照一般失敗畫，收著是錯誤的第一行', () => {
    render(
      <ToolCard
        entry={tool({
          name: 'todo_write',
          input: JSON.stringify({
            todos: [
              { content: '讀規格', status: 'in_progress' },
              { content: '讀規格', status: 'in_progress' },
            ],
          }),
          status: 'failed',
          error: 'Error: invalid todos: duplicate content "讀規格"',
        })}
      />,
    );
    const trigger = screen.getByRole('button', { name: /更新待辦/ });
    expect(trigger.textContent).toContain('duplicate content');
    expect(within(trigger).getByText('失敗')).toBeTruthy();
    // 被拒時「+N」不畫：收著那一格講的是錯誤，不是清單。
    expect(within(trigger).queryByTestId('todo-extra')).toBeNull();
  });

  it('子代理寫的：同一張卡，帶歸屬', () => {
    render(
      <ToolCard
        entry={{ ...todo, attribution: { kind: 'subagent', name: 'researcher', callId: 'task-1' } }}
      />,
    );
    const trigger = screen.getByRole('button', { name: /更新待辦/ });
    expect(trigger.textContent).toContain('1/4 完成 · 寫測試');
    expect(trigger.textContent).toContain('子代理 researcher');
  });

  it('展開的待辦卡過 axe', async () => {
    const { container } = render(<ToolCard entry={todo} />);
    fireEvent.click(screen.getByRole('button', { name: /更新待辦/ }));
    expect(await axeViolations(container)).toEqual([]);
  });
});

/** #601：通用卡畫結果、單檔工具只畫結果、寫檔／改檔畫 diff。規則在 `shared/lib/tool-output.ts`、`shared/lib/tool-diff.ts`。 */
describe('工具卡的結果與 diff', () => {
  const lines = (count: number) =>
    Array.from({ length: count }, (_, index) => `第 ${index + 1} 行`).join('\n');

  function expand(name: RegExp) {
    fireEvent.click(screen.getByRole('button', { name }));
  }

  it('通用卡：參數、結果都畫', () => {
    render(
      <ToolCard entry={tool({ name: 'echo', input: '{"message":"嗨"}', text: 'echo: 嗨' })} />,
    );
    expand(/回聲/);
    expect(screen.getByLabelText('參數').textContent).toContain('"message": "嗨"');
    expect(screen.getByLabelText('結果').textContent).toBe('echo: 嗨');
  });

  it.each(['ls', 'read_file', 'glob', 'grep', 'write_file', 'edit_file'])(
    '%s 展開只畫結果，不畫參數',
    (name) => {
      render(
        <ToolCard
          entry={tool({ name, input: '{"file_path":"a.ts","pattern":"x"}', text: '結果文字' })}
        />,
      );
      fireEvent.click(screen.getByRole('button', { expanded: false }));
      expect(screen.queryByLabelText('參數')).toBeNull();
      expect(screen.getByLabelText('結果').textContent).toBe('結果文字');
    },
  );

  it.each(['task', 'mcp__github__create_issue'])('%s 參數、結果都畫', (name) => {
    render(
      <ToolCard entry={tool({ name, input: '{"code":"1+1","description":"算"}', text: '2' })} />,
    );
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.queryByLabelText('參數')).not.toBeNull();
    expect(screen.getByLabelText('結果').textContent).toBe('2');
  });

  it('沒有結果文字就不畫空的結果區塊', () => {
    render(<ToolCard entry={tool({ name: 'echo', input: '{"message":"嗨"}' })} />);
    expand(/回聲/);
    expect(screen.queryByLabelText('結果')).toBeNull();
    expect(screen.queryByLabelText('參數')).not.toBeNull();
  });

  it('只畫結果的工具還沒有結果時講一聲；結束了也沒有就講沒有（SG 不會因此把這一列停用）', () => {
    const { unmount } = render(<ToolCard entry={tool({ status: 'running' })} />);
    expect(screen.getByRole('button').hasAttribute('disabled')).toBe(false);
    expand(/讀取/);
    expect(screen.queryByLabelText('結果')).toBeNull();
    expect(screen.getByText('還沒有結果。')).toBeTruthy();
    unmount();

    render(<ToolCard entry={tool()} />);
    expand(/讀取/);
    expect(screen.getByText('沒有結果文字。')).toBeTruthy();
  });

  it('該畫參數卻是空的：講沒有參數', () => {
    render(<ToolCard entry={tool({ name: 'echo', input: '' })} />);
    expand(/回聲/);
    expect(screen.queryByLabelText('參數')).toBeNull();
    expect(screen.getByText('沒有參數。')).toBeTruthy();
  });

  it('失敗時紅字照舊，同一串字不畫第二次', () => {
    const error = 'Error: File not found: a.ts';
    render(<ToolCard entry={tool({ name: 'echo', status: 'failed', text: error, error })} />);
    expand(/回聲/);
    expect(screen.queryByLabelText('結果')).toBeNull();
    expect(screen.getAllByText(error, { selector: 'pre' })).toHaveLength(1);
  });

  it('超過 200 行：畫頭尾各 100 行，中間一行講沒畫幾行；200 行不切', () => {
    const { unmount } = render(<ToolCard entry={tool({ name: 'echo', text: lines(200) })} />);
    expand(/回聲/);
    expect(screen.getByLabelText('結果').textContent).toBe(lines(200));
    unmount();

    // 頭、省略說明、尾組成一段（SG 的結果框只收一段字），說明自成一行。
    render(<ToolCard entry={tool({ name: 'echo', text: lines(201) })} />);
    expand(/回聲/);
    const rows = (screen.getByLabelText('結果').textContent ?? '').split('\n');
    expect(rows).toHaveLength(201);
    expect(rows[0]).toBe('第 1 行');
    expect(rows[99]).toBe('第 100 行');
    expect(rows[100]).toBe('⋯ 中間 1 行沒畫 ⋯');
    expect(rows[101]).toBe('第 102 行');
    expect(rows[200]).toBe('第 201 行');
  });

  it('幾千行的結果展開後畫出來的行數不超過上限', () => {
    render(<ToolCard entry={tool({ name: 'echo', text: lines(5000) })} />);
    expand(/回聲/);
    const text = screen.getByLabelText('結果').textContent ?? '';
    // 頭 100、尾 100，加中間那一行說明。
    expect(text.split('\n')).toHaveLength(201);
    expect(text.split('\n')[100]).toBe('⋯ 中間 4800 行沒畫 ⋯');
  });

  it('參數超過字元上限：畫頭尾、中間一行講沒畫幾個字；沒超過就原樣（#958）', () => {
    const small = JSON.stringify({ message: '嗨' });
    const { unmount } = render(
      <ToolCard entry={tool({ name: 'echo', input: small, text: 'echo: 嗨' })} />,
    );
    expand(/回聲/);
    expect(screen.getByLabelText('參數').textContent).toBe('{\n  "message": "嗨"\n}');
    unmount();

    const message = `${'頭'.repeat(15_000)}${'麻'.repeat(7)}${'尾'.repeat(15_000)}`;
    const input = JSON.stringify({ message, extra: 1 });
    render(<ToolCard entry={tool({ name: 'echo', input, text: '收到' })} />);
    expand(/回聲/);
    // 頭、說明、尾組成一段：說明自成一行（SG 的參數框只收一段字）。
    const shown = screen.getByLabelText('參數').textContent ?? '';
    const omitted = /\n(⋯ 中間 (\d+) 字沒畫 ⋯)\n/.exec(shown);
    expect(omitted).not.toBeNull();
    const [head, tail] = shown.split(omitted![0]);
    expect(shown).not.toContain('麻');
    // 畫出來的字加上說明裡的數字，剛好是排好的 JSON 的長度。
    const total = JSON.stringify(JSON.parse(input), null, 2).length;
    expect(head!.length + tail!.length + Number(omitted![2])).toBe(total);
    expect(head!.startsWith('{\n  "message": "頭')).toBe(true);
    expect(tail!.endsWith('"extra": 1\n}')).toBe(true);
  });

  it('參數還在串流、已經超過上限時也頭尾加說明，不拋錯（#958）', () => {
    const input = JSON.stringify({ message: 'x'.repeat(50_000) });
    render(<ToolCard entry={tool({ name: 'echo', input, status: 'running' })} />);
    expand(/回聲/);
    expect(screen.getByLabelText('參數').textContent).toMatch(/\n⋯ 中間 \d+ 字沒畫 ⋯\n/);
  });

  it('收合那一行摘要不會把整串超長的參數放進 DOM（#958）', () => {
    const input = JSON.stringify({ message: 'm'.repeat(527_000) });
    render(<ToolCard entry={tool({ name: 'echo', input, text: 'ok' })} />);
    // 沒展開：卡片上所有文字加起來遠小於參數本身。
    expect(screen.getByTestId('tool-entry').textContent?.length).toBeLessThan(2_000);
  });

  it('一行超長的結果（行數沒超過）也有字元上限：畫頭尾各半，中間一行講沒畫幾個字（#950）', () => {
    const text = `${'頭'.repeat(10_000)}${'麻'.repeat(7)}${'尾'.repeat(10_000)}`;
    render(<ToolCard entry={tool({ name: 'echo', text })} />);
    expand(/回聲/);
    const drawn = screen.getByLabelText('結果').textContent ?? '';
    expect(drawn).toBe(`${'頭'.repeat(10_000)}\n⋯ 中間 7 字沒畫 ⋯\n${'尾'.repeat(10_000)}`);
  });

  describe('write_file', () => {
    const write = tool({
      name: 'write_file',
      input: JSON.stringify({ file_path: '/notes.md', content: `${lines(12)}\n` }),
      text: 'Successfully wrote to /notes.md',
    });

    it('收著那一行接 +N −0', () => {
      render(<ToolCard entry={write} />);
      const trigger = screen.getByRole('button', { name: /寫入檔案/ });
      expect(trigger.textContent).toContain('+12');
      expect(trigger.textContent).toContain('−0');
      // 名稱裡行數只唸一次：看得見的「+12 −0」是 aria-hidden，唸的是 sr-only 那一段。
      const named = screen.getByRole('button', {
        name: (name) => /寫入檔案/.test(name) && name.match(/新增 12 行，刪除 0 行/g)?.length === 1,
      });
      expect(named).toBe(trigger);
      expect(screen.queryByRole('button', { name: /[+−]\d/ })).toBeNull();
    });

    it('展開是 SG 的 DiffView：路徑一列、不帶數字的 @@、整檔新增，照 SG 全部畫出來（不再收成 9 列）', () => {
      render(<ToolCard entry={write} />);
      expand(/寫入檔案/);
      const rows = diffLines();
      expect(rows).toHaveLength(14);
      expect(rows.slice(0, 3)).toEqual(['diff --git a/notes.md b/notes.md', '@@', '+第 1 行']);
      expect(rows.at(-1)).toBe('+第 12 行');
      expect(rows.some((row) => /@@ -\d/.test(row ?? ''))).toBe(false);
      expect(screen.queryByLabelText('結果')).toBeNull();
      // 可以停焦點、有名稱（patch 0024，X5）：寬的行要靠鍵盤橫向捲。
      const view = screen.getByRole('generic', { name: '改動內容' });
      expect(view.getAttribute('data-slot')).toBe('diff-view');
      expect(view.tabIndex).toBe(0);
    });

    it('覆寫舊檔（meta 帶 diffs）：畫跟舊檔比的 diff，不是整檔新增', () => {
      const meta = {
        operation: 'update',
        diffs: [{ path: '/notes.md', oldText: '第 1 行\n舊的\n', newText: '第 1 行\n新的\n' }],
      };
      render(<ToolCard entry={{ ...write, meta }} />);
      const trigger = screen.getByRole('button', { name: /寫入檔案/ });
      expect(trigger.textContent).toContain('+1');
      expect(trigger.textContent).toContain('−1');
      fireEvent.click(trigger);
      expect(diffLines()).toEqual([
        'diff --git a/notes.md b/notes.md',
        '@@',
        ' 第 1 行',
        '-舊的',
        '+新的',
      ]);
    });

    it('新建（meta 的 diffs 是空的）：照舊畫參數算的整檔新增', () => {
      render(<ToolCard entry={{ ...write, meta: { operation: 'create', diffs: [] } }} />);
      expect(screen.getByRole('button', { name: /寫入檔案/ }).textContent).toContain('+12');
    });

    it('執行中也畫', () => {
      render(<ToolCard entry={{ ...write, status: 'running', text: undefined }} />);
      expand(/寫入檔案/);
      expect(diffLines()).toContain('+第 1 行');
    });

    it('失敗時退回通用卡：沒有 diff、沒有 +N −M、紅字', () => {
      const error = 'Error: permission denied';
      render(<ToolCard entry={{ ...write, status: 'failed', text: error, error }} />);
      const trigger = screen.getByRole('button', { name: /寫入檔案/ });
      expect(trigger.textContent).not.toContain('+12');
      fireEvent.click(trigger);
      expect(document.querySelector('[data-slot="diff-view"]')).toBeNull();
      expect(screen.getAllByText(error, { selector: 'pre' })).toHaveLength(1);
    });

    it('參數欄位不對時退回通用卡，不畫半套', () => {
      render(
        <ToolCard
          entry={{ ...write, input: JSON.stringify({ file_path: '/notes.md', content: 42 }) }}
        />,
      );
      const trigger = screen.getByRole('button', { name: /寫入檔案/ });
      expect(trigger.textContent).not.toMatch(/\+\d/);
      fireEvent.click(trigger);
      expect(document.querySelector('[data-slot="diff-view"]')).toBeNull();
      expect(screen.getByLabelText('結果').textContent).toBe('Successfully wrote to /notes.md');
    });
  });

  describe('edit_file', () => {
    const edit = tool({
      name: 'edit_file',
      input: JSON.stringify({
        file_path: '/a.ts',
        old_string: 'const a = 1;',
        new_string: 'const a = 2;',
      }),
      status: 'running',
    });

    it('執行中（包括停在核准點）畫 old_string → new_string，收著接 +1 −1', () => {
      render(<ToolCard entry={edit} />);
      const trigger = screen.getByRole('button', { name: /編輯檔案/ });
      expect(trigger.textContent).toContain('+1');
      expect(trigger.textContent).toContain('−1');
      fireEvent.click(trigger);
      expect(diffLines()).toEqual([
        'diff --git a/a.ts b/a.ts',
        '@@',
        '-const a = 1;',
        '+const a = 2;',
      ]);
    });

    const replaced = "Successfully replaced 2 instance(s) of the string in '/a.ts'";
    /** harness 的 `DiffResultMeta`：`replace_all` 改了兩處，各帶上下文。 */
    const applied = {
      diffs: [
        { path: '/a.ts', oldText: 'x\nconst a = 1;\ny\n', newText: 'x\nconst a = 2;\ny\n' },
        { path: '/a.ts', oldText: 'p\nconst a = 1;\nq\n', newText: 'p\nconst a = 2;\nq\n' },
      ],
    };

    it('結束之後沒有 meta（格式 16 以前的日誌、超過上限）：退回通用卡的結果', () => {
      render(<ToolCard entry={{ ...edit, status: 'done', text: replaced }} />);
      const trigger = screen.getByRole('button', { name: /編輯檔案/ });
      expect(trigger.textContent).not.toContain('+1');
      fireEvent.click(trigger);
      expect(document.querySelector('[data-slot="diff-view"]')).toBeNull();
      expect(screen.getByLabelText('結果').textContent).toContain('Successfully replaced');
    });

    it('結束之後有 meta：畫實際套用的每一段，收著接合計的 +2 −2', () => {
      render(<ToolCard entry={{ ...edit, status: 'done', text: replaced, meta: applied }} />);
      const trigger = screen.getByRole('button', { name: /編輯檔案/ });
      expect(trigger.textContent).toContain('+2');
      expect(trigger.textContent).toContain('−2');
      fireEvent.click(trigger);
      // 同一個檔的第二段只多一列 @@，不重複路徑（#1685 B.2）。
      expect(diffLines()).toEqual([
        'diff --git a/a.ts b/a.ts',
        '@@',
        ' x',
        '-const a = 1;',
        '+const a = 2;',
        ' y',
        '@@',
        ' p',
        '-const a = 1;',
        '+const a = 2;',
        ' q',
      ]);
      expect(screen.queryByLabelText('結果')).toBeNull();
    });

    it('更正幀補上 meta：同一張卡從通用卡換成 diff', () => {
      const done = { ...edit, status: 'done' as const, text: replaced };
      const view = render(<ToolCard entry={done} />);
      fireEvent.click(screen.getByRole('button', { name: /編輯檔案/ }));
      expect(document.querySelector('[data-slot="diff-view"]')).toBeNull();
      view.rerender(<ToolCard entry={{ ...done, meta: applied }} />);
      expect(diffLines()).toContain('+const a = 2;');
      expect(screen.queryByLabelText('結果')).toBeNull();
    });

    it('失敗時紅字', () => {
      const error = 'Error: String not found in file';
      render(<ToolCard entry={{ ...edit, status: 'failed', text: error, error }} />);
      const trigger = screen.getByRole('button', { name: /編輯檔案/ });
      expect(trigger.textContent).toContain(error);
      fireEvent.click(trigger);
      expect(document.querySelector('[data-slot="diff-view"]')).toBeNull();
    });
  });

  it('展開的 diff 與結果過 axe', async () => {
    const { container } = render(
      <>
        <ToolCard
          entry={tool({
            name: 'write_file',
            input: JSON.stringify({ file_path: '/n.md', content: lines(20) }),
          })}
        />
        <ToolCard entry={tool({ id: 'tool-2', name: 'echo', text: lines(300) })} />
      </>,
    );
    for (const trigger of screen.getAllByRole('button', { expanded: false })) {
      fireEvent.click(trigger);
    }
    expect(await axeViolations(container)).toEqual([]);
  });
});

describe('讀檔卡與搜尋卡（#625）', () => {
  function expand(name: RegExp) {
    fireEvent.click(screen.getByRole('button', { name }));
  }
  const readLines = (from: number, count: number) =>
    Array.from({ length: count }, (_, at) => ({
      number: from + at,
      text: `const v${from + at} = 0;`,
    }));
  const read = (lines: { number: number; text: string }[], totalLines: number) =>
    tool({
      input: JSON.stringify({ file_path: '/src/a.ts', offset: (lines[0]?.number ?? 1) - 1 }),
      text: '（deepagents 格式的結果文字）',
      meta: { path: '/src/a.ts', offset: lines[0]?.number ?? 1, lines, totalLines, lang: 'ts' },
    });

  it('讀檔：行號從 meta 取，標頭講讀到哪裡與語言，不畫結果文字', () => {
    render(<ToolCard entry={read(readLines(21, 3), 90)} />);
    expand(/讀取/);
    const card = screen.getByTestId('tool-read');
    expect(within(card).getByText('/src/a.ts')).toBeTruthy();
    expect(within(card).getByTestId('tool-read-window').textContent).toBe('第 21–23 行，共 90 行');
    expect(within(card).getByText('ts')).toBeTruthy();
    const numbers = [...card.querySelectorAll('[data-read-line]')].map((row) =>
      row.getAttribute('data-read-line'),
    );
    expect(numbers).toEqual(['21', '22', '23']);
    expect(screen.queryByLabelText('結果')).toBeNull();
  });

  it('讀檔：有上色（ts 是開機就載的文法）', () => {
    render(<ToolCard entry={read(readLines(1, 1), 1)} />);
    expand(/讀取/);
    const row = screen.getByTestId('tool-read').querySelector('[data-read-line="1"]');
    expect(row?.querySelectorAll('span[style]').length).toBeGreaterThan(1);
  });

  it('讀檔：超過 8 行只畫頭 4 尾 4，中間可以展開', () => {
    render(<ToolCard entry={read(readLines(1, 20), 20)} />);
    expand(/讀取/);
    const card = screen.getByTestId('tool-read');
    const numbers = () =>
      [...card.querySelectorAll('[data-read-line]')].map((row) =>
        row.getAttribute('data-read-line'),
      );
    expect(numbers()).toEqual(['1', '2', '3', '4', '17', '18', '19', '20']);
    expect(screen.queryByTestId('tool-read-window')).toBeNull();
    const toggle = screen.getByTestId('tool-read-toggle');
    expect(toggle.textContent).toBe('展開其餘 12 行');
    fireEvent.click(toggle);
    expect(numbers()).toHaveLength(20);
    expect(toggle.textContent).toBe('收起');
  });

  it('讀檔：更正幀補上 meta，同一張卡從結果文字換成讀檔卡', () => {
    const settled = read(readLines(1, 2), 2);
    const { meta: _meta, ...bare } = settled;
    const view = render(<ToolCard entry={bare} />);
    expand(/讀取/);
    expect(screen.getByLabelText('結果')).toBeTruthy();
    view.rerender(<ToolCard entry={settled} />);
    expect(screen.getByTestId('tool-read')).toBeTruthy();
    expect(screen.queryByLabelText('結果')).toBeNull();
  });

  const grep = (meta: unknown) =>
    tool({
      name: 'grep',
      input: JSON.stringify({ pattern: 'foo', glob: null }),
      text: '（deepagents 格式的結果文字）',
      meta,
    });
  const files = (counts: number[]) =>
    counts.map((count, file) => ({
      path: `/src/f${file}.ts`,
      matches: Array.from({ length: count }, (_, at) => ({
        lineNumber: at + 1,
        line: `foo(${at + 1})`,
      })),
    }));

  it('grep：檔案標題列＋帶行號的命中，截斷時標頭寫「顯示 X／共 N」', () => {
    render(
      <ToolCard
        entry={grep({ shape: 'matches', files: files([1, 2]), truncated: true, total: 50 })}
      />,
    );
    expand(/搜尋/);
    const card = screen.getByTestId('tool-search');
    expect(within(card).getByText('顯示 3／共 50 處符合 · 2 個檔案')).toBeTruthy();
    const rows = [...card.querySelectorAll('[data-search-row]')].map(
      (row) => `${row.getAttribute('data-search-row')}:${row.textContent}`,
    );
    expect(rows).toEqual([
      'file:/src/f0.ts1',
      'match:1: foo(1)',
      'file:/src/f1.ts2',
      'match:1: foo(1)',
      'match:2: foo(2)',
    ]);
    expect(screen.queryByLabelText('結果')).toBeNull();
  });

  it('grep：超過 8 列收在中間，尾段補回檔案標題', () => {
    render(
      <ToolCard
        entry={grep({ shape: 'matches', files: files([3, 6]), truncated: false, total: 9 })}
      />,
    );
    expand(/搜尋/);
    const card = screen.getByTestId('tool-search');
    const rows = () => [...card.querySelectorAll('[data-search-row]')];
    expect(rows()).toHaveLength(8);
    expect(rows()[4]?.textContent).toBe('/src/f1.ts6');
    expect(screen.getByTestId('tool-search-toggle').textContent).toBe('展開其餘 3 列');
    fireEvent.click(screen.getByTestId('tool-search-toggle'));
    expect(rows()).toHaveLength(11);
  });

  it('glob：一列一個路徑；更正幀補上 meta 時換卡', () => {
    const settled = tool({
      name: 'glob',
      input: JSON.stringify({ pattern: '**/*.ts' }),
      text: '/src/a.ts\n/src/b.ts',
      meta: { shape: 'paths', paths: ['/src/a.ts', '/src/b.ts'], truncated: false, total: 2 },
    });
    const { meta: _meta, ...bare } = settled;
    const view = render(<ToolCard entry={bare} />);
    expand(/搜尋|尋找/);
    expect(screen.getByLabelText('結果')).toBeTruthy();
    view.rerender(<ToolCard entry={settled} />);
    const card = screen.getByTestId('tool-search');
    expect(within(card).getByText('2 個路徑')).toBeTruthy();
    expect(
      [...card.querySelectorAll('[data-search-row="path"]')].map((row) => row.textContent),
    ).toEqual(['/src/a.ts', '/src/b.ts']);
  });

  it('ls：超過上限時畫「顯示 X／共 N 個路徑」，不畫給模型看的英文復原句（#948）', () => {
    const paths = Array.from(
      { length: 100 },
      (_, i) => `/many/f${String(i + 1).padStart(3, '0')}.txt`,
    );
    const text = `${paths.join('\n')}\n\n(Showing 100 of 300 entries. Full ls result stored at: /large_tool_results/abc-ls.txt. Use read_file with offset/limit.)`;
    render(
      <ToolCard
        entry={tool({
          name: 'ls',
          input: JSON.stringify({ path: '/many' }),
          text,
          meta: { shape: 'paths', paths, truncated: true, total: 300 },
        })}
      />,
    );
    fireEvent.click(screen.getAllByRole('button')[0] as HTMLElement);
    const card = screen.getByTestId('tool-search');
    expect(within(card).getByText('顯示 100／共 300 個路徑')).toBeTruthy();
    expect(card.querySelectorAll('[data-search-row="path"]').length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain('/large_tool_results/');
    expect(screen.queryByLabelText('結果')).toBeNull();
  });

  it('meta 形狀不對：照舊畫結果文字，不畫半套', () => {
    render(<ToolCard entry={grep({ shape: 'matches', files: 'x', truncated: false, total: 1 })} />);
    expand(/搜尋/);
    expect(screen.queryByTestId('tool-search')).toBeNull();
    expect(screen.getByLabelText('結果')).toBeTruthy();
  });

  it('展開的讀檔卡與搜尋卡過 axe', async () => {
    const { container } = render(
      <>
        <ToolCard entry={read(readLines(1, 20), 40)} />
        <ToolCard
          entry={{
            ...grep({ shape: 'matches', files: files([3, 6]), truncated: true, total: 40 }),
            id: 'tool-2',
          }}
        />
      </>,
    );
    for (const trigger of screen.getAllByRole('button', { expanded: false })) {
      fireEvent.click(trigger);
    }
    expect(await axeViolations(container)).toEqual([]);
  });
});

describe('diff 卡與搜尋卡的畫面字元上限（#961）', () => {
  function expand(name: RegExp) {
    fireEvent.click(screen.getByRole('button', { name }));
  }
  const write = (content: string, meta?: unknown) =>
    tool({
      name: 'write_file',
      input: JSON.stringify({ file_path: '/notes.md', content }),
      text: 'Successfully wrote to /notes.md',
      ...(meta === undefined ? {} : { meta }),
    });
  const grep = (files: { path: string; matches: { lineNumber: number; line: string }[] }[]) =>
    tool({
      name: 'grep',
      input: JSON.stringify({ pattern: 'foo', glob: null }),
      text: '（deepagents 格式的結果文字）',
      meta: { shape: 'matches', files, truncated: false, total: 1 },
    });
  const head = '頭'.repeat(CARD_LINE_MAX_CHARS / 2);
  const tail = '尾'.repeat(CARD_LINE_MAX_CHARS / 2);

  // #1685 B 起 diff 是 SG 的 DiffView，上限在 nexus 層（`components/ui/diff-view.tsx` 的 `capPatch`）：「行」是 patch 的行，
  // 帶 `+`／`-`／空白前綴，`diff --git` 與 `@@` 也算。列上的 +N −M 照全量算（vendor 用 `patchStats(step.patch)`）。
  it('diff：新建檔一行超長，從中間截，頭那段留著 + 號（上色照舊）', () => {
    render(<ToolCard entry={write(`${head}${'麻'.repeat(7)}${tail}`)} />);
    expand(/寫入檔案/);
    // 那一行是「+」加 2,007 字：頭留 1,000（含 +）、尾留 1,000，中間 8 字。
    expect(diffLines()[2]).toBe(`+${head.slice(1)}⋯ 中間 8 字沒畫 ⋯${tail}`);
  });

  it('diff：一行剛好在上限內（含 + 號 2,000 字），原樣畫', () => {
    render(<ToolCard entry={write(`${head}${tail.slice(1)}`)} />);
    expand(/寫入檔案/);
    expect(diffLines()[2]).toBe(`+${head}${tail.slice(1)}`);
    expect(diffLines()).toHaveLength(3);
  });

  it('diff：meta 帶的 diffs 一側超長也一樣收', () => {
    const meta = {
      operation: 'update',
      diffs: [{ path: '/notes.md', oldText: `${head}${'麻'.repeat(3)}${tail}`, newText: '新的' }],
    };
    render(<ToolCard entry={write('新的', meta)} />);
    expand(/寫入檔案/);
    expect(diffLines()).toContain(`-${head.slice(1)}⋯ 中間 4 字沒畫 ⋯${tail}`);
  });

  it(`diff：6,000 行的新檔展開後畫到 ${MAX_RENDERED_LINES} 行，尾端一行講沒畫幾行；列上的 +N 照全量`, () => {
    const content = Array.from({ length: 6000 }, (_, at) => `l${at + 1}`).join('\n');
    render(<ToolCard entry={write(content)} />);
    const trigger = screen.getByRole('button', { name: /寫入檔案/ });
    expect(trigger.textContent).toContain('+6000');
    expect(within(trigger).getByText('新增 6000 行，刪除 0 行')).toBeTruthy();
    fireEvent.click(trigger);
    const rows = diffLines();
    // patch 共 6,002 行（路徑、@@、6,000 行），畫前 5,000 行，剩 1,002 行。
    expect(rows).toHaveLength(MAX_RENDERED_LINES + 1);
    expect(rows[MAX_RENDERED_LINES - 1]).toBe(`+l${MAX_RENDERED_LINES - 2}`);
    expect(rows.at(-1)).toBe('... 還有 1002 行沒畫');
  });

  it('diff：行數沒超過 5000、但全部字元超過整張卡的預算，停在預算處並說明；+N 照全量', () => {
    // 中文 24 字短列（#961 最壞的那一種），總量是預算的三倍，行數仍遠低於 5000（不是行數上限擋的）。
    const count = Math.ceil((CARD_MAX_CHARS * 3) / 25);
    expect(count).toBeLessThan(MAX_RENDERED_LINES);
    const content = Array.from({ length: count }, () => '字'.repeat(24)).join('\n');
    render(<ToolCard entry={write(content)} />);
    const trigger = screen.getByRole('button', { name: /寫入檔案/ });
    expect(trigger.textContent).toContain(`+${count}`);
    fireEvent.click(trigger);
    const rows = diffLines();
    const drawn = rows.length - 1;
    expect(drawn).toBeGreaterThan(100);
    expect(drawn).toBeLessThan(count / 2);
    expect(rows.slice(0, -1).join('').length).toBeLessThanOrEqual(CARD_MAX_CHARS);
    expect(rows.at(-1)).toBe(`... 還有 ${count + 2 - drawn} 行沒畫`);
  });

  it('diff：預算內的行全畫、沒有那一句', () => {
    const content = Array.from({ length: 12 }, (_, at) => `第 ${at + 1} 行`).join('\n');
    render(<ToolCard entry={write(content)} />);
    expand(/寫入檔案/);
    expect(diffLines()).toHaveLength(14);
    expect(diffLines().some((row) => row?.startsWith('...'))).toBe(false);
  });

  it('搜尋：命中行超長，畫頭尾各半，行號與冒號留著', () => {
    const line = `${head}${'麻'.repeat(5)}${tail}`;
    render(
      <ToolCard entry={grep([{ path: '/src/min.js', matches: [{ lineNumber: 1, line }] }])} />,
    );
    expand(/搜尋/);
    const row = screen.getByTestId('tool-search').querySelector('[data-search-row="match"]');
    expect(row?.textContent).toBe(`1: ${head}⋯ 中間 5 字沒畫 ⋯${tail}`);
  });

  it('搜尋：很多短命中，展開後受整張卡的預算限制並說明', () => {
    const count = Math.ceil((CARD_MAX_CHARS * 3) / 36);
    expect(count).toBeLessThan(MAX_RENDERED_LINES);
    const matches = Array.from({ length: count }, (_, at) => ({
      lineNumber: at + 1,
      line: `foo ${'字'.repeat(30)}`,
    }));
    render(<ToolCard entry={grep([{ path: '/src/a.ts', matches }])} />);
    expand(/搜尋/);
    fireEvent.click(screen.getByTestId('tool-search-toggle'));
    const card = screen.getByTestId('tool-search');
    const drawn = card.querySelectorAll('[data-search-row]').length;
    expect(drawn).toBeGreaterThan(100);
    expect(drawn).toBeLessThan(count / 2);
    expect(card.textContent?.length).toBeLessThan(CARD_MAX_CHARS * 1.2);
    expect(card.textContent).toContain(`只顯示前 ${drawn} 列`);
  });
});

describe('讀檔卡收著時不畫內容（#625）', () => {
  it('收著的卡沒有讀檔卡：高亮會走過 meta 的每一行，只在展開時才付', () => {
    render(
      <ToolCard
        entry={tool({
          meta: {
            path: '/a.ts',
            offset: 1,
            lines: [{ number: 1, text: 'const a = 1;' }],
            totalLines: 1,
            lang: 'ts',
          },
        })}
      />,
    );
    expect(screen.queryByTestId('tool-read')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /讀取/ }));
    expect(screen.getByTestId('tool-read')).toBeTruthy();
  });
});

describe('讀檔卡的單列畫面字元上限（#980）', () => {
  const read = (text: string, lang?: string) =>
    tool({
      meta: {
        path: lang === undefined ? '/a.txt' : '/a.ts',
        offset: 1,
        lines: [{ number: 1, text }],
        totalLines: 1,
        ...(lang === undefined ? {} : { lang }),
      },
    });
  const head = '頭'.repeat(CARD_LINE_MAX_CHARS / 2);
  const tail = '尾'.repeat(CARD_LINE_MAX_CHARS / 2);

  it('單列超長：畫頭尾各半，中間一句講沒畫幾個字', () => {
    render(<ToolCard entry={read(`${head}${'麻'.repeat(9)}${tail}`)} />);
    fireEvent.click(screen.getByRole('button', { name: /讀取/ }));
    const row = screen.getByTestId('tool-read').querySelector('[data-read-line="1"]');
    expect(row?.textContent).toBe(`1${head}⋯ 中間 9 字沒畫 ⋯${tail}`);
  });

  it('有高亮語言、單列超長：同樣收，不畫上色的段', () => {
    const code = `const s = "${head}${'麻'.repeat(4)}${tail}";`;
    render(<ToolCard entry={read(code, 'ts')} />);
    fireEvent.click(screen.getByRole('button', { name: /讀取/ }));
    const row = screen.getByTestId('tool-read').querySelector('[data-read-line="1"]');
    expect(screen.getByTestId('card-line-omitted').textContent).toMatch(/^⋯ 中間 \d+ 字沒畫 ⋯$/);
    expect(row?.textContent?.length).toBeLessThan(CARD_LINE_MAX_CHARS + 100);
  });

  it('剛好在上限內：原樣畫、沒有那一句', () => {
    render(<ToolCard entry={read(`${head}${tail}`)} />);
    fireEvent.click(screen.getByRole('button', { name: /讀取/ }));
    expect(screen.queryByTestId('card-line-omitted')).toBeNull();
    expect(screen.getByTestId('tool-read').textContent).toContain(`${head}${tail}`);
  });
});

describe('子代理撞到輸出上限的 task（#608）', () => {
  const HEADLINE = `Error: ${SUBAGENT_MAX_TOKENS_REASON}`;

  function showTask(error: string) {
    render(
      <ToolCard
        entry={tool({
          name: 'task',
          input: '{"description":"寫報告","subagent_type":"worker"}',
          status: 'failed',
          text: error,
          error,
        })}
      />,
    );
    fireEvent.click(screen.getAllByRole('button')[0]!);
  }

  it('英文那句換成中文，寫到一半的那段放進引用框', () => {
    showTask(`${HEADLINE}\n${PARTIAL_OUTPUT_HEADING}\n報告\n寫到一半`);
    expect(document.body.textContent).toContain(SUBAGENT_MAX_TOKENS_PARTIAL_TEXT);
    expect(document.body.textContent).not.toContain('以下是');
    expect(screen.getByTestId('partial-quote').tagName).toBe('BLOCKQUOTE');
    expect(within(screen.getByTestId('partial-quote')).getByLabelText('工具結果').textContent).toBe(
      '報告\n寫到一半',
    );
    expect(document.body.textContent).not.toContain(SUBAGENT_MAX_TOKENS_REASON);
    expect(document.body.textContent).not.toContain(PARTIAL_OUTPUT_HEADING);
  });

  it('一個字都沒寫：只講沒寫完，沒有引用框也沒有結果', () => {
    showTask(HEADLINE);
    expect(document.body.textContent).toContain(SUBAGENT_MAX_TOKENS_TEXT);
    expect(screen.queryByTestId('partial-quote')).toBeNull();
    expect(screen.queryByTestId('tool-output')).toBeNull();
    expect(document.body.textContent).not.toContain(SUBAGENT_MAX_TOKENS_REASON);
  });

  it('對照：別的失敗照舊畫原文紅字', () => {
    showTask('Error: 子代理不存在');
    expect(document.body.textContent).toContain('Error: 子代理不存在');
    expect(document.body.textContent).not.toContain(SUBAGENT_MAX_TOKENS_TEXT);
  });
});

describe('背景子代理的委派卡上，模型那一行（#889）', () => {
  const delegation = (meta: ToolEntry['meta']): ToolEntry =>
    tool({ name: 'subagent', input: '{}', meta });
  const BASE = { kind: 'background-subagent', runId: 'bg-1', subagentType: 'researcher' } as const;
  const open = () => fireEvent.click(screen.getByRole('button', { name: /委派子代理/ }));

  it('派出時被指定了模型與推理等級：展開才看得到，寫「模型：…（推理：…）」', () => {
    render(
      <ToolCard
        entry={delegation({ ...BASE, model: 'google/gemma-4-31b-it', reasoningEffort: 'off' })}
      />,
    );
    expect(document.querySelector('[data-subagent-model]')).toBeNull();
    open();
    expect(document.querySelector('[data-subagent-model]')?.textContent).toBe(
      '模型：google/gemma-4-31b-it（推理：關閉）',
    );
  });

  it('只指定了模型：不寫推理那一段', () => {
    render(<ToolCard entry={delegation({ ...BASE, model: 'google/gemma-4-31b-it' })} />);
    open();
    expect(document.querySelector('[data-subagent-model]')?.textContent).toBe(
      '模型：google/gemma-4-31b-it',
    );
  });

  it('沒有指定（meta 沒有這兩欄）：沒有這一行', () => {
    render(<ToolCard entry={delegation(BASE)} />);
    open();
    expect(document.querySelector('[data-subagent-model]')).toBeNull();
  });

  it('欄位型別不對：整顆 meta 當沒有，不畫這一行也不壞', () => {
    render(<ToolCard entry={delegation({ ...BASE, model: 7 })} />);
    open();
    expect(document.querySelector('[data-subagent-model]')).toBeNull();
  });

  it('前景的委派（沒有背景那把鑰匙）不畫，就算 meta 帶了 model 也不畫', () => {
    render(
      <ToolCard entry={tool({ name: 'task', input: '{}', meta: { kind: 'other', model: 'm' } })} />,
    );
    fireEvent.click(screen.getByRole('button', { name: /委派子代理/ }));
    expect(document.querySelector('[data-subagent-model]')).toBeNull();
  });
});

/**
 * #1682 驗收 B2：換成 SG 的 `StepRow` 之後，舊卡上的每一項資訊都還在，而且在對的地方——列上（按鈕裡，收著就看得到、進報讀名稱）
 * 或展開區。結果畫在 children 的種類，SG 的「結果」「錯誤」框不出現（slots 是附加，兩邊都畫就是同一筆結果畫兩次）。
 */
describe('換成 SG 之後每一項資訊都還在（#1682 B2）', () => {
  const trigger = () => screen.getAllByRole('button')[0]!;
  const expanded = () => {
    fireEvent.click(trigger());
    // 展開區：按鈕後面那一塊（SG 的 `step-row` 第二個子元素）。
    return screen.getByTestId('tool-entry').querySelector('[data-slot="step-row"] > div')!;
  };
  const control: SubagentControl = {
    connected: true,
    renderEntry: () => null,
    history: () => new Promise(() => {}),
    stateOf: () => 'running',
    pendingOf: () => ({ total: 0, fromUser: 0 }),
    settledOf: () => 0,
    echoesOf: () => [],
    runningToolsOf: () => [],
    send: () => new Promise(() => {}),
    interrupt: () => new Promise(() => {}),
  };

  it.each([
    ['running', '執行中'],
    ['suspended', '等你回答'],
    ['done', '完成'],
    ['failed', '失敗'],
  ] as const)('每一種狀態的按鈕名稱都含狀態字：%s', (status, text) => {
    render(<ToolCard entry={tool({ status, error: status === 'failed' ? '壞了' : undefined })} />);
    expect(screen.getByRole('button', { name: new RegExp(text) })).toBe(trigger());
  });

  it('停止的提問：按鈕名稱含「已停止」', () => {
    render(
      <ToolCard
        entry={tool({
          name: 'ask_user_question',
          input: JSON.stringify({ questions: [{ id: 'd', question: '哪一天？' }] }),
          status: 'failed',
          error: 'Error: tool call aborted before dispatch',
          errorCode: ABORTED_BEFORE_DISPATCH_CODE,
        })}
      />,
    );
    expect(trigger().textContent).toContain('已停止');
  });

  it.each([
    ['同一類共用標題', 'read_file'],
    ['MCP 工具', 'mcp__files__stat'],
    ['宿主頁工具', 'page__pick_date'],
  ])('標題不是專屬的（%s）：工具名在列上（卡夠寬時）', (_, name) => {
    render(<ToolCard entry={tool({ name })} />);
    const code = within(trigger()).getByText(name);
    expect(code.tagName).toBe('CODE');
    expect(code.className).toContain('@xl/tool:inline');
    expect(code.closest('.\\@container\\/tool')).not.toBeNull();
  });

  it('失敗的狀態字是 destructive', () => {
    render(<ToolCard entry={tool({ name: 'echo', status: 'failed', error: '壞了' })} />);
    expect(within(trigger()).getByText('失敗').getAttribute('data-variant')).toBe('destructive');
  });

  it('歸屬：卡夠寬時在列上，窄時在展開區', () => {
    render(
      <ToolCard
        entry={tool({ attribution: { kind: 'subagent', name: 'writer', callId: 'c0' } })}
      />,
    );
    expect(
      within(trigger()).getByText('子代理 writer').closest('.\\@xl\\/tool\\:inline-flex'),
    ).not.toBeNull();
    const area = expanded();
    expect(
      within(area as HTMLElement)
        .getByText('子代理 writer')
        .closest('.\\@xl\\/tool\\:hidden'),
    ).not.toBeNull();
  });

  it('子代理的改檔：展開區有 diff，手機版的歸屬照樣在（patch 0018 的 patch 分支也接 children，#1685 B.5）', () => {
    render(
      <ToolCard
        entry={tool({
          name: 'edit_file',
          input: JSON.stringify({ file_path: '/a.ts', old_string: 'a', new_string: 'b' }),
          status: 'running',
          attribution: { kind: 'subagent', name: 'writer', callId: 'c0' },
        })}
      />,
    );
    const area = expanded() as HTMLElement;
    expect(diffLines(area)).toEqual(['diff --git a/a.ts b/a.ts', '@@', '-a', '+b']);
    expect(
      within(area).getByText('子代理 writer').closest('.\\@xl\\/tool\\:hidden'),
    ).not.toBeNull();
  });

  it('寫檔：行數在列上，diff 在展開區，沒有 SG 的結果框', () => {
    render(
      <ToolCard
        entry={tool({
          name: 'write_file',
          input: JSON.stringify({ file_path: '/a.md', content: '一\n二\n' }),
          text: 'Successfully wrote to /a.md',
        })}
      />,
    );
    expect(trigger().textContent).toContain('+2');
    const area = expanded() as HTMLElement;
    expect(diffLines(area)).toEqual(['diff --git a/a.md b/a.md', '@@', '+一', '+二']);
    expect(screen.queryByLabelText('結果')).toBeNull();
    expect(screen.queryByLabelText('參數')).toBeNull();
  });

  it('讀檔卡、搜尋卡在展開區，沒有 SG 的結果框', () => {
    const { unmount } = render(
      <ToolCard
        entry={tool({
          name: 'read_file',
          input: '{"file_path":"/a.md"}',
          text: '1\t一',
          meta: { path: '/a.md', offset: 1, lines: [{ number: 1, text: '一' }], totalLines: 1 },
        })}
      />,
    );
    expect(within(expanded() as HTMLElement).getByTestId('tool-read')).toBeTruthy();
    expect(screen.queryByLabelText('結果')).toBeNull();
    unmount();

    render(
      <ToolCard
        entry={tool({
          name: 'glob',
          input: '{"pattern":"*.md"}',
          text: '/a.md',
          meta: { shape: 'paths', paths: ['/a.md'], truncated: false, total: 1 },
        })}
      />,
    );
    expect(within(expanded() as HTMLElement).getByText('/a.md')).toBeTruthy();
    expect(screen.queryByLabelText('結果')).toBeNull();
  });

  it('提問、交付、待辦快照在展開區，沒有 SG 的結果框與參數框', () => {
    const cases: Partial<ToolEntry>[] = [
      {
        name: 'ask_user_question',
        input: JSON.stringify({ questions: [{ id: 'd', question: '哪一天？' }] }),
        text: JSON.stringify({ answers: [{ id: 'd', selected: ['週一'] }] }),
      },
      { name: 'present', input: JSON.stringify({ files: [{ path: 'a.md' }] }), text: 'ok' },
      {
        name: 'todo_write',
        input: JSON.stringify({ todos: [{ content: '寫', status: 'pending' }] }),
        text: 'ok',
      },
    ];
    const ids = ['question-row', 'presented-file', 'todo-item'];
    cases.forEach((overrides, i) => {
      const { unmount } = render(<ToolCard entry={tool(overrides)} />);
      expect(within(expanded() as HTMLElement).getAllByTestId(ids[i]!).length).toBeGreaterThan(0);
      expect(screen.queryByLabelText('結果')).toBeNull();
      expect(screen.queryByLabelText('參數')).toBeNull();
      unmount();
    });
  });

  it('有自己檢視的那幾種失敗了：錯誤照 SG 的錯誤框畫一次', () => {
    render(
      <ToolCard
        entry={tool({
          name: 'ask_user_question',
          input: JSON.stringify({ questions: [{ id: 'd', question: '哪一天？' }] }),
          status: 'failed',
          error: '題目格式不對',
        })}
      />,
    );
    const area = expanded() as HTMLElement;
    expect(within(area).getAllByTestId('question-row')).toHaveLength(1);
    expect(screen.getAllByLabelText('錯誤')).toHaveLength(1);
    expect(screen.getByLabelText('錯誤').textContent).toBe('題目格式不對');
  });

  it('背景子代理：狀態字在列上，模型行與面板在展開區', () => {
    render(
      <SubagentControlContext.Provider value={control}>
        <ToolCard
          entry={tool({
            name: 'subagent',
            input: '{}',
            meta: {
              kind: 'background-subagent',
              runId: 'bg-1',
              subagentType: 'researcher',
              model: 'm',
            },
          })}
        />
      </SubagentControlContext.Provider>,
    );
    expect(within(trigger()).getByText('跑著')).toBeTruthy();
    const area = expanded() as HTMLElement;
    expect(area.querySelector('[data-subagent-model]')?.textContent).toBe('模型：m');
    expect(within(area).getByRole('button', { name: '只停這個子代理' })).toBeTruthy();
  });
});

describe('執行時間（#3926）', () => {
  const timed = tool({ status: 'done', startedAt: 1000, approvedAt: 4000, settledAt: 4250 });

  it('一列一句、已完成：列尾寫「執行」，從核准通過算起', () => {
    render(<ToolCard entry={timed} line />);
    expect(screen.getByTestId('tool-exec-time').textContent).toBe('，執行 250 ms');
  });

  it('不是一列一句（觀測分頁、照舊畫卡的）：不畫', () => {
    render(<ToolCard entry={timed} />);
    expect(screen.queryByTestId('tool-exec-time')).toBeNull();
  });

  it('執行中（沒有收尾時刻）：不畫', () => {
    const { settledAt: _settled, ...running } = timed;
    render(<ToolCard entry={{ ...running, status: 'running' }} line />);
    expect(screen.queryByTestId('tool-exec-time')).toBeNull();
  });
});
