import type { UplinkResult, WireClient } from '@nexus/wire';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { App } from '@/app/App';
import { fakeClient, toastWith } from '@/test/app-harness.fixture';
import { frame, setSeq } from '@/test/frame';
import { submitPrompt } from '@/test/submit-prompt';

/**
 * 訊息太長被拒（[#4341](https://github.com/DemianLi/nexus-agent/issues/4341)）：畫面上是一句說明，沒有代碼。
 * 假伺服器用的上限不是正式的那一個，web 寫死上限的話這裡看得出來。
 */
const REJECTION = 'message-too-large: 這則訊息有 1,234 字，超過上限 1,200 字';
const TOLD = '這則訊息有 1,234 字，超過上限 1,200 字。請刪短，或拆成幾則再送。';

const refused = <M extends 'run.start' | 'queue.update' = 'run.start'>(
  message: string,
): UplinkResult<M> => ({ type: 'error', id: 1, error: 'invalid_argument', message });

/** 一輪跑著的假 client：送出的排進佇列、不領走。 */
function running() {
  setSeq(0);
  return fakeClient([frame('lifecycle', [], { event: 'running', graph_name: 'root' })]);
}

const composer = () => screen.getByLabelText<HTMLTextAreaElement>('要說的話');

/** 跑著時主按鈕叫「排隊送出」，用 Enter 送。 */
function queuePrompt(text: string): void {
  fireEvent.change(composer(), { target: { value: text } });
  fireEvent.keyDown(composer(), { key: 'Enter' });
}

async function idleApp(runStart: WireClient['runStart']) {
  setSeq(0);
  const fake = fakeClient([frame('lifecycle', [], { event: 'completed', graph_name: 'root' })]);
  render(<App client={{ ...fake.client, runStart }} />);
  await waitFor(() => expect(screen.getByPlaceholderText('說點什麼…')).toBeTruthy());
}

describe('訊息太長被拒', () => {
  it('送出：講字數與上限，代碼不出現，輸入框的字還在', async () => {
    await idleApp(async () => refused(REJECTION));
    submitPrompt('很長的一段');

    const card = await toastWith(TOLD);
    expect(card.textContent).toContain('這一句沒送出去');
    expect(document.body.textContent).not.toContain('message-too-large');
    await waitFor(() => expect(composer().value).toBe('很長的一段'));
  });

  it('插話：帶著 steer 送出被拒，同一句說明、草稿還在', async () => {
    const fake = running();
    const modes: unknown[] = [];
    render(
      <App
        client={{
          ...fake.client,
          runStart: async (_threadId, _text, options) => {
            modes.push(options?.mode);
            return refused(REJECTION.replace('1,234', '1,235'));
          },
        }}
      />,
    );
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('執行中'));
    fireEvent.change(composer(), { target: { value: '插一句很長的' } });
    fireEvent.keyDown(composer(), { key: 'Enter', ctrlKey: true });

    await toastWith(TOLD.replace('1,234', '1,235'));
    expect(modes).toEqual(['steer']);
    expect(document.body.textContent).not.toContain('message-too-large');
    await waitFor(() => expect(composer().value).toBe('插一句很長的'));
  });

  it('改排隊裡的那一件：停靠列的錯誤提示講同一句，編輯框的字還在', async () => {
    const fake = running();
    const client: WireClient = {
      ...fake.client,
      runStart: async (threadId, text) => ({
        type: 'success',
        id: 1,
        result: { ok: true, value: { run_id: fake.downlink.accept(threadId, text, false) } },
      }),
      queueUpdate: async () => refused<'queue.update'>(REJECTION.replace('1,234', '1,236')),
    };
    render(<App client={client} />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('執行中'));
    queuePrompt('排一句');
    const dock = await screen.findByTestId('queue-dock');
    fireEvent.click(within(dock).getByRole('button', { name: '編輯：排一句' }));
    const editor = within(dock).getByRole<HTMLTextAreaElement>('textbox');
    fireEvent.change(editor, { target: { value: '改得很長' } });
    fireEvent.keyDown(editor, { key: 'Enter' });

    const card = await toastWith(TOLD.replace('1,234', '1,236'));
    expect(card.textContent).toContain('改不了這一則');
    expect(document.body.textContent).not.toContain('message-too-large');
    expect(within(dock).getByRole<HTMLTextAreaElement>('textbox').value).toBe('改得很長');
  });

  it('斜線命令接著送的話太長：狀態列講同一句，代碼不出現', async () => {
    setSeq(0);
    const fake = fakeClient([frame('lifecycle', [], { event: 'completed', graph_name: 'root' })], {
      commands: [{ name: 'plan', description: '計劃模式', input: { hint: '[說明]' } }],
      run: () => ({ kind: 'error', text: REJECTION.replace('1,234', '1,237') }),
    });
    render(<App client={fake.client} />);
    await waitFor(() => expect(screen.getByPlaceholderText('說點什麼…')).toBeTruthy());
    submitPrompt('/plan 很長的一段');

    await waitFor(() =>
      expect(screen.getAllByText(TOLD.replace('1,234', '1,237')).length).toBeGreaterThan(0),
    );
    expect(document.body.textContent).not.toContain('message-too-large');
    expect(composer().value).toBe('/plan 很長的一段');
  });

  it('別的 invalid_argument 照原句顯示：送出', async () => {
    await idleApp(async () => refused('SESSION_REFERENCE_TOO_MANY: 引用太多（#4341 送出）'));
    submitPrompt('一句話');

    await toastWith('SESSION_REFERENCE_TOO_MANY: 引用太多（#4341 送出）');
  });

  it('別的 invalid_argument 照原句顯示：改排隊', async () => {
    const fake = running();
    const client: WireClient = {
      ...fake.client,
      runStart: async (threadId, text) => ({
        type: 'success',
        id: 1,
        result: { ok: true, value: { run_id: fake.downlink.accept(threadId, text, false) } },
      }),
      queueUpdate: async () =>
        refused<'queue.update'>('queue.update 的 edit 要有非空白的文字（#4341）'),
    };
    render(<App client={client} />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('執行中'));
    queuePrompt('排一句');
    const dock = await screen.findByTestId('queue-dock');
    fireEvent.click(within(dock).getByRole('button', { name: '編輯：排一句' }));
    fireEvent.keyDown(within(dock).getByRole('textbox'), { key: 'Enter' });

    await toastWith('queue.update 的 edit 要有非空白的文字（#4341）');
  });
});
