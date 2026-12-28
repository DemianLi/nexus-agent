/**
 * 前景子代理一批多顆工具呼叫、停在核准再接回：已經做完的那幾顆不能再執行一次（[#4397](https://github.com/DemianLi/nexus-agent/issues/4397)）。
 *
 * 走產品的線：真的 `runServe`、模型換成腳本、patch 插一列 MCP。量的是外面的世界：server 收到幾次 `tools/call`
 * （`FIXTURE_CALL_LOG`）、workspace 裡那個檔的內容。出貨的行程模型在 `per-thread.integration.mcp-host.test.ts`。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { publicToolName } from '@nexus/plugin-mcp';
import type { ConversationState } from '@nexus/wire';
import {
  appendDecision,
  emptyConversation,
  isApprovalPending,
  reduceConversation,
  uniformDecisions,
} from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';

import { FULL_ACCESS_PATCH, serveClient } from './fixtures.js';
import type { ScriptedTurn } from './scripted-model.js';
import { startScriptedServe } from './scripted-serve.js';
import type { ScriptedServe } from './scripted-serve.js';
import { settledSessionEvents } from './session-files.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const SERVER = fileURLToPath(new URL('./mcp-fixture-server.ts', import.meta.url));
const HARNESS = fileURLToPath(new URL('..', import.meta.url));
const RECORD = publicToolName('crm', 'record_order');
const SEARCH = publicToolName('crm', 'orders.search');

type Call = { name: string; id: string; args: Record<string, unknown> };
const record = (id: string): Call => ({ name: RECORD, id, args: { item: id } });

function mcpRow(callLog: string): string {
  return `- insert:
    - id: mcp-crm
      name: '@nexus/plugin-mcp'
      config:
        serverName: crm
        connection:
          transport: stdio
          command: ${JSON.stringify(process.execPath)}
          args: ['--import', 'tsx', ${JSON.stringify(SERVER)}]
          cwd: ${JSON.stringify(HARNESS)}
          env: { FIXTURE_CALL_LOG: ${JSON.stringify(callLog)} }
        approval:
          exempt: ['orders.search']
`;
}

/** 委派給 `general-purpose`，子代理一批叫 `batch`，之後兩邊收工。 */
const delegated = (batch: Call[], before: Call[] = []): ScriptedTurn[] => [
  {
    content: '委派。',
    toolCalls: [
      {
        name: 'task',
        id: 'task',
        args: { description: '登記', subagent_type: 'general-purpose' },
      },
    ],
  },
  ...(before.length === 0 ? [] : [{ content: '', toolCalls: before }]),
  { content: '', toolCalls: batch },
  { content: '子代理收工。' },
  { content: '全部收工。' },
];

let served: ScriptedServe | undefined;
/** 上一次 {@link run} 的會話日誌根目錄。 */
let logs = '';
/** 上一次 {@link run} 收尾時的對話。 */
let last: ConversationState = emptyConversation();
afterEach(async () => {
  await served?.close();
  served = undefined;
});

/** 起一台、送一句，每一張核准卡照 `answers` 回（沒寫到的按准），回 server 收到的呼叫。 */
async function run(
  loop: string,
  turns: ScriptedTurn[],
  answers: readonly ('approve' | 'reject')[] = [],
  workspace?: string,
  extraRows = '',
): Promise<string[]> {
  const callLog = join(temps.tempDir('nexus-resume-calls-'), 'calls.log');
  logs = temps.tempDir('nexus-resume-logs-');
  served = await startScriptedServe(turns, {
    extraRows: mcpRow(callLog) + extraRows,
    ...(workspace === undefined ? {} : { workspaceRootOf: () => workspace }),
    argv: [
      '--agent-loop',
      loop,
      '--session-log',
      logs,
      ...(workspace === undefined ? [] : ['--workspace', workspace, '--patch', FULL_ACCESS_PATCH]),
    ],
  });
  const client = await serveClient(served.running);
  const events = await client.openEvents('resume');
  await client.runStart('resume', '動手');
  let state: ConversationState = emptyConversation();
  for (let card = 0; ; card += 1) {
    while (
      !(state.status === 'awaiting-input' && state.pendings.some(isApprovalPending)) &&
      !(state.status === 'idle' && JSON.stringify(state.entries).includes('全部收工'))
    ) {
      const next = await events.next();
      if (next.done === true) throw new Error('下行斷了');
      state = reduceConversation(state, next.value);
    }
    const pending = state.pendings.find(isApprovalPending);
    if (pending === undefined || state.status === 'idle') break;
    const answer = answers[card] ?? 'approve';
    state = appendDecision(state, pending.interruptId, answer);
    await client.inputRespond('resume', {
      namespace: [...pending.namespace],
      interrupt_id: pending.interruptId,
      response: uniformDecisions(pending, answer),
    });
    state = { ...state, status: 'running' };
  }
  last = state;
  return existsSync(callLog) ? readFileSync(callLog, 'utf8').split('\n').filter(Boolean) : [];
}

