import type {
  ConversationEntry,
  ConversationState,
  Event,
  ThreadHistoryOutcome,
  ToolEntry,
  UplinkResult,
  WireClient,
} from '@nexus/wire';
import { emptyConversation, reduceAll, SERVER_CLOSING } from '@nexus/wire';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SubagentControlContext, useSubagentControl } from '@/features/tool/subagent-control';
import { Transcript } from '@/features/transcript/transcript';
import {
  SCROLL_BUTTON_AVOID,
  SCROLL_BUTTON_OBSCURING,
} from '@/features/transcript/use-scroll-button-clearance';
import { HALTED_PLACEHOLDER, REFUSED_PLACEHOLDER } from '@/shared/connection/stall';
import type { ConnectionStall } from '@/shared/connection/stall';
import { SERVER_CLOSING_TEXT } from '@/shared/connection/refusal-text';
import { stubGlyphEnvironment } from '@/test/glyph-env';
import { stubClient } from '@/test/stub-client';

/**
 * 委派卡上對背景子代理說話與單獨停止（[#869](https://github.com/DemianLi/nexus-agent/issues/869)）。
 * 元件用真的 `useSubagentControl`，client 是假的：驗「畫面對各種狀態與回應怎麼反應」，不驗 wire（那在 `@nexus/wire`
 * 與 harness 的測試）。
 */

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const delegation = (meta?: ToolEntry['meta']): ToolEntry => ({
  kind: 'tool',
  id: 'tool-d',
  callId: 'call-d',
  name: 'subagent',
  input: '{}',
  status: 'done',
  attribution: { kind: 'root' },
  ...(meta === undefined ? {} : { meta }),
});
const BACKGROUND = {
  kind: 'background-subagent',
  runId: 'bg-1',
  subagentType: 'researcher',
} as const;

/** 送話與中止兩支的結果格一樣（`{ ok: true, value: { accepted: true } }`），共用一個假回應。 */
type ControlResult = UplinkResult<'subagent.send' | 'subagent.interrupt'>;

const ok: ControlResult = {
  type: 'success',
  id: 1,
  result: { ok: true, value: { accepted: true } },
};
const refused = (error: string, message = '被拒'): ControlResult =>
  ({ type: 'error', id: 1, error, message }) as ControlResult;

const frame = (method: string, data: unknown): Event =>
  ({ type: 'event', method, params: { namespace: [], timestamp: 0, data } }) as Event;
const said = (role: 'human' | 'ai', id: string, text: string): Event[] => [
  frame('messages', { event: 'message-start', role, id }),
  frame('messages', {
    event: 'content-block-delta',
    index: 0,
    delta: { type: 'text-delta', text },
    id,
  }),
  frame('messages', { event: 'message-finish', reason: 'stop', id }),
];
const historyOf = (events: Event[], hasMore = false): ThreadHistoryOutcome => ({
  kind: 'ok',
  result: { events, firstSeq: 0, throughSeq: 9, hasMore, legacy: false },
});
const EMPTY_HISTORY = historyOf([]);

/** 外面給的畫法的替身：只標出是哪一種、寫了什麼，驗的是這一區放了哪些項目。 */
const renderStub = (entry: ConversationEntry) => (
  <div data-entry={entry.kind}>
    {entry.kind === 'tool' ? entry.name : (entry as { text: string }).text}
  </div>
);
const entryKinds = () =>
  [...document.querySelectorAll('[data-subagent-conversation] [data-entry]')].map((node) =>
    node.getAttribute('data-entry'),
  );

function fakeClient(over: Partial<WireClient> = {}) {
  const send = vi.fn(
    async (..._args: Parameters<WireClient['subagentSend']>): Promise<ControlResult> => ok,
  );
  const interrupt = vi.fn(async (..._args: [string, string]): Promise<ControlResult> => ok);
  const history = vi.fn(async (): Promise<ThreadHistoryOutcome> => EMPTY_HISTORY);
  const client = stubClient({
    subagentSend: send,
    subagentHistory: history,
    subagentInterrupt: interrupt,
    ...over,
  });
  return { client, send, interrupt, history };
}

type Status = Readonly<Record<string, 'running' | 'idle'>> | null;

const childTool = (
  callId: string,
  status: ToolEntry['status'] = 'running',
  attribution: ToolEntry['attribution'] = {
    kind: 'subagent',
    name: 'researcher',
    callId: 'call-d',
  },
  runId: string | undefined = attribution.kind === 'root'
    ? undefined
    : attribution.kind === 'unattributed'
      ? attribution.namespace[0]
      : 'bg-1',
): ToolEntry => ({
  kind: 'tool',
  id: `tool-${callId}`,
  callId,
  name: 'gate',
  input: '{}',
  status,
  attribution,
  ...(runId === undefined ? {} : { runId }),
});
const RUNNING_CHILD = [childTool('w1')];

function Harness({
  client,
  status,
  connected = true,
  stall,
  entry = delegation(BACKGROUND),
  tools = RUNNING_CHILD,
  pending = {},
  threadId = 't1',
}: {
  client: WireClient;
  threadId?: string;
  status: Status;
  pending?: ConversationState['subagentPending'];
  connected?: boolean;
  stall?: ConnectionStall;
  entry?: ToolEntry;
  tools?: readonly ToolEntry[];
}) {
  const control = useSubagentControl({
    client,
    threadId,
    status,
    pending,
    connected,
    stall,
    renderEntry: renderStub,
    entries: [entry, ...tools],
  });
  return (
    <SubagentControlContext.Provider value={control}>
      <Transcript state={{ ...emptyConversation(), entries: [entry] }} isFresh={() => false} />
    </SubagentControlContext.Provider>
  );
}

function open() {
  const run = screen.queryByTestId('tool-run');
  if (run !== null) fireEvent.click(within(run).getAllByRole('button')[0]!);
  const card = screen.getByTestId('tool-entry');
  fireEvent.click(within(card).getAllByRole('button')[0]!);
}

const input = () => screen.getByLabelText('對背景子代理說話') as HTMLInputElement;
const stopButton = () =>
  screen.getByRole('button', { name: '只停這個子代理' }) as HTMLButtonElement;

describe('標頭的小狀態字', () => {
  it.each([
    [{ 'bg-1': 'running' } as const, '跑著'],
    [{ 'bg-1': 'idle' } as const, '閒著'],
    [{} as Status, '已收線'],
  ])('依 subagentStatus 畫出對的字', (status, label) => {
    render(<Harness client={fakeClient().client} status={status} />);
    expect(document.querySelector('[data-subagent-state]')?.textContent).toBe(label);
  });

  it('還沒收到快照就不畫', () => {
    render(<Harness client={fakeClient().client} status={null} />);
    expect(document.querySelector('[data-subagent-state]')).toBeNull();
  });

  it('不是背景派出的委派卡（沒有 meta）既沒有狀態字也沒有輸入框', () => {
    render(<Harness client={fakeClient().client} status={{}} entry={delegation()} />);
    open();
    expect(document.querySelector('[data-subagent-state]')).toBeNull();
    expect(document.querySelector('[data-subagent-panel]')).toBeNull();
  });

  it('不是委派工具的卡，就算帶了背景子代理的 meta 也不畫（同 subagentNames 的認法）', () => {
    const odd = { ...delegation(BACKGROUND), name: 'read_file' };
    render(<Harness client={fakeClient().client} status={{}} entry={odd} />);
    open();
    expect(document.querySelector('[data-subagent-state]')).toBeNull();
    expect(document.querySelector('[data-subagent-panel]')).toBeNull();
  });

  it('沒有提供者（單獨畫 Transcript）就不畫這一區', () => {
    render(
      <Transcript
        state={{ ...emptyConversation(), entries: [delegation(BACKGROUND)] }}
        isFresh={() => false}
      />,
    );
    open();
    expect(document.querySelector('[data-subagent-panel]')).toBeNull();
  });
});

