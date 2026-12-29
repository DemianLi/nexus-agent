/**
 * 開對話時沒連上的 MCP，之後每輪開頭再試、連上就補上工具（#4628）：在產品的組裝（`createNexusAgent`）裡量，宿主是假的，
 * 兩個 loop 都跑。整台 serve 的那一份在 `per-thread.integration.mcp-late-tools.test.ts`；只看狀態機的在 `@nexus/plugin-mcp` 的 `rounds.test.ts`。
 */

import { HumanMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import {
  createHostServicesPlugin,
  isMachineMessage,
  SessionRegistry,
  sourceKwargs,
  toLoggedMessage,
} from '@nexus/core';
import type { AgentLoopKind, SessionEvent, SessionLog } from '@nexus/core';
import { MCP_HOST_BRIDGE_SERVICE, MCP_HOST_ROW_SERVICE } from '@nexus/plugin-mcp';
import type { HostCaller } from '@nexus/plugin-mcp';
import {
  MCP_SERVER_STATE_MARKER,
  MCP_SERVER_STATE_SOURCE,
  serverStateMarkOf,
  serverStateMessage,
} from '@nexus/tools';
import { GENERAL_PURPOSE_SUBAGENT } from 'deepagents';
import { describe, expect, it, onTestFinished } from 'vitest';

import { createNexusAgent } from './agent-factory.js';
import { createRemovedMcpNotices } from './mcp-removed-notice.js';
import { mcpRows } from './mcp-rows.fixture.js';
import { toAgentInvocation } from './messages.js';
import { ScriptedChatModel } from './scripted-model.js';
import type { ScriptedTurn } from './scripted-model.js';

/** 假宿主上的一台：`down` 是沒連上，`hidden` 是停用中，其餘是它的工具。 */
interface FakeServer {
  down?: string;
  hidden?: boolean;
  tools: readonly string[];
  description?: string;
  instructions?: string;
}

function fakeHost(servers: Record<string, FakeServer>) {
  /** 收到的 `tools/call`：`<server>/<工具>`。 */
  const calls: string[] = [];
  const bound = new Map<number, string>();
  let next = 0;
  const caller: HostCaller = {
    lateMount: true,
    onReady: () => () => undefined,
    call: (_service, method, payload, options = {}) => {
      const id = (next += 1);
      options.onId?.(id);
      const send = (value: unknown): { chunks: number; bytes: number } => {
        const text = JSON.stringify(value);
        options.onChunk?.(text);
        return { chunks: 1, bytes: Buffer.byteLength(text) };
      };
      if (method === 'open') {
        const { serverName } = (payload as { server: { serverName: string } }).server;
        const server = servers[serverName]!;
        const up = server.down === undefined;
        bound.set(id, serverName);
        const ready = send({
          tools: up
            ? server.tools.map((name) => ({
                name,
                description: server.description ?? name,
                inputSchema: { type: 'object', properties: {} },
              }))
            : [],
          instructions:
            up && server.instructions !== undefined
              ? `### MCP server: ${serverName}\n\n${server.instructions}`
              : '',
          warning: server.down ?? null,
          hidden: server.hidden === true,
        });
        options.onChunk?.({ ready });
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => {
            bound.delete(id);
            reject(new Error('取消了'));
          });
        });
      }
      const { open, params } = payload as { open: number; params: string };
      calls.push(`${bound.get(open)!}/${(JSON.parse(params) as { name: string }).name}`);
      return Promise.resolve(send({ content: [{ type: 'text', text: '來自宿主' }] }));
    },
  };
  return { caller, calls, bindings: () => [...bound.values()] };
}

const text = (message: BaseMessage | undefined): string => message?.text ?? '';
const systemOf = (prompt: readonly BaseMessage[]): string =>
  text(prompt.find((message) => message.getType() === 'system'));
const marksOf = (events: readonly SessionEvent[]): string[] =>
  events.flatMap((event) => {
    const mark = serverStateMarkOf(event);
    return mark === undefined ? [] : [`${mark.server}:${mark.state}`];
  });

type Options = Partial<Parameters<typeof createNexusAgent>[0]>;