/** 沒給 `--workspace`：檔案放在圖的 state 裡。子代理跑完 `before` 與 `batch` 後，由 root 讀回 `/a.txt`，回那次讀的結果。 */
async function readBack(
  loop: string,
  batch: Call[],
  before: Call[] = [],
  extraRows = '',
): Promise<unknown> {
  const turns = delegated(batch, before);
  turns.splice(-1, 0, {
    content: '',
    toolCalls: [{ name: 'read_file', id: 'rd', args: { file_path: '/a.txt' } }],
  });
  await run(loop, turns, [], undefined, extraRows);
  return last.entries.find((entry) => entry.kind === 'tool' && entry.callId === 'rd');
}

const writeA: Call = {
  name: 'write_file',
  id: 'w1',
  args: { file_path: '/a.txt', content: '重要草稿' },
};
const holds = (text: string) => ({ status: 'done', text: expect.stringContaining(text) });

describe.each(['langgraph', 'native'])('子代理同一批接回（%s）', (loop) => {
  it('兩顆都要問：各執行一次', async () => {
    expect(await run(loop, delegated([record('r1'), record('r2')]))).toEqual([
      'record_order',
      'record_order',
    ]);
  }, 60_000);

  it('免問的加要問的：免問的不重跑', async () => {
    const search: Call = { name: SEARCH, id: 's1', args: { query: 'x' } };
    expect(await run(loop, delegated([search, record('r1')]))).toEqual([
      'orders.search',
      'record_order',
    ]);
  }, 60_000);

  it('准、拒、准：准的兩顆各一次，拒的沒執行', async () => {
    const calls = await run(loop, delegated([record('r1'), record('r2'), record('r3')]), [
      'approve',
      'reject',
      'approve',
    ]);
    expect(calls).toEqual(['record_order', 'record_order']);
    const settled = (events: readonly { type: string; data: unknown }[]) =>
      events
        .filter((event) => event.type === 'tool/result')
        .map((event) => (event.data as { callId: string }).callId)
        .sort();
    const events = await settledSessionEvents(logs, (all) => settled(all).includes('task'));
    expect(settled(events)).toEqual(['r1', 'r2', 'r3', 'task']);
  }, 60_000);

  it('虛擬檔案系統：write_file 加要問的，寫的檔還在', async () => {
    expect(await readBack(loop, [writeA, record('r1')])).toMatchObject(holds('重要草稿'));
  }, 60_000);

  it('虛擬檔案系統：edit_file 加要問的，改到的內容還在', async () => {
    const edit: Call = {
      name: 'edit_file',
      id: 'e1',
      args: { file_path: '/a.txt', old_string: '草稿', new_string: '定稿' },
    };
    expect(await readBack(loop, [edit, record('r1')], [writeA])).toMatchObject(holds('重要定稿'));
  }, 60_000);

  it('虛擬檔案系統：write_file 加兩顆要問的（接回兩次），寫的檔還在', async () => {
    expect(await readBack(loop, [writeA, record('r1'), record('r2')])).toMatchObject(
      holds('重要草稿'),
    );
  }, 60_000);

  it('虛擬檔案系統、關掉 observation-policy：write_file 加要問的，寫的檔還在', async () => {
    const off = '- id: observation-policy\n  disabled: true\n';
    expect(await readBack(loop, [writeA, record('r1')], [], off)).toMatchObject(holds('重要草稿'));
  }, 60_000);

  it('edit_file 加要問的：檔案只改一次', async () => {
    const workspace = temps.tempDir('nexus-resume-ws-');
    const write: Call = {
      name: 'write_file',
      id: 'w0',
      args: { file_path: '/edit.txt', content: 'x' },
    };
    const edit: Call = {
      name: 'edit_file',
      id: 'e1',
      args: { file_path: '/edit.txt', old_string: 'x', new_string: 'xx', replace_all: true },
    };
    await run(loop, delegated([edit, record('r1')], [write]), [], workspace);
    expect(readFileSync(join(workspace, 'edit.txt'), 'utf8')).toBe('xx');
  }, 60_000);
});