describe('對它說話', () => {
  it('送出走 subagentSend（編號是委派卡 meta 的），清空輸入框並留一則「你：…」', async () => {
    const { client, send } = fakeClient();
    render(<Harness client={client} status={{ 'bg-1': 'running' }} />);
    open();
    fireEvent.change(input(), { target: { value: '  先看 A  ' } });
    fireEvent.click(screen.getByRole('button', { name: '送出給背景子代理' }));
    await waitFor(() => expect(document.querySelector('[data-subagent-echo]')).not.toBeNull());
    expect(send).toHaveBeenCalledExactlyOnceWith('t1', 'bg-1', '先看 A', {
      messageId: expect.any(String),
    });
    expect(input().value).toBe('');
    const echo = document.querySelector('[data-subagent-echo]') as HTMLElement;
    expect(echo.textContent).toContain('你：');
    expect(echo.textContent).toContain('先看 A');
    expect(echo.textContent).toContain('已送出');
  });

  it('送出中輸入框停用、鈕寫「送出中…」，不能連按', async () => {
    let release: (value: ControlResult) => void = () => undefined;
    const { client } = fakeClient({
      subagentSend: vi.fn(() => new Promise<ControlResult>((resolve) => (release = resolve))),
    });
    render(<Harness client={client} status={{ 'bg-1': 'running' }} />);
    open();
    fireEvent.change(input(), { target: { value: '嗨' } });
    fireEvent.submit(input().closest('form')!);
    fireEvent.submit(input().closest('form')!);
    expect(input().disabled).toBe(true);
    expect(screen.getByRole('button', { name: '送出給背景子代理' }).textContent).toContain(
      '送出中…',
    );
    expect(client.subagentSend).toHaveBeenCalledTimes(1);
    await act(async () => release(ok));
    expect(input().disabled).toBe(false);
  });

  it.each([
    ['subagent_at_capacity', '背景子代理同時執行的數量已滿，等其他子代理結束後再送。'],
    ['subagent_closed', '正在關閉'],
    ['unknown_error', '叫醒失敗：被拒。可以再送一次。'],
    [SERVER_CLOSING, SERVER_CLOSING_TEXT],
  ])('被拒（%s）：卡內一行紅字，輸入的話還在', async (code, snippet) => {
    const { client } = fakeClient({ subagentSend: vi.fn(async () => refused(code)) });
    render(<Harness client={client} status={{ 'bg-1': 'running' }} />);
    open();
    fireEvent.change(input(), { target: { value: '嗨' } });
    fireEvent.submit(input().closest('form')!);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(snippet);
    expect(input().value).toBe('嗨');
    expect(document.querySelector('[data-subagent-echo]')).toBeNull();
    fireEvent.change(input(), { target: { value: '嗨嗨' } });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    [
      '太長',
      'message-too-large: 這則訊息有 7,001 字，超過上限 7,000 字',
      '這則訊息有 7,001 字，超過上限 7,000 字。請刪短，或拆成幾則再送。',
    ],
    ['空白', 'subagent.send 要有非空白的 text', '內容不能是空白。'],
    ['其他原因', 'subagent.send 不收這些欄位："x"', '沒送出去：subagent.send 不收這些欄位："x"'],
  ])('invalid_argument（%s）：講對原因，輸入的話還在', async (_kind, message, shown) => {
    const { client } = fakeClient({
      subagentSend: vi.fn(async () => refused('invalid_argument', message)),
    });
    render(<Harness client={client} status={{ 'bg-1': 'running' }} />);
    open();
    fireEvent.change(input(), { target: { value: '很長的話' } });
    fireEvent.submit(input().closest('form')!);
    expect((await screen.findByRole('alert')).textContent).toBe(shown);
    expect(input().value).toBe('很長的話');
    expect(document.body.textContent).not.toContain('message-too-large');
  });

  it('叫不醒（subagent_not_found）：講一句，接著照收線畫——輸入框停用、標頭寫已收線，話不再能送（#1271）', async () => {
    const { client } = fakeClient({
      subagentSend: vi.fn(async () => refused('subagent_not_found', '日誌不在')),
    });
    render(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    open();
    fireEvent.change(input(), { target: { value: '還記得嗎' } });
    fireEvent.submit(input().closest('form')!);
    expect((await screen.findByRole('alert')).textContent).toBe(
      '這個子代理無法再叫醒，只能查看它的對話。',
    );
    expect(input().disabled).toBe(true);
    expect(input().placeholder).toContain('結束');
    expect(document.querySelector('[data-subagent-state]')?.textContent).toBe('已收線');
    expect(stopButton().disabled).toBe(true);
    // 收合再展開也還是收線（記在提供者那一層）。
    open();
    open();
    expect(input().disabled).toBe(true);
    expect(client.subagentSend).toHaveBeenCalledTimes(1);
  });

  it('叫不醒只影響那一個：同一條對話裡的別的子代理照常', async () => {
    const other = {
      ...delegation({ ...BACKGROUND, runId: 'bg-2' }),
      id: 'tool-e',
      callId: 'call-e',
    };
    const { client } = fakeClient({
      subagentSend: vi.fn(async (_t: string, runId: string) =>
        runId === 'bg-1' ? refused('subagent_not_found') : ok,
      ),
    });
    function Two() {
      const control = useSubagentControl({
        client,
        threadId: 't1',
        status: { 'bg-1': 'idle', 'bg-2': 'idle' },
        pending: {},
        connected: true,
        stall: undefined,
        renderEntry: renderStub,
        entries: [],
      });
      return (
        <SubagentControlContext.Provider value={control}>
          <Transcript
            state={{ ...emptyConversation(), entries: [delegation(BACKGROUND), other] }}
            isFresh={() => false}
          />
        </SubagentControlContext.Provider>
      );
    }
    render(<Two />);
    fireEvent.click(within(screen.getAllByTestId('tool-entry')[0]!).getAllByRole('button')[0]!);
    fireEvent.change(input(), { target: { value: '嗨' } });
    fireEvent.submit(input().closest('form')!);
    await screen.findByRole('alert');
    const labels = [...document.querySelectorAll('[data-subagent-state]')].map(
      (n) => n.textContent,
    );
    expect(labels).toEqual(['已收線', '閒著']);
  });

  it('連線出問題（拋錯）也講一句，不吞掉', async () => {
    const { client } = fakeClient({
      subagentSend: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    render(<Harness client={client} status={{ 'bg-1': 'running' }} />);
    open();
    fireEvent.change(input(), { target: { value: '嗨' } });
    fireEvent.submit(input().closest('form')!);
    expect((await screen.findByRole('alert')).textContent).toContain('再試一次');
  });

  it('空白不能送', () => {
    const { client, send } = fakeClient();
    render(<Harness client={client} status={{ 'bg-1': 'running' }} />);
    open();
    fireEvent.change(input(), { target: { value: '   ' } });
    expect(
      (screen.getByRole('button', { name: '送出給背景子代理' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.submit(input().closest('form')!);
    expect(send).not.toHaveBeenCalled();
  });

  it('收合再展開，回聲還在（放在提供者那一層，不跟著卡片卸載）', async () => {
    render(<Harness client={fakeClient().client} status={{ 'bg-1': 'running' }} />);
    open();
    fireEvent.change(input(), { target: { value: '嗨' } });
    fireEvent.submit(input().closest('form')!);
    await waitFor(() => expect(document.querySelector('[data-subagent-echo]')).not.toBeNull());
    open();
    open();
    expect(document.querySelectorAll('[data-subagent-echo]')).toHaveLength(1);
  });
});

describe('叫醒閒著的（#1271）', () => {
  const sendButton = () =>
    screen.getByRole('button', { name: '送出給背景子代理' }) as HTMLButtonElement;

  it('受理之後送出鈕維持「送出中…」、輸入框停用，快照翻成跑著才恢復', async () => {
    const { client } = fakeClient();
    const view = render(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    open();
    fireEvent.change(input(), { target: { value: '還記得暗號嗎' } });
    fireEvent.submit(input().closest('form')!);
    await waitFor(() => expect(document.querySelector('[data-subagent-echo]')).not.toBeNull());
    expect(input().value).toBe('');
    expect(sendButton().textContent).toContain('送出中…');
    expect(input().disabled).toBe(true);
    view.rerender(<Harness client={client} status={{ 'bg-1': 'running' }} />);
    await waitFor(() => expect(sendButton().textContent).not.toContain('送出中'));
    expect(input().disabled).toBe(false);
  });

  it('翻成收線也算結束，不一直鎖著', async () => {
    const { client } = fakeClient();
    const view = render(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    open();
    fireEvent.change(input(), { target: { value: '嗨' } });
    fireEvent.submit(input().closest('form')!);
    // 先等受理（回聲出現），才分得出是「等叫醒」而不是「還在送」。
    await waitFor(() => expect(document.querySelector('[data-subagent-echo]')).not.toBeNull());
    expect(sendButton().textContent).toContain('送出中…');
    view.rerender(<Harness client={client} status={{}} />);
    await waitFor(() => expect(sendButton().textContent).not.toContain('送出中'));
  });

  it('一直沒翻成跑著：十秒後放手，不報錯', async () => {
    vi.useFakeTimers();
    const { client } = fakeClient();
    render(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    open();
    fireEvent.change(input(), { target: { value: '嗨' } });
    fireEvent.submit(input().closest('form')!);
    await act(async () => undefined);
    expect(sendButton().textContent).toContain('送出中…');
    await act(async () => void vi.advanceTimersByTime(9_900));
    expect(sendButton().textContent).toContain('送出中…');
    await act(async () => void vi.advanceTimersByTime(200));
    expect(sendButton().textContent).not.toContain('送出中');
    expect(input().disabled).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('對跑著的送話不等：受理就恢復（它本來就在跑，下一步就收得到）', async () => {
    const { client } = fakeClient();
    render(<Harness client={client} status={{ 'bg-1': 'running' }} />);
    open();
    fireEvent.change(input(), { target: { value: '嗨' } });
    fireEvent.submit(input().closest('form')!);
    await waitFor(() => expect(document.querySelector('[data-subagent-echo]')).not.toBeNull());
    expect(sendButton().textContent).not.toContain('送出中');
  });

  it('受理之前按了停（#4077）：受理後不鎖著送出鈕', async () => {
    let accept!: () => void;
    const { client } = fakeClient({
      subagentSend: vi.fn(
        () => new Promise<ControlResult>((resolve) => (accept = () => resolve(ok))),
      ),
    });
    const view = render(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    open();
    fireEvent.change(input(), { target: { value: '嗨' } });
    fireEvent.submit(input().closest('form')!);
    view.rerender(<Harness client={client} status={{ 'bg-1': 'running' }} />);
    fireEvent.click(stopButton());
    view.rerender(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    accept();
    await waitFor(() => expect(input().value).toBe(''));
    expect(sendButton().textContent).not.toContain('送出中');
    expect(input().disabled).toBe(false);
  });

  it('受理之後、快照翻面之前按停（#4077）：馬上解開送出鈕，不等十秒', async () => {
    const { client } = fakeClient();
    const view = render(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    open();
    fireEvent.change(input(), { target: { value: '嗨' } });
    fireEvent.submit(input().closest('form')!);
    await waitFor(() => expect(document.querySelector('[data-subagent-echo]')).not.toBeNull());
    const snapshotPending: Status = null;
    view.rerender(<Harness client={client} status={snapshotPending} />);
    expect(sendButton().textContent).toContain('送出中…');
    fireEvent.click(stopButton());
    expect(sendButton().textContent).not.toContain('送出中');
    expect(input().disabled).toBe(false);
  });

  it('叫醒被拒：不進入等待，話留著', async () => {
    const { client } = fakeClient({
      subagentSend: vi.fn(async () => refused('subagent_at_capacity')),
    });
    render(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    open();
    fireEvent.change(input(), { target: { value: '嗨' } });
    fireEvent.submit(input().closest('form')!);
    await screen.findByRole('alert');
    expect(sendButton().textContent).not.toContain('送出中');
    expect(input().value).toBe('嗨');
    expect(input().disabled).toBe(false);
  });
});

describe('各種狀態下的輸入框', () => {
  it('跑著：可打字、佔位字說下一步送進去；停止可按', () => {
    render(<Harness client={fakeClient().client} status={{ 'bg-1': 'running' }} />);
    open();
    expect(input().disabled).toBe(false);
    expect(input().placeholder).toContain('下一步');
    expect(stopButton().disabled).toBe(false);
  });

  it('還沒收到快照：當跑著，不閃一下停用', () => {
    render(<Harness client={fakeClient().client} status={null} />);
    open();
    expect(input().disabled).toBe(false);
    expect(stopButton().disabled).toBe(false);
  });

  it('閒著：可打字、佔位字說會喚醒它；停止不可按', () => {
    render(<Harness client={fakeClient().client} status={{ 'bg-1': 'idle' }} />);
    open();
    expect(input().disabled).toBe(false);
    expect(input().placeholder).toContain('喚醒');
    expect(stopButton().disabled).toBe(true);
  });

  it('已收線：輸入框停用、佔位字說已結束；停止不可按', () => {
    render(<Harness client={fakeClient().client} status={{}} />);
    open();
    expect(input().disabled).toBe(true);
    expect(input().placeholder).toContain('結束');
    expect(stopButton().disabled).toBe(true);
  });

  it('連線斷了：輸入框停用、佔位字說連線中；跑著的話停止仍可按', () => {
    render(
      <Harness client={fakeClient().client} status={{ 'bg-1': 'running' }} connected={false} />,
    );
    open();
    expect(input().disabled).toBe(true);
    expect(input().placeholder).toBe('連線中…');
    expect(stopButton().disabled).toBe(false);
  });

  it('主對話停住、等人按立刻重連（#1876）：佔位字跟主送出框講同一句，不說連線中', () => {
    render(
      <Harness
        client={fakeClient().client}
        status={{ 'bg-1': 'running' }}
        connected={false}
        stall="halted"
      />,
    );
    open();
    expect(input().disabled).toBe(true);
    expect(input().placeholder).toBe(HALTED_PLACEHOLDER);
  });

  it('主對話被永久拒絕（#1876）：佔位字說打不開，不說連線中', () => {
    render(
      <Harness
        client={fakeClient().client}
        status={{ 'bg-1': 'idle' }}
        connected={false}
        stall="refused"
      />,
    );
    open();
    expect(input().disabled).toBe(true);
    expect(input().placeholder).toBe(REFUSED_PLACEHOLDER);
  });
});

describe('單獨停止', () => {
  it('按下走 subagentInterrupt、鈕變「停止中…」，狀態翻成閒著就恢復', async () => {
    const { client, interrupt } = fakeClient();
    const view = render(<Harness client={client} status={{ 'bg-1': 'running' }} />);
    open();
    fireEvent.click(stopButton());
    expect(interrupt).toHaveBeenCalledExactlyOnceWith('t1', 'bg-1');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '只停這個子代理' }).textContent).toContain(
        '停止中…',
      ),
    );
    expect(stopButton().disabled).toBe(true);
    view.rerender(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    await waitFor(() => expect(stopButton().textContent).toContain('只停這個子代理'));
    expect(stopButton().textContent).not.toContain('停止中');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  const HINT = '已要求停止，工具還在收尾';
  const hint = () => document.querySelector('[data-subagent-stop-wait]') as HTMLElement;
  const advance = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));
  const press = async () => {
    fireEvent.click(stopButton());
    await act(async () => undefined);
  };
  const running = { 'bg-1': 'running' } as const;

  it('狀態一直沒翻：十秒前「停止中…」，十秒後鈕可按並說工具還在收尾，翻成閒著就收掉', async () => {
    vi.useFakeTimers();
    const { client } = fakeClient();
    const view = render(<Harness client={client} status={running} />);
    open();
    await press();
    await advance(9_900);
    expect(stopButton().textContent).toContain('停止中…');
    expect(hint().textContent).toBe('');
    expect(hint().classList).toContain('sr-only');
    await advance(200);
    expect(stopButton().textContent).toBe('只停這個子代理');
    expect(stopButton().disabled).toBe(false);
    expect(hint().textContent).toBe(HINT);
    expect(hint().classList).not.toContain('sr-only');
    expect(screen.queryByRole('alert')).toBeNull();
    view.rerender(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    expect(hint().textContent).toBe('');
  });

  it('翻成閒著之後又跑起來：上一次停止的那一行不回來', async () => {
    vi.useFakeTimers();
    const { client } = fakeClient();
    const view = render(<Harness client={client} status={running} />);
    open();
    await press();
    await advance(10_000);
    view.rerender(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    view.rerender(<Harness client={client} status={running} />);
    await advance(20_000);
    expect(hint().textContent).toBe('');
  });

  it('收線也收掉那一行', async () => {
    vi.useFakeTimers();
    const view = render(<Harness client={fakeClient().client} status={running} />);
    open();
    await press();
    await advance(10_000);
    expect(hint().textContent).toBe(HINT);
    view.rerender(<Harness client={fakeClient().client} status={{}} />);
    expect(hint().textContent).toBe('');
  });

  it('那一行是常駐的 polite live region，填字與重畫都不換節點', async () => {
    vi.useFakeTimers();
    const { client } = fakeClient();
    const view = render(<Harness client={client} status={running} />);
    open();
    const region = hint();
    expect(region.getAttribute('aria-live')).toBe('polite');
    await press();
    await advance(10_000);
    view.rerender(<Harness client={client} status={running} connected={false} />);
    expect(hint()).toBe(region);
    expect(region.textContent).toBe(HINT);
  });

  it('再按一次：回到「停止中…」、那一行先收掉，十秒後又出現', async () => {
    vi.useFakeTimers();
    render(<Harness client={fakeClient().client} status={running} />);
    open();
    await press();
    await advance(10_000);
    await press();
    expect(stopButton().textContent).toContain('停止中…');
    expect(hint().textContent).toBe('');
    await advance(10_000);
    expect(hint().textContent).toBe(HINT);
  });

  it('要求還沒回應就不說已要求停止；晚到的受理才說', async () => {
    vi.useFakeTimers();
    let release: (value: ControlResult) => void = () => undefined;
    const { client } = fakeClient({
      subagentInterrupt: vi.fn(() => new Promise<ControlResult>((resolve) => (release = resolve))),
    });
    render(<Harness client={client} status={running} />);
    open();
    await press();
    await advance(10_000);
    expect(stopButton().disabled).toBe(false);
    expect(hint().textContent).toBe('');
    await act(async () => release(ok));
    expect(hint().textContent).toBe(HINT);
  });

  it('上一輪的受理晚到、子代理已經又跑起來：鈕不鎖、不說工具還在收尾', async () => {
    vi.useFakeTimers();
    let release: (value: ControlResult) => void = () => undefined;
    const { client } = fakeClient({
      subagentInterrupt: vi.fn(() => new Promise<ControlResult>((resolve) => (release = resolve))),
    });
    const view = render(<Harness client={client} status={running} />);
    open();
    await press();
    view.rerender(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    view.rerender(<Harness client={client} status={running} />);
    await act(async () => release(ok));
    expect(stopButton().textContent).toBe('只停這個子代理');
    expect(stopButton().disabled).toBe(false);
    await advance(20_000);
    expect(hint().textContent).toBe('');
  });

  const heldInterrupts = () => {
    const releases: ((value: ControlResult) => void)[] = [];
    const { client } = fakeClient({
      subagentInterrupt: vi.fn(
        () => new Promise<ControlResult>((resolve) => releases.push(resolve)),
      ),
    });
    return { client, releases };
  };

  it('前一次按停的受理晚到：新的這次還沒受理就不說已要求停止', async () => {
    vi.useFakeTimers();
    const { client, releases } = heldInterrupts();
    render(<Harness client={client} status={running} />);
    open();
    await press();
    await advance(10_000);
    await press();
    await act(async () => releases[0]!(ok));
    await advance(10_000);
    expect(hint().textContent).toBe('');
    await act(async () => releases[1]!(ok));
    expect(hint().textContent).toBe(HINT);
  });

  it('前一次按停的失敗晚到：不蓋掉新的這次，也不報錯', async () => {
    vi.useFakeTimers();
    const { client, releases } = heldInterrupts();
    render(<Harness client={client} status={running} />);
    open();
    await press();
    await advance(10_000);
    await press();
    await act(async () => releases[1]!(ok));
    await act(async () => releases[0]!(refused('internal_error', '壞了')));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(stopButton().textContent).toContain('停止中…');
    await advance(10_000);
    expect(hint().textContent).toBe(HINT);
  });

  const folded = (...steps: readonly (readonly ['started' | 'finished', number])[]) =>
    reduceAll(
      emptyConversation(),
      steps.map(([kind, timestamp], seq) => ({
        type: 'event' as const,
        seq,
        event_id: `t:${String(seq)}`,
        method: 'tools' as const,
        params: {
          namespace: ['bg-1', 'tools'],
          timestamp,
          data:
            kind === 'started'
              ? {
                  event: 'tool-started' as const,
                  tool_call_id: 'w',
                  tool_name: 'gate',
                  input: '{}',
                }
              : { event: 'tool-finished' as const, tool_call_id: 'w', message: '好' },
        },
      })),
    ).entries as readonly ToolEntry[];

  it.each([
    ['同一次更新裡換手', folded(['started', 1], ['finished', 2], ['started', 3]), ''],
    ['重建過、只剩新的那一次', folded(['started', 3]), ''],
    ['重建過、仍是同一次', folded(['started', 1]), HINT],
    ['同一次又收到一顆 tool-started', folded(['started', 1], ['started', 2]), HINT],
  ])('編號重用，按停之後%s：那一行照那一次呼叫', async (_name, after, text) => {
    vi.useFakeTimers();
    const { client } = fakeClient();
    const view = render(
      <Harness client={client} status={running} tools={folded(['started', 1])} />,
    );
    open();
    await stopAndWait();
    expect(hint().textContent).toBe(HINT);
    view.rerender(<Harness client={client} status={running} tools={after} />);
    expect(hint().textContent).toBe(text);
  });

  it('同一個子代理第三次用同一編號開跑：按停那一次收完後不再說', async () => {
    vi.useFakeTimers();
    const { client } = fakeClient();
    const view = render(
      <Harness
        client={client}
        status={running}
        tools={folded(['started', 1], ['finished', 2], ['started', 3])}
      />,
    );
    open();
    await stopAndWait();
    expect(hint().textContent).toBe(HINT);
    view.rerender(
      <Harness
        client={client}
        status={running}
        tools={folded(
          ['started', 1],
          ['finished', 2],
          ['started', 3],
          ['finished', 4],
          ['started', 5],
        )}
      />,
    );
    expect(hint().textContent).toBe('');
  });

  describe('兩次委派同一個呼叫編號：各子代理只數自己 `runId` 的卡', () => {
    const delegatedAs = { kind: 'subagent', name: 'researcher', callId: 'call-d' } as const;
    const other = childTool('a1', 'running', delegatedAs, 'bg-2');

    it('按停時自己沒有工具：另一個還在跑，那一行也不出現', async () => {
      vi.useFakeTimers();
      render(<Harness client={fakeClient().client} status={running} tools={[other]} />);
      open();
      await stopAndWait();
      expect(hint().textContent).toBe('');
    });

    it('自己的工具沒收完就在；收完、新一輪在跑就不在', async () => {
      vi.useFakeTimers();
      const { client } = fakeClient();
      const view = render(
        <Harness client={client} status={running} tools={[childTool('w1'), other]} />,
      );
      open();
      await stopAndWait();
      expect(hint().textContent).toBe(HINT);
      view.rerender(
        <Harness
          client={client}
          status={running}
          tools={[childTool('w1', 'done'), childTool('w2'), other]}
        />,
      );
      expect(hint().textContent).toBe('');
    });
  });

  it('第二次按停記的是當下的卡，不沿用第一次的', async () => {
    vi.useFakeTimers();
    const { client } = fakeClient();
    const view = render(<Harness client={client} status={running} />);
    open();
    await stopAndWait();
    view.rerender(<Harness client={client} status={running} tools={[childTool('w2')]} />);
    await stopAndWait();
    expect(hint().textContent).toBe(HINT);
  });

  it('第二次按停還沒受理：過十秒也不說，不沿用第一次的受理', async () => {
    vi.useFakeTimers();
    const { client, releases } = heldInterrupts();
    render(<Harness client={client} status={running} />);
    open();
    await press();
    await act(async () => releases[0]!(ok));
    await advance(10_000);
    await press();
    await advance(10_000);
    expect(hint().textContent).toBe('');
  });

  it('按停時沒有工具、受理前才開始的那顆不算', async () => {
    vi.useFakeTimers();
    const { client, releases } = heldInterrupts();
    const view = render(<Harness client={client} status={running} tools={[]} />);
    open();
    await press();
    view.rerender(<Harness client={client} status={running} />);
    await act(async () => releases[0]!(ok));
    await advance(10_000);
    expect(hint().textContent).toBe('');
  });

  it('兩張卡、後面那張先收完：那一行還在', async () => {
    vi.useFakeTimers();
    const { client } = fakeClient();
    const view = render(
      <Harness client={client} status={running} tools={[childTool('w1'), childTool('w2')]} />,
    );
    open();
    await stopAndWait();
    view.rerender(
      <Harness
        client={client}
        status={running}
        tools={[childTool('w1'), childTool('w2', 'done')]}
      />,
    );
    expect(hint().textContent).toBe(HINT);
  });

  const say = async (body: string) => {
    fireEvent.change(input(), { target: { value: body } });
    fireEvent.submit(input().closest('form')!);
    await act(async () => undefined);
  };

  const stopAndWait = async () => {
    await press();
    await advance(10_000);
  };

  it('按停當下沒有工具在跑：不說工具還在收尾，之後新一輪叫的工具也不算', async () => {
    vi.useFakeTimers();
    const { client } = fakeClient();
    const view = render(<Harness client={client} status={running} tools={[]} />);
    open();
    await stopAndWait();
    expect(stopButton().disabled).toBe(false);
    expect(hint().textContent).toBe('');
    view.rerender(<Harness client={client} status={running} tools={[childTool('w2')]} />);
    expect(hint().textContent).toBe('');
  });

  it.each(['done', 'failed'] as const)(
    '那張卡落定（%s）、新一輪又叫了工具：那一行收掉',
    async (status) => {
      vi.useFakeTimers();
      const { client } = fakeClient();
      const view = render(<Harness client={client} status={running} />);
      open();
      await stopAndWait();
      expect(hint().textContent).toBe(HINT);
      view.rerender(
        <Harness
          client={client}
          status={running}
          tools={[childTool('w1', status), childTool('w2')]}
        />,
      );
      expect(hint().textContent).toBe('');
    },
  );

  it('十秒內就落定：不說', async () => {
    vi.useFakeTimers();
    const { client } = fakeClient();
    const view = render(<Harness client={client} status={running} />);
    open();
    await press();
    view.rerender(<Harness client={client} status={running} tools={[childTool('w1', 'done')]} />);
    await advance(10_000);
    expect(hint().textContent).toBe('');
  });

  it('兩張卡：收掉一張還在，全收完才收', async () => {
    vi.useFakeTimers();
    const { client } = fakeClient();
    const two = [childTool('w1'), childTool('w2')];
    const view = render(<Harness client={client} status={running} tools={two} />);
    open();
    await stopAndWait();
    view.rerender(
      <Harness client={client} status={running} tools={[childTool('w1', 'done'), two[1]!]} />,
    );
    expect(hint().textContent).toBe(HINT);
    view.rerender(
      <Harness
        client={client}
        status={running}
        tools={[childTool('w1', 'done'), childTool('w2', 'failed')]}
      />,
    );
    expect(hint().textContent).toBe('');
  });

  it('按停後送話、工具還在收尾：那一行在（送出中與受理之後都在），工具收完就收掉', async () => {
    vi.useFakeTimers();
    let release: (value: ControlResult) => void = () => undefined;
    const { client } = fakeClient({
      subagentSend: vi.fn(() => new Promise<ControlResult>((resolve) => (release = resolve))),
    });
    const view = render(<Harness client={client} status={running} />);
    open();
    await press();
    await say('改做別的');
    await advance(10_000);
    expect(hint().textContent).toBe(HINT);
    await act(async () => release(ok));
    expect(hint().textContent).toBe(HINT);
    view.rerender(<Harness client={client} status={running} tools={[childTool('w1', 'done')]} />);
    expect(hint().textContent).toBe('');
  });

  it('斷線重連：卡與狀態暫時沒有，補送回來仍算同一張；補送裡沒有就不算', async () => {
    vi.useFakeTimers();
    const { client } = fakeClient();
    const view = render(<Harness client={client} status={running} />);
    open();
    await stopAndWait();
    view.rerender(<Harness client={client} status={null} tools={[]} />);
    expect(hint().textContent).toBe('');
    view.rerender(<Harness client={client} status={running} />);
    expect(hint().textContent).toBe(HINT);
    view.rerender(<Harness client={client} status={running} tools={[]} />);
    expect(hint().textContent).toBe('');
  });

  it('別的子代理的卡不算，root 的卡也不算', async () => {
    vi.useFakeTimers();
    const others = [
      childTool(
        'o1',
        'running',
        { kind: 'subagent', name: 'researcher', callId: 'call-d' },
        'bg-2',
      ),
      childTool('o2', 'running', { kind: 'unattributed', namespace: ['bg-2', 'tools'] }),
      childTool('o3', 'running', { kind: 'root' }),
    ];
    render(<Harness client={fakeClient().client} status={running} tools={others} />);
    open();
    await stopAndWait();
    expect(hint().textContent).toBe('');
  });

  it('未歸屬的卡：別的子代理那張不算', async () => {
    vi.useFakeTimers();
    const others = [
      childTool('o2', 'running', { kind: 'unattributed', namespace: ['bg-2', 'tools'] }),
    ];
    render(<Harness client={fakeClient().client} status={running} tools={others} />);
    open();
    await stopAndWait();
    expect(hint().textContent).toBe('');
  });

  it('委派卡在還沒載入的那一頁（卡未歸屬）：照樣認 `runId`', async () => {
    vi.useFakeTimers();
    const { client } = fakeClient();
    const orphan = (status: ToolEntry['status']) => [
      childTool('w1', status, { kind: 'unattributed', namespace: ['bg-1', 'tools'] }),
    ];
    const view = render(<Harness client={client} status={running} tools={orphan('running')} />);
    open();
    await stopAndWait();
    expect(hint().textContent).toBe(HINT);
    view.rerender(<Harness client={client} status={running} tools={orphan('done')} />);
    expect(hint().textContent).toBe('');
  });

  it.each([
    ['被拒', async () => refused('internal_error', '壞了')],
    [
      '斷線',
      async () => {
        throw new Error('offline');
      },
    ],
  ])('停止沒送達（%s）：過了十秒也不說已要求停止', async (_kind, impl) => {
    vi.useFakeTimers();
    const { client } = fakeClient({ subagentInterrupt: vi.fn(impl) });
    render(<Harness client={client} status={running} />);
    open();
    await stopAndWait();
    expect(screen.getByRole('alert').textContent).toContain('停止沒送出去');
    expect(hint().textContent).toBe('');
  });

  it('換到別的子代理、收合再展開：不帶著舊的那一行', async () => {
    vi.useFakeTimers();
    const { client } = fakeClient();
    const both = { 'bg-1': 'running', 'bg-2': 'running' } as const;
    const view = render(<Harness client={client} status={both} />);
    open();
    await stopAndWait();
    expect(hint().textContent).toBe(HINT);
    view.rerender(
      <Harness
        client={client}
        status={both}
        entry={delegation({ ...BACKGROUND, runId: 'bg-2' })}
      />,
    );
    expect(document.querySelector('[data-subagent-panel="bg-2"]')).not.toBeNull();
    expect(hint().textContent).toBe('');
    view.rerender(<Harness client={client} status={both} />);
    await stopAndWait();
    open();
    open();
    expect(hint().textContent).toBe('');
  });

  it('停止沒送出去（被拒）：鈕恢復，卡內講一句', async () => {
    const { client } = fakeClient({
      subagentInterrupt: vi.fn(async () => refused('internal_error', '壞了')),
    });
    render(<Harness client={client} status={{ 'bg-1': 'running' }} />);
    open();
    fireEvent.click(stopButton());
    expect((await screen.findByRole('alert')).textContent).toContain('壞了');
    expect(stopButton().textContent).toBe('只停這個子代理');
  });
});

describe('面板的長相（#1694）', () => {
  const glyph = () => document.querySelector('[data-subagent-panel] [data-slot="status-glyph"]');

  it.each([
    [{ 'bg-1': 'running' } as Status, true],
    [{ 'bg-1': 'idle' } as Status, false],
    [{} as Status, false],
  ])('頂端的 StatusGlyph 只在跑著時畫（%o）', (status, shown) => {
    stubGlyphEnvironment();
    render(<Harness client={fakeClient().client} status={status} />);
    open();
    expect(glyph() !== null).toBe(shown);
  });

  it('送出鈕在輸入框裡，是表單的送出鈕：點它照樣送', async () => {
    const { client, send } = fakeClient();
    render(<Harness client={client} status={{ 'bg-1': 'running' }} />);
    open();
    const group = input().closest<HTMLElement>('[data-slot="input-group"]')!;
    const button = within(group).getByRole('button', {
      name: '送出給背景子代理',
    }) as HTMLButtonElement;
    // vendor 的 `InputGroupButton` 預設是 `type="button"`，沒改的話點了不會送。
    expect(button.type).toBe('submit');
    fireEvent.change(input(), { target: { value: '先看 A' } });
    fireEvent.click(button);
    await waitFor(() =>
      expect(send).toHaveBeenCalledExactlyOnceWith('t1', 'bg-1', '先看 A', {
        messageId: expect.any(String),
      }),
    );
  });
});

describe('子代理自己的對話（#861）', () => {
  const GUIDANCE = '\n\nYour parent agent id is "root". 收尾前回報。';
  const conversation = () =>
    historyOf([
      frame('lifecycle', { event: 'running', graph_name: 'root' }),
      ...said('human', 'h1', `查三個檔案${GUIDANCE}`),
      frame('tools', { event: 'tool-started', tool_call_id: 'c1', tool_name: 'look', input: '{}' }),
      frame('tools', { event: 'tool-finished', tool_call_id: 'c1', message: '看過了' }),
      ...said('ai', 'a1', '查完了'),
      ...said('human', 'h2', '先看 A'),
      frame('lifecycle', { event: 'completed', graph_name: 'root' }),
    ]);

  it('只顯示最近一頁（前面還有更早的）時，第一則人話不一定是任務：不標「派出的任務」，並說還有更早的', async () => {
    const { client } = fakeClient({
      subagentHistory: vi.fn(async () =>
        historyOf(
          [
            frame('lifecycle', { event: 'running', graph_name: 'root' }),
            ...said('human', 'h9', '先看 A'),
            ...said('ai', 'a9', '看過了'),
            frame('lifecycle', { event: 'completed', graph_name: 'root' }),
          ],
          true,
        ),
      ),
    });
    render(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    open();
    await waitFor(() => expect(entryKinds()).toEqual(['human', 'ai']));
    const section = document.querySelector('[data-subagent-conversation]') as HTMLElement;
    expect(within(section).queryByText('派出的任務')).toBeNull();
    expect(within(section).getByText(/更早的沒有載入/)).toBeTruthy();
  });

  it('展開讀一次：帶 thread、編號與頁大小；畫出人話、工具卡、回覆；第一則標「派出的任務」且去掉回報指示', async () => {
    const { client } = fakeClient({ subagentHistory: vi.fn(async () => conversation()) });
    render(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    expect(document.querySelector('[data-subagent-conversation]')).toBeNull();
    open();
    await waitFor(() => expect(entryKinds()).toEqual(['human', 'tool', 'ai', 'human']));
    expect(client.subagentHistory).toHaveBeenCalledExactlyOnceWith('t1', 'bg-1', {
      maxMessages: 40,
    });
    const section = document.querySelector('[data-subagent-conversation]') as HTMLElement;
    expect(within(section).getByText('派出的任務')).toBeTruthy();
    expect(within(section).getByText('查三個檔案')).toBeTruthy();
    expect(section.textContent).not.toContain('Your parent agent id');
  });

  it('讀回來之後捲到最底，看到最新的', async () => {
    // jsdom 沒有排版：scrollHeight 恆為 0、scrollTop 寫了不留。換成記得住的，才量得到有沒有捲。
    const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    const top = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
    const written: number[] = [];
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      // 只動這一區：對話列表自己的捲動邏輯看到非零高度會去呼叫 jsdom 沒有的 scrollTo。
      get(this: HTMLElement) {
        return this.closest('[data-subagent-conversation]') === null ? 0 : 500;
      },
    });
    Object.defineProperty(Element.prototype, 'scrollTop', {
      configurable: true,
      get: () => 0,
      set: (value: number) => void written.push(value),
    });
    try {
      const { client } = fakeClient({ subagentHistory: vi.fn(async () => conversation()) });
      render(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
      open();
      await waitFor(() => expect(entryKinds()).toHaveLength(4));
      expect(written).toContain(500);
    } finally {
      if (height === undefined)
        delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
      else Object.defineProperty(HTMLElement.prototype, 'scrollHeight', height);
      if (top === undefined) delete (Element.prototype as { scrollTop?: number }).scrollTop;
      else Object.defineProperty(Element.prototype, 'scrollTop', top);
    }
  });

  it('更早的還沒載入時講一句', async () => {
    const { client } = fakeClient({
      subagentHistory: vi.fn(async () => historyOf(said('human', 'h1', '任務'), true)),
    });
    render(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    open();
    expect((await screen.findByText(/只顯示最近 40 則/)).textContent).toContain('更早的沒有載入');
  });

  it('讀的時候寫「讀取中…」，讀回來就沒了', async () => {
    let resolve: (value: ThreadHistoryOutcome) => void = () => undefined;
    const { client } = fakeClient({
      subagentHistory: vi.fn(() => new Promise<ThreadHistoryOutcome>((r) => (resolve = r))),
    });
    render(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    open();
    expect(screen.getByText('讀取中…')).toBeTruthy();
    await act(async () => resolve(conversation()));
    expect(screen.queryByText('讀取中…')).toBeNull();
  });

  it('讀不回來：講一句與原因，輸入框照常能用；重新讀取成功後那句消失', async () => {
    const subagentHistory = vi
      .fn<WireClient['subagentHistory']>()
      .mockResolvedValueOnce({ kind: 'rejected', message: '沒有那份日誌' })
      .mockResolvedValue(conversation());
    render(<Harness client={fakeClient({ subagentHistory }).client} status={{ 'bg-1': 'idle' }} />);
    open();
    const error = await screen.findByText(/子代理的對話讀不回來：沒有那份日誌/);
    expect(error).toBeTruthy();
    expect(input().disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '重新讀取子代理的對話' }));
    await waitFor(() => expect(entryKinds()).toHaveLength(4));
    expect(document.querySelector('[data-subagent-history-error]')).toBeNull();
  });

  it('重讀失敗時保留上一次讀到的，不把畫面清空', async () => {
    const subagentHistory = vi
      .fn<WireClient['subagentHistory']>()
      .mockResolvedValueOnce(conversation())
      .mockResolvedValue({ kind: 'rejected', message: '暫時讀不到' });
    render(<Harness client={fakeClient({ subagentHistory }).client} status={{ 'bg-1': 'idle' }} />);
    open();
    await waitFor(() => expect(entryKinds()).toHaveLength(4));
    fireEvent.click(screen.getByRole('button', { name: '重新讀取子代理的對話' }));
    await screen.findByText(/暫時讀不到/);
    expect(entryKinds()).toHaveLength(4);
  });

  it('已收線而讀不到：講「讀不到了」，不用紅字報錯', async () => {
    const subagentHistory = vi.fn<WireClient['subagentHistory']>(async () => ({
      kind: 'rejected',
      message: 'subagent_not_found',
    }));
    render(<Harness client={fakeClient({ subagentHistory }).client} status={{}} />);
    open();
    const line = await screen.findByText('這個子代理的對話讀不到了。');
    expect(line.className).not.toContain('destructive');
    expect(document.body.textContent).not.toContain('subagent_not_found');
  });

  it('拋錯（連線出問題）也當讀不回來，不吞掉', async () => {
    const subagentHistory = vi.fn(async () => {
      throw new Error('boom');
    });
    render(<Harness client={fakeClient({ subagentHistory }).client} status={{ 'bg-1': 'idle' }} />);
    open();
    expect(await screen.findByText(/子代理的對話讀不回來：連線出了問題/)).toBeTruthy();
  });

  it('跑著翻成閒著（或收線）時再讀一次；沒翻就不重讀', async () => {
    const { client } = fakeClient();
    const view = render(<Harness client={client} status={{ 'bg-1': 'running' }} />);
    open();
    await waitFor(() => expect(client.subagentHistory).toHaveBeenCalledTimes(1));
    view.rerender(<Harness client={client} status={{ 'bg-1': 'running' }} />);
    await act(async () => undefined);
    expect(client.subagentHistory).toHaveBeenCalledTimes(1);
    view.rerender(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    await waitFor(() => expect(client.subagentHistory).toHaveBeenCalledTimes(2));
    view.rerender(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    await act(async () => undefined);
    expect(client.subagentHistory).toHaveBeenCalledTimes(2);
  });

  it('送出成功之後再讀一次；送不出去就不重讀', async () => {
    const refused = vi.fn<WireClient['subagentSend']>(async () => ({
      type: 'error',
      id: 1,
      error: 'subagent_closed',
      message: 'x',
    }));
    const { client } = fakeClient({ subagentSend: refused });
    render(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    open();
    await waitFor(() => expect(client.subagentHistory).toHaveBeenCalledTimes(1));
    fireEvent.change(input(), { target: { value: '嗨' } });
    fireEvent.submit(input().closest('form')!);
    await screen.findByRole('alert');
    expect(client.subagentHistory).toHaveBeenCalledTimes(1);

    const good = fakeClient();
    cleanup();
    render(<Harness client={good.client} status={{ 'bg-1': 'idle' }} />);
    open();
    await waitFor(() => expect(good.client.subagentHistory).toHaveBeenCalledTimes(1));
    fireEvent.change(input(), { target: { value: '嗨' } });
    fireEvent.submit(input().closest('form')!);
    await waitFor(() => expect(good.client.subagentHistory).toHaveBeenCalledTimes(2));
  });

  it('本地回聲：歷史已經有的不再畫（重複），還沒寫進日誌的留著', async () => {
    const subagentHistory = vi.fn(async () => conversation());
    const { client } = fakeClient({ subagentHistory });
    // 跑著：送出受理就恢復（閒著的話要等它跑起來，連送兩句會被擋，#1271）。
    render(<Harness client={client} status={{ 'bg-1': 'running' }} />);
    open();
    await waitFor(() => expect(entryKinds()).toHaveLength(4));
    // 「先看 A」歷史裡已有；「再看 B」還沒。
    for (const line of ['先看 A', '再看 B']) {
      fireEvent.change(input(), { target: { value: line } });
      fireEvent.submit(input().closest('form')!);
      await waitFor(() => expect(input().value).toBe(''));
    }
    const echoes = () =>
      [...document.querySelectorAll('[data-subagent-echo]')].map((n) => n.textContent);
    await waitFor(() => expect(echoes()).toHaveLength(1));
    expect(echoes()[0]).toContain('再看 B');
  });

  it('子代理跑完之後，到那一刻為止送出的回聲收掉：歷史只讀最近一頁、人話掉出頁外也不會留下重複的泡泡', async () => {
    const outOfWindow = historyOf(
      [
        frame('lifecycle', { event: 'running', graph_name: 'root' }),
        ...said('human', 'h9', '很後面的一句'),
        ...said('ai', 'a9', '好'),
        frame('lifecycle', { event: 'completed', graph_name: 'root' }),
      ],
      true,
    );
    const { client } = fakeClient({ subagentHistory: vi.fn(async () => outOfWindow) });
    const view = render(<Harness client={client} status={{ 'bg-1': 'running' }} />);
    open();
    fireEvent.change(input(), { target: { value: '很早的一句' } });
    fireEvent.click(screen.getByRole('button', { name: '送出給背景子代理' }));
    await waitFor(() => expect(document.querySelector('[data-subagent-echo]')).not.toBeNull());
    // 還在跑：領走之前，回聲要留著。
    // 跑完：它已經在日誌裡，只是這一頁沒涵蓋到。
    view.rerender(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    await waitFor(() => expect(document.querySelector('[data-subagent-echo]')).toBeNull());
    // 之後再送的還是會留著，直到下一次跑完。
    fireEvent.change(input(), { target: { value: '新的一句' } });
    fireEvent.click(screen.getByRole('button', { name: '送出給背景子代理' }));
    await waitFor(() => expect(document.querySelector('[data-subagent-echo]')).not.toBeNull());
    expect(document.querySelector('[data-subagent-echo]')?.textContent).toContain('新的一句');
  });

  it('後到的舊回應不覆蓋新的', async () => {
    const resolvers: ((value: ThreadHistoryOutcome) => void)[] = [];
    const { client } = fakeClient({
      subagentHistory: vi.fn(() => new Promise<ThreadHistoryOutcome>((r) => resolvers.push(r))),
    });
    render(<Harness client={client} status={{ 'bg-1': 'idle' }} />);
    open();
    await waitFor(() => expect(resolvers).toHaveLength(1));
    // 讀取中重新讀取的鈕是停用的；用送出觸發第二次讀取。
    fireEvent.change(input(), { target: { value: '嗨' } });
    fireEvent.submit(input().closest('form')!);
    await waitFor(() => expect(resolvers).toHaveLength(2));
    await act(async () => resolvers[1]!(historyOf(said('human', 'h1', '新的'))));
    await act(async () => resolvers[0]!(historyOf(said('human', 'h1', '舊的'))));
    expect(document.querySelector('[data-subagent-conversation]')?.textContent).toContain('新的');
    expect(document.querySelector('[data-subagent-conversation]')?.textContent).not.toContain(
      '舊的',
    );
  });
});

describe('「跳到最新」浮鈕讓開這一列（#1295）', () => {
  /** jsdom 沒有版面：框的位置自己給。 */
  const box = (top: number, left = 100, width = 200, height = 40) =>
    ({
      top,
      left,
      width,
      height,
      right: left + width,
      bottom: top + height,
      x: left,
      y: top,
    }) as DOMRect;

  it('輸入列標了要讓；浮鈕壓到它就藏，捲開就回來，浮鈕自己有焦點時不藏', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    render(<Harness client={fakeClient().client} status={{ 'bg-1': 'idle' }} />);
    open();
    const form = input().closest('form')!;
    expect(form.hasAttribute(SCROLL_BUTTON_AVOID)).toBe(true);

    const viewport = document.querySelector<HTMLElement>(
      '[data-slot="message-scroller-viewport"]',
    )!;
    const button = document.querySelector<HTMLElement>('[data-slot="message-scroller-button"]')!;
    expect(button.className).toContain('data-[obscuring]:invisible');
    vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(box(600, 172, 32, 32));
    const formBox = vi.spyOn(form, 'getBoundingClientRect');

    const scrollTo = (top: number) => {
      formBox.mockReturnValue(box(top));
      fireEvent.scroll(viewport);
      vi.advanceTimersToNextFrame();
    };

    scrollTo(590);
    expect(button.hasAttribute(SCROLL_BUTTON_OBSCURING)).toBe(true);
    scrollTo(300);
    expect(button.hasAttribute(SCROLL_BUTTON_OBSCURING)).toBe(false);
    button.focus();
    scrollTo(590);
    expect(button.hasAttribute(SCROLL_BUTTON_OBSCURING)).toBe(false);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
});

describe('按停後暫停著的話（#4372）', () => {
  const RUNNING = { 'bg-1': 'running' } as const;
  const IDLE = { 'bg-1': 'idle' } as const;
  const echoTexts = () =>
    [...document.querySelectorAll('[data-subagent-echo]')].map(
      (node) => node.querySelector('span:nth-child(2)')?.textContent,
    );
  const notice = () => document.querySelector('[data-subagent-pending]')?.textContent;
  const paused = (total: number, ...messageIds: string[]) => ({ 'bg-1': { total, messageIds } });
  /** 這個分頁依送出順序給每一句的編號。 */
  const idsOf = (client: WireClient) =>
    vi.mocked(client.subagentSend).mock.calls.map((call) => call[3]!.messageId!);
  const lineFor = (count: number) => `還有 ${String(count)} 句沒跑，下次送話時會先處理`;
  /** 歷史由測試隨時改：模擬子代理日誌長出新的人話。 */
  function setup() {
    const log: Event[] = [];
    const history = vi.fn(async () => historyOf([...log]));
    const fake = fakeClient({ subagentHistory: history });
    return { ...fake, history, log };
  }
  async function say(text: string) {
    const calls = () => document.querySelectorAll('[data-subagent-echo]').length;
    const before = calls();
    await waitFor(() => expect(input().disabled).toBe(false));
    fireEvent.change(input(), { target: { value: text } });
    await act(async () => void fireEvent.submit(input().closest('form')!));
    await waitFor(() => expect(calls()).toBeGreaterThan(before));
  }

  /** 送出、不等回聲畫出來（被拒，或回聲當場被歷史消掉）。 */
  async function submitText(text: string) {
    await waitFor(() => expect(input().disabled).toBe(false));
    fireEvent.change(input(), { target: { value: text } });
    await act(async () => void fireEvent.submit(input().closest('form')!));
  }

  it('沒有暫停的話：那一行是空的', () => {
    render(<Harness client={fakeClient().client} status={IDLE} />);
    open();
    expect(notice()).toBe('');
    expect(document.querySelector('[data-subagent-pending]')?.classList).toContain('sr-only');
  });

  it('停下時最後那幾句回聲留著、寫出句數；再送話跑完後那一行收掉、不重複', async () => {
    const { client, log } = setup();
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await say('跑過的');
    await say('暫停的');
    log.push(...said('human', 'h1', '跑過的'));
    view.rerender(<Harness client={client} status={IDLE} pending={paused(1, idsOf(client)[1]!)} />);
    await waitFor(() => expect(echoTexts()).toEqual(['暫停的']));
    expect(notice()).toBe(lineFor(1));

    await say('新的');
    view.rerender(<Harness client={client} status={RUNNING} />);
    expect(notice()).toBe('');
    expect(echoTexts()).toEqual(['暫停的', '新的']);
    log.push(...said('human', 'h2', '暫停的'), ...said('human', 'h3', '新的'));
    view.rerender(<Harness client={client} status={IDLE} />);
    await waitFor(() => expect(entryKinds()).toEqual(['human', 'human', 'human']));
    expect(echoTexts()).toEqual([]);
  });

  it('重新整理後（沒有回聲、歷史是空的）：那一行還在', () => {
    render(<Harness client={fakeClient().client} status={IDLE} pending={paused(2)} />);
    open();
    expect(notice()).toBe(lineFor(2));
    // 有句數時是看得到的那一行，不只唸給報讀器。
    expect(document.querySelector('[data-subagent-pending]')?.classList).not.toContain('sr-only');
  });

  it('送話回「叫不醒」、照收線畫之後，那一行收掉', async () => {
    const { client } = fakeClient({
      subagentSend: vi.fn(async () => refused('subagent_not_found')),
    });
    render(<Harness client={client} status={IDLE} pending={paused(1, '別處的')} />);
    open();
    fireEvent.change(input(), { target: { value: '嗨' } });
    await act(async () => void fireEvent.submit(input().closest('form')!));
    await waitFor(() => expect(notice()).toBe(''));
  });

  it('受理回得比「閒著、還有 1 句」晚：早就跑過的那一句照樣收掉', async () => {
    const releases: (() => void)[] = [];
    const client = fakeClient({
      subagentSend: vi.fn(() => new Promise<ControlResult>((r) => releases.push(() => r(ok)))),
    }).client;
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    for (const text of ['跑過的', '暫停的']) {
      await waitFor(() => expect(input().disabled).toBe(false));
      fireEvent.change(input(), { target: { value: text } });
      fireEvent.submit(input().closest('form')!);
      if (text === '跑過的') await act(async () => releases[0]!());
    }
    view.rerender(<Harness client={client} status={IDLE} pending={paused(1, idsOf(client)[1]!)} />);
    await act(async () => releases[1]!());
    await waitFor(() => expect(echoTexts()).toEqual(['暫停的']));
  });

  it('新的一句受理了、快照還沒翻成跑著：暫停的那句不被擠掉', async () => {
    const { client } = setup();
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await say('暫停的');
    view.rerender(<Harness client={client} status={IDLE} pending={paused(1, idsOf(client)[0]!)} />);
    await say('新的');
    expect(echoTexts()).toEqual(['暫停的', '新的']);
  });

  it('暫停的那句跟跑過的同字：照樣看得到', async () => {
    const { client, log } = setup();
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await say('繼續');
    await say('繼續');
    log.push(...said('human', 'h1', '繼續'));
    view.rerender(<Harness client={client} status={IDLE} pending={paused(1, idsOf(client)[1]!)} />);
    await waitFor(() => expect(entryKinds()).toEqual(['human']));
    expect(echoTexts()).toEqual(['繼續']);
  });

  it('沒有暫停的話時，舊的同字回聲掉出那一頁不會吃掉新那一句的歷史', async () => {
    const { client, log } = setup();
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await say('繼續');
    view.rerender(<Harness client={client} status={IDLE} />);
    await act(async () => {});
    view.rerender(<Harness client={client} status={RUNNING} />);
    log.push(...said('human', 'h9', '繼續'));
    await waitFor(() => expect(input().disabled).toBe(false));
    fireEvent.change(input(), { target: { value: '繼續' } });
    await act(async () => void fireEvent.submit(input().closest('form')!));
    await waitFor(() => expect(entryKinds()).toEqual(['human']));
    expect(echoTexts()).toEqual([]);
  });

  it('句數裡有主代理傳的：已經跑過的回聲不重複', async () => {
    const { client, log } = setup();
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await say('跑過的');
    log.push(...said('human', 'h1', '跑過的'));
    view.rerender(<Harness client={client} status={IDLE} pending={paused(1)} />);
    await waitFor(() => expect(entryKinds()).toEqual(['human']));
    expect(echoTexts()).toEqual([]);
    expect(notice()).toBe(lineFor(1));
  });

  it('句數歸零、中間那顆「跑著」沒畫到：回聲照樣收掉、歷史重讀', async () => {
    const { client, history } = setup();
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await say('暫停的');
    view.rerender(<Harness client={client} status={IDLE} pending={paused(1, idsOf(client)[0]!)} />);
    await waitFor(() => expect(echoTexts()).toEqual(['暫停的']));
    const reads = history.mock.calls.length;
    view.rerender(<Harness client={client} status={IDLE} />);
    await waitFor(() => expect(echoTexts()).toEqual([]));
    expect(history.mock.calls.length).toBeGreaterThan(reads);
  });

  it('收合再展開：只留還暫停的那幾句', async () => {
    const { client } = setup();
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await say('跑過的');
    await say('暫停的');
    view.rerender(<Harness client={client} status={IDLE} pending={paused(1, idsOf(client)[1]!)} />);
    const toggle = within(screen.getByTestId('tool-entry')).getAllByRole('button')[0]!;
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    await waitFor(() => expect(echoTexts()).toEqual(['暫停的']));
  });

  it('跑著時收合再展開：歷史讀回來之後，還沒寫進日誌的回聲照樣在', async () => {
    const { client, history } = setup();
    render(<Harness client={client} status={RUNNING} />);
    open();
    await say('還沒領走');
    const toggle = within(screen.getByTestId('tool-entry')).getAllByRole('button')[0]!;
    fireEvent.click(toggle);
    const reads = history.mock.calls.length;
    fireEvent.click(toggle);
    await waitFor(() => expect(history.mock.calls.length).toBeGreaterThan(reads));
    await act(async () => {});
    expect(echoTexts()).toEqual(['還沒領走']);
  });

  it('閒著時收合再展開：跑完而掉出那一頁的回聲不再冒出來', async () => {
    const { client } = fakeClient({
      subagentHistory: vi.fn(async () => historyOf(said('human', 'h9', '很後面的一句'), true)),
    });
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await say('很早的一句');
    view.rerender(<Harness client={client} status={IDLE} />);
    const toggle = within(screen.getByTestId('tool-entry')).getAllByRole('button')[0]!;
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    await waitFor(() => expect(entryKinds()).toEqual(['human']));
    expect(echoTexts()).toEqual([]);
  });

  const toggleCard = () =>
    fireEvent.click(within(screen.getByTestId('tool-entry')).getAllByRole('button')[0]!);
  /** 歷史只有最後那一頁：內容由測試在送完話之後放進 `page`。 */
  function onePage(over: Partial<WireClient> = {}) {
    const page: Event[] = [];
    const { client } = fakeClient({
      subagentHistory: vi.fn(async () => historyOf(page, true)),
      ...over,
    });
    return { client, page };
  }

  it.each([
    ['跑完而掉出那一頁的回聲不冒出來', ['很早的一句'], '很後面的一句'],
    ['同字兩句舊的掉出那一頁也不重複', ['繼續', '繼續'], '繼續'],
  ])('暫停的是主代理的話，收合再展開：%s', async (_name, texts, onPage) => {
    const { client, page } = onePage();
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    for (const text of texts) await say(text);
    page.push(...said('human', 'h9', onPage));
    view.rerender(<Harness client={client} status={IDLE} />);
    view.rerender(<Harness client={client} status={RUNNING} />);
    view.rerender(<Harness client={client} status={IDLE} pending={paused(1)} />);
    toggleCard();
    toggleCard();
    await waitFor(() => expect(entryKinds()).toEqual(['human']));
    expect(echoTexts()).toEqual([]);
  });

  it('停下時只有主代理的話暫停著：自己送過、掉出那一頁的那一句收掉', async () => {
    const { client, page } = onePage();
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await say('很早的一句');
    page.push(...said('human', 'h9', '很後面的一句'));
    view.rerender(<Harness client={client} status={IDLE} pending={paused(1)} />);
    await waitFor(() => expect(entryKinds()).toEqual(['human']));
    expect(echoTexts()).toEqual([]);
    expect(notice()).toBe(lineFor(1));
  });

  it('收合著的時候跑完又開始下一輪：展開時舊的回聲不在', async () => {
    const { client, page } = onePage();
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await say('很早的一句');
    page.push(...said('human', 'h9', '很後面的一句'));
    toggleCard();
    view.rerender(<Harness client={client} status={IDLE} />);
    view.rerender(<Harness client={client} status={RUNNING} />);
    toggleCard();
    await waitFor(() => expect(entryKinds()).toEqual(['human']));
    expect(echoTexts()).toEqual([]);
  });

  it('清單裡是別的分頁送的：寫句數，收掉的回聲不冒出來', async () => {
    const { client, page } = onePage();
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await say('很早的一句');
    page.push(...said('human', 'h9', '很後面的一句'));
    view.rerender(<Harness client={client} status={IDLE} />);
    view.rerender(<Harness client={client} status={IDLE} pending={paused(1, '別的分頁的')} />);
    await waitFor(() => expect(entryKinds()).toEqual(['human']));
    expect(echoTexts()).toEqual([]);
    expect(notice()).toBe(lineFor(1));
  });

  it('只有主代理的話暫停著：舊的同字回聲掉出那一頁不會吃掉新那一句的歷史', async () => {
    const { client, page } = onePage();
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await say('繼續');
    view.rerender(<Harness client={client} status={IDLE} pending={paused(1)} />);
    await act(async () => {});
    page.push(...said('human', 'h9', '繼續'));
    await submitText('繼續');
    await waitFor(() => expect(entryKinds()).toEqual(['human']));
    expect(echoTexts()).toEqual([]);
  });

  it('沒受理的那一句不算在送過的裡面：暫停的那句照樣留著', async () => {
    const results = [ok, refused('unknown_error')];
    const { client } = fakeClient({ subagentSend: vi.fn(async () => results.shift()!) });
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await say('暫停的');
    await submitText('沒受理');
    view.rerender(<Harness client={client} status={IDLE} pending={paused(1, idsOf(client)[0]!)} />);
    await waitFor(() => expect(echoTexts()).toEqual(['暫停的']));
  });

  it('受理前子代理就停了、沒有暫停的話：受理後這一句的回聲照樣畫', async () => {
    let release!: () => void;
    const { client } = fakeClient({
      subagentSend: vi.fn(() => new Promise<ControlResult>((r) => (release = () => r(ok)))),
    });
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    fireEvent.change(input(), { target: { value: '剛送的' } });
    fireEvent.submit(input().closest('form')!);
    view.rerender(<Harness client={client} status={IDLE} />);
    // 受理前不畫。
    expect(echoTexts()).toEqual([]);
    await act(async () => release());
    expect(echoTexts()).toEqual(['剛送的']);
  });

  it('換到別條 thread 再換回來：別條的快照不收掉這一條的回聲', async () => {
    const { client } = setup();
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await say('還沒跑');
    view.rerender(<Harness client={client} status={{}} threadId="t2" />);
    view.rerender(<Harness client={client} status={RUNNING} />);
    await waitFor(() => expect(echoTexts()).toEqual(['還沒跑']));
  });

  it.each([
    ['主代理那句跑掉', paused(1), paused(0)],
    ['句數相同、換了一句', paused(1, '甲'), paused(1, '乙')],
    ['清單相同、句數少了', paused(2, '甲'), paused(1, '甲')],
  ])('中間那顆「跑著」沒畫到、%s：歷史重讀', async (_name, before, after) => {
    const { client, history } = setup();
    const view = render(<Harness client={client} status={IDLE} pending={before} />);
    open();
    await act(async () => {});
    const reads = history.mock.calls.length;
    view.rerender(<Harness client={client} status={IDLE} pending={after} />);
    await waitFor(() => expect(history.mock.calls.length).toBeGreaterThan(reads));
  });

  it('跑著時送話回「叫不醒」：照收線，先前的回聲收掉', async () => {
    const results = [ok, refused('subagent_not_found')];
    const { client } = fakeClient({ subagentSend: vi.fn(async () => results.shift()!) });
    render(<Harness client={client} status={RUNNING} />);
    open();
    await say('先前的');
    await submitText('叫不醒的');
    await waitFor(() => expect(echoTexts()).toEqual([]));
  });

  it('X 暫停 → 說 Y → 說 Z、Z 被 X 那一輪領走 → 按停：只畫 Y', async () => {
    const { client, log } = setup();
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await say('X');
    view.rerender(<Harness client={client} status={IDLE} pending={paused(1, idsOf(client)[0]!)} />);
    await say('Y');
    view.rerender(<Harness client={client} status={RUNNING} />);
    await say('Z');
    log.push(...said('human', 'h1', 'X'), ...said('human', 'h2', 'Z'));
    view.rerender(<Harness client={client} status={IDLE} pending={paused(1, idsOf(client)[1]!)} />);
    await waitFor(() => expect(entryKinds()).toEqual(['human', 'human']));
    expect(echoTexts()).toEqual(['Y']);
  });

  it('清單換成只有後一句、中間那顆「跑著」沒畫到：只畫清單裡那一句', async () => {
    const { client } = setup();
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await say('甲');
    await say('乙');
    const [first, second] = idsOf(client);
    view.rerender(<Harness client={client} status={IDLE} pending={paused(1, first!)} />);
    await waitFor(() => expect(echoTexts()).toEqual(['甲']));
    await say('丙');
    view.rerender(<Harness client={client} status={IDLE} pending={paused(1, second!)} />);
    await waitFor(() => expect(echoTexts()).toEqual(['乙']));
  });

  it('受理比較舊的「閒著」快照先到：後來清單裡有它，照樣畫，再跑起來也還在', async () => {
    const { client } = setup();
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await say('X');
    await say('W');
    const [x, w] = idsOf(client);
    view.rerender(<Harness client={client} status={IDLE} pending={paused(1, x!)} />);
    await waitFor(() => expect(echoTexts()).toEqual(['X']));
    view.rerender(<Harness client={client} status={RUNNING} />);
    view.rerender(<Harness client={client} status={IDLE} pending={paused(1, w!)} />);
    await waitFor(() => expect(echoTexts()).toEqual(['W']));
    view.rerender(<Harness client={client} status={RUNNING} />);
    expect(echoTexts()).toEqual(['W']);
  });

  it.each([
    ['之後受理', ok, ['X', 'W']],
    ['之後被拒', refused('unknown_error'), ['X']],
  ])('送話請求比按停晚到、%s：暫停的那句一直在', async (_name, result, after) => {
    let release!: () => void;
    let calls = 0;
    const { client } = fakeClient({
      subagentSend: vi.fn(() =>
        ++calls === 1
          ? Promise.resolve(ok)
          : new Promise<ControlResult>((r) => (release = () => r(result))),
      ),
    });
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await say('X');
    await submitText('W');
    view.rerender(<Harness client={client} status={IDLE} pending={paused(1, idsOf(client)[0]!)} />);
    await act(async () => {});
    expect(echoTexts()).toEqual(['X']);
    await act(async () => release());
    expect(echoTexts()).toEqual(after);
  });

  it('送話丟例外之後再送一句、跑完：回聲收掉', async () => {
    let calls = 0;
    const { client, page } = onePage({
      subagentSend: vi.fn(async () => {
        if (++calls === 1) throw new Error('斷網');
        return ok;
      }),
    });
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await submitText('沒送到');
    await say('跑過的');
    // 沒受理的那一句不因為後一句受理了就畫出來。
    expect(echoTexts()).toEqual(['跑過的']);
    page.push(...said('human', 'h9', '很後面的一句'));
    view.rerender(<Harness client={client} status={IDLE} />);
    await waitFor(() => expect(entryKinds()).toEqual(['human']));
    expect(echoTexts()).toEqual([]);
  });

  it('每一句的編號都不同，同字也是', async () => {
    const { client } = setup();
    render(<Harness client={client} status={RUNNING} />);
    open();
    await say('繼續');
    await say('繼續');
    expect(new Set(idsOf(client)).size).toBe(2);
  });

  it('對閒著的剛送出、別的子代理的快照一變：這一句不收', async () => {
    const { client } = setup();
    const view = render(<Harness client={client} status={IDLE} />);
    open();
    await say('剛送的');
    view.rerender(<Harness client={client} status={{ ...IDLE, 'bg-2': 'running' }} />);
    view.rerender(<Harness client={client} status={{ ...IDLE, 'bg-2': 'idle' }} />);
    expect(echoTexts()).toEqual(['剛送的']);
  });

  it('換了 thread 再送話：上一條的回聲不帶過來', async () => {
    const { client } = setup();
    const view = render(<Harness client={client} status={RUNNING} />);
    open();
    await say('上一條的');
    view.rerender(<Harness client={client} status={RUNNING} threadId="t2" />);
    await submitText('這一條的');
    await waitFor(() => expect(echoTexts()).toEqual(['這一條的']));
  });
});