async function conversation(
  loop: AgentLoopKind,
  servers: Record<string, FakeServer>,
  turns: readonly ScriptedTurn[],
  rows: readonly object[],
  options: Options & { readonly caller?: HostCaller; readonly announced?: string } = {},
) {
  const { caller, announced, ...rest } = options;
  const host = fakeHost(servers);
  const model = new ScriptedChatModel({ turns });
  const configs = rows.map((row) => ({
    connection: { transport: 'http', url: 'https://mcp.example.test/mcp' },
    approval: { default: 'allow' },
    ...row,
  }));
  const mcp = configs.length === 0 ? [] : await mcpRows(...configs);
  const warnings: string[] = [];
  const built = await createNexusAgent({
    model,
    checkpointer: new MemorySaver(),
    agentLoop: loop,
    plugins: [
      createHostServicesPlugin({
        [MCP_HOST_ROW_SERVICE]: ({ serverName }: { serverName: string }) => ({ serverName }),
        [MCP_HOST_BRIDGE_SERVICE]: caller ?? host.caller,
      } as never),
      ...mcp,
    ],
    ...rest,
  });
  built.onWarning((warning) => warnings.push(JSON.stringify(warning)));
  const sessions = new SessionRegistry('late');
  if (announced !== undefined) {
    // 先前講過這一台沒連上。
    const { content, additionalKwargs } = serverStateMessage({
      server: announced,
      state: 'not-connected',
    });
    const source = { kind: 'plugin', plugin: MCP_SERVER_STATE_SOURCE } as const;
    const message = new HumanMessage({
      content,
      additional_kwargs: { ...additionalKwargs, ...sourceKwargs(source) },
    });
    sessions.root.append('user/message', { message: toLoggedMessage(message), source });
  }
  const detach = built.attachSession(sessions);
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    detach();
    await built.dispose();
  };
  onTestFinished(close);
  return {
    host,
    model,
    close,
    warnings: () => warnings.join('\n'),
    marks: () => marksOf(sessions.root.events),
    events: () => sessions.root.events,
    /** 說一句，回這一句的第一份 prompt 與工具名。 */
    say: async (prompt: string) => {
      const from = model.prompts.length;
      sessions.root.append('turn/start', { kind: 'message', text: prompt });
      const result: unknown = await built.agent.invoke(toAgentInvocation(prompt), {
        configurable: { thread_id: 'late' },
      });
      return { prompt: model.prompts[from]!, tools: model.boundToolNames, result };
    },
  };
}

const plain = (count: number): ScriptedTurn[] =>
  Array.from({ length: count }, (_, index) => ({ content: `第 ${String(index)} 句` }));
const calling = (name: string): ScriptedTurn => ({
  content: '',
  toolCalls: [{ name, args: {} }],
});

describe.each(['native', 'langgraph'] as const)('補上的工具（%s）', (loop) => {
  it('補上那一輪叫得到、訊息剛好一則、不算人話；對話關掉就放掉綁定', async () => {
    const servers: Record<string, FakeServer> = {
      crm: { down: '私密原因', tools: ['get'], instructions: '先查再答。' },
    };
    const talk = await conversation(
      loop,
      servers,
      [...plain(1), calling('mcp__crm__get'), ...plain(2)],
      [{ serverName: 'crm' }],
    );
    const before = await talk.say('一');
    expect(before.tools).not.toContain('mcp__crm__get');
    expect(systemOf(before.prompt)).toContain('- "crm": not connected');
    expect(talk.marks()).toEqual(['crm:not-connected']);
    delete servers.crm!.down;
    const after = await talk.say('二');
    expect(after.tools).toContain('mcp__crm__get');
    expect(talk.host.calls).toEqual(['crm/get']);
    expect(systemOf(after.prompt)).toContain('先查再答。');
    expect(systemOf(after.prompt)).not.toContain('cannot be used now');
    const notice = after.prompt.at(-1)!;
    expect(notice.additional_kwargs[MCP_SERVER_STATE_MARKER]).toEqual({
      server: 'crm',
      state: 'available',
    });
    expect(isMachineMessage(notice)).toBe(true);
    await talk.say('三');
    expect(talk.marks()).toEqual(['crm:not-connected', 'crm:available']);
    expect(JSON.stringify([talk.model.prompts, talk.events()])).not.toContain('私密原因');
    expect(talk.warnings()).toContain('補上 1 個工具');
    expect(talk.host.bindings()).toEqual(['crm']);
    await talk.close();
    expect(talk.host.bindings()).toEqual([]);
  });

  it.each([
    ['ask', { default: 'ask' }, []],
    ['exempt', { default: 'ask', exempt: ['get.it'] }, ['crm/get.it']],
    ['allow', { default: 'allow' }, ['crm/get.it']],
  ])('嵌入版照設定：%s', async (_label, approval, ran) => {
    const servers: Record<string, FakeServer> = { crm: { down: 'x', tools: ['get.it', 'set'] } };
    const { publicToolName } = await import('@nexus/plugin-mcp');
    const talk = await conversation(
      loop,
      servers,
      [...plain(1), calling(publicToolName('crm', 'get.it')), ...plain(1)],
      [{ serverName: 'crm', approval }],
      { profile: 'embed' },
    );
    await talk.say('一');
    delete servers.crm!.down;
    const { result } = await talk.say('二');
    expect(talk.host.calls).toEqual(ran);
    // native 沒人可問就回絕；langgraph 停在中斷上。理由兩邊都在結果裡。
    const judged = JSON.stringify(result);
    if (ran.length === 0) expect(judged).toContain('要先讓人看過（設定 approval）');
  });

  it('撞名：整台不補、收掉綁定，原本的照用，日誌寫原因，模型被告知目前不能用；另一台補上的也算', async () => {
    const servers: Record<string, FakeServer> = {
      a__b: { tools: ['x'] },
      a: { down: 'x', tools: ['b__x', 'other'] },
      c: { down: 'x', tools: ['d__y'] },
      c__d: { down: 'x', tools: ['y'] },
    };
    const talk = await conversation(
      loop,
      servers,
      [...plain(1), calling('mcp__a__b__x'), ...plain(2)],
      ['a__b', 'a', 'c', 'c__d'].map((serverName) => ({ serverName })),
    );
    await talk.say('一');
    for (const server of Object.values(servers)) delete server.down;
    const after = await talk.say('二');
    expect(talk.host.calls).toEqual(['a__b/x']);
    expect(after.tools.filter((name) => name === 'mcp__a__b__x')).toHaveLength(1);
    expect(after.tools).not.toContain('mcp__a__other');
    expect(after.tools).toContain('mcp__c__d__y');
    expect(talk.marks().slice(3)).toEqual(['a:unavailable', 'c:available', 'c__d:unavailable']);
    expect(systemOf(after.prompt)).toContain('- "a": currently unavailable');
    expect(talk.warnings()).toContain('撞名');
    expect(talk.host.bindings().sort()).toEqual(['a__b', 'c']);
    await talk.say('三');
    expect(talk.marks()).toHaveLength(6);
  });

  it('子代理拿不到補上的工具與它的使用說明，狀態照看得到', async () => {
    const servers: Record<string, FakeServer> = {
      crm: { down: 'x', tools: ['get'], instructions: '先查再答。' },
      wiki: { down: 'x', tools: ['read'] },
    };
    const talk = await conversation(
      loop,
      servers,
      [
        ...plain(1),
        {
          content: '',
          toolCalls: [
            {
              name: 'task',
              args: { description: '交辦', subagent_type: GENERAL_PURPOSE_SUBAGENT.name },
            },
          ],
        },
        calling('mcp__crm__get'),
        ...plain(2),
      ],
      [{ serverName: 'crm' }, { serverName: 'wiki' }],
    );
    await talk.say('一');
    delete servers.crm!.down;
    await talk.say('二');
    const inside = talk.model.prompts.filter((prompt) =>
      prompt.some((message) => message.getType() === 'human' && message.text === '交辦'),
    );
    expect(inside.length).toBeGreaterThan(1);
    for (const prompt of inside) {
      expect(systemOf(prompt)).not.toContain('先查再答。');
      expect(systemOf(prompt)).toContain('- "wiki": not connected');
      expect(JSON.stringify(prompt)).not.toContain(MCP_SERVER_STATE_MARKER);
    }
    expect(talk.host.calls).toEqual([]);
  });

  it('每一台都連著：跟沒有這件事時逐位相同', async () => {
    const run = async (late: boolean) => {
      const servers = { crm: { tools: ['get'], instructions: '先查再答。' } };
      const { lateMount: _late, ...without } = fakeHost(servers).caller;
      const talk = await conversation(
        loop,
        servers,
        [calling('mcp__crm__get'), ...plain(2)],
        [{ serverName: 'crm' }],
        late ? {} : { caller: without },
      );
      const said = [await talk.say('一'), await talk.say('二')];
      return JSON.stringify([
        talk.model.prompts.map((prompt) =>
          prompt.map((message) => [message.getType(), message.content]),
        ),
        said.map(({ tools }) => tools),
        JSON.stringify(talk.model.boundTools),
      ]);
    };
    expect(await run(true)).toBe(await run(false));
  });

  it('補上的那一輪剛好觸發壓縮：還答得出來，「可用」那則還在、之後不重發', async () => {
    const servers: Record<string, FakeServer> = {
      crm: { down: 'x', tools: ['get'], description: '很長的說明。'.repeat(1_200) },
    };
    const body = ['本段對話', ...Array(3).fill(`- ${'這是一段普通長度的回話。'.repeat(10)}`)];
    const talk = await conversation(
      loop,
      servers,
      Array.from({ length: 40 }, () => ({ content: body.join('\n') })),
      [{ serverName: 'crm' }],
      { summarization: { trigger: [{ type: 'tokens', value: 14_000 }] } },
    );
    const compactions = (): number =>
      talk.events().filter((event) => event.type === 'compaction/summary').length;
    for (let index = 0; index < 4; index += 1)
      await talk.say(`第 ${index} 句${'內容'.repeat(1_100)}`);
    expect(compactions()).toBe(0);
    delete servers.crm!.down;
    await talk.say('補上的這一句');
    expect(compactions()).toBe(1);
    const answered = talk.model.prompts.at(-1)!;
    expect(answered.filter((message) => text(message).includes('is available.'))).toHaveLength(1);
    expect(answered.some((message) => text(message).includes('補上的這一句'))).toBe(true);
    await talk.say('下一句');
    expect(talk.marks()).toEqual(['crm:not-connected', 'crm:available']);
  });

  it('設定裡拿掉的：還有別台時、一台都不剩時都清一次，不重發', async () => {
    const [seeded, cleared] = ['gone:not-connected', 'gone:removed'];
    const crm = { crm: { tools: ['get'] } };
    const other = await conversation(loop, crm, plain(2), [{ serverName: 'crm' }], {
      announced: 'gone',
      clearRemovedMcp: true,
    });
    const none = await conversation(loop, {}, plain(2), [], {
      announced: 'gone',
      clearRemovedMcp: true,
    });
    for (const talk of [other, none]) {
      const { prompt } = await talk.say('一');
      expect(text(prompt.at(-1))).toContain('is no longer configured');
      await talk.say('二');
      expect(talk.marks()).toEqual([seeded, cleared]);
    }
    // 還設定著、只是沒連上的，不能說成拿掉了。
    const waiting = await conversation(
      loop,
      { crm: { down: 'x', tools: [] } },
      plain(1),
      [{ serverName: 'crm' }],
      { clearRemovedMcp: true },
    );
    await waiting.say('一');
    expect(waiting.marks()).toEqual(['crm:not-connected']);
    // 不是 per-thread 的組裝不清；重複提醒關著時沒有節點可借，不為它多掛一顆。
    for (const options of [{}, { clearRemovedMcp: true, repeatReminder: false }] as const) {
      const quiet = await conversation(loop, {}, plain(1), [], { announced: 'gone', ...options });
      await quiet.say('一');
      expect(quiet.marks()).toEqual([seeded]);
    }
  });
});

it('清掉狀態那一步每份日誌只掃一次：每次模型呼叫都會問', () => {
  let scans = 0;
  const log = {
    get events() {
      scans += 1;
      return [];
    },
  } as unknown as SessionLog;
  const notices = createRemovedMcpNotices();
  expect([notices(log), notices(log)]).toEqual([[], []]);
  expect(scans).toBe(1);
});
