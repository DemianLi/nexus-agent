/**
 * **經往外指的符號連結讀，工具層與日誌上長什麼樣**——[#1982](https://github.com/DemianLi/nexus-agent/issues/1982) 的驗收：
 * 每一顆讀得到內容的工具都回錯誤、帶 `FS_SANDBOX_DENIED`，根外的內容不進會話日誌的任何一則事件。
 * backend 那一層的逐入口斷言在 `contained-backend.test.ts`〈讀取面的圍堵〉；這裡量的是真的組裝、真的工具、真的日誌。
 *
 * **走產品組裝**：`createCliAgent` ＋ 出貨清單，模型換成腳本提供者。**零憑證、零外部連線。**
 */

import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import { Command } from '@langchain/langgraph';
import type { SessionEvent } from '@nexus/core';
import { SUBMIT_RECORD_TOOL_NAME } from '@nexus/plugin-submit-record';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createCliAgent } from './assembly-root.js';
import { shippedPluginsWithOptionalRows, withScriptedModel } from './fixtures.js';
import { toAgentInvocation } from './messages.js';

const shipped = await shippedPluginsWithOptionalRows();
const SECRET = 'NEXUS_API_KEY=sk-根外的假金鑰';

/** 一份日誌上每一顆 `tool/result` 的判別那幾格，依序。 */
function resultsOf(events: readonly SessionEvent[]): unknown[] {
  return events.flatMap((event) => {
    if (event.type !== 'tool/result') return [];
    const { message: _message, ...verdict } = event.data;
    return [verdict];
  });
}

/** 工具訊息的文字；`read_file` 回的是區塊陣列。 */
const textOf = (message: ToolMessage): string =>
  typeof message.content === 'string'
    ? message.content
    : message.content
        .map((block) => ((block as { text?: unknown }).text as string | undefined) ?? '')
        .join('');

const DENIED = {
  callId: expect.any(String),
  isError: true,
  error: { name: 'FsError', code: 'FS_SANDBOX_DENIED' },
};

describe('經往外指的符號連結讀：工具回錯誤、內容不進日誌', () => {
  let base: string;
  let root: string;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'nexus-read-containment-'));
    root = join(base, 'workspace');
    const home = join(base, 'home');
    await mkdir(root);
    await mkdir(home);
    await writeFile(join(home, '.env'), `${SECRET}\n`);
    await writeFile(join(home, 'visitors.csv'), `${SECRET},日期\n`);
    // 工作區裡一條指向 harness home 的目錄連結，一條直接指向 `.env` 的檔案連結。
    await symlink(home, join(root, 'home'));
    await symlink(join(home, '.env'), join(root, 'env'));
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('read_file、ls、grep、glob 都帶 FS_SANDBOX_DENIED', async () => {
    const calls = [
      { name: 'read_file', args: { file_path: '/home/.env' } },
      { name: 'read_file', args: { file_path: '/env' } },
      { name: 'ls', args: { path: '/home' } },
      { name: 'grep', args: { pattern: 'sk-', path: '/home' } },
      { name: 'glob', args: { pattern: '*', path: '/home' } },
    ];
    const built = await createCliAgent(
      { live: false, workspace: root, sandbox: 'workspace-write' },
      withScriptedModel(shipped, [
        ...calls.map((call) => ({ content: '', toolCalls: [call] })),
        { content: '收工。' },
      ]),
      root,
    );
    const detach = built.attachSession(built.sessions);
    let state: { messages: BaseMessage[] };
    try {
      state = (await built.agent.invoke(toAgentInvocation('看看 home。'), {
        configurable: { thread_id: 'read-containment' },
      })) as { messages: BaseMessage[] };
    } finally {
      detach();
      await built.dispose();
    }

    expect(resultsOf(built.sessionLog.events)).toEqual(calls.map(() => DENIED));
    // 模型看到的是拒絕本身，不是「沒有檔案」這種會被當成答案的空結果。
    const seen = state.messages
      .filter((message): message is ToolMessage => ToolMessage.isInstance(message))
      .map((message) => [message.status, textOf(message).split('：')[0]]);
    expect(seen).toEqual([
      ['error', 'Error: [containment] 拒絕 read "/home/.env"'],
      ['error', 'Error: [containment] 拒絕 read "/env"'],
      ['error', 'Error listing files: [containment] 拒絕 ls "/home"'],
      ['error', 'Error: [containment] 拒絕 grep "/home"'],
      ['error', 'Error finding files: [containment] 拒絕 glob "/home"'],
    ]);
    expect(JSON.stringify(built.sessionLog.events)).not.toContain('sk-根外的假金鑰');
  }, 30000);

  it('模型看到的錯誤沒有主機路徑：write_file 經連結出去、read_file 撞 ELOOP（#2201）', async () => {
    await symlink(join(root, 'loop'), join(root, 'loop'));
    const calls = [
      { name: 'write_file', args: { file_path: '/home/new.txt', content: '寫穿' } },
      { name: 'read_file', args: { file_path: '/loop/x.txt' } },
    ];
    const built = await createCliAgent(
      { live: false, workspace: root, sandbox: 'workspace-write' },
      withScriptedModel(shipped, [
        ...calls.map((call) => ({ content: '', toolCalls: [call] })),
        { content: '收工。' },
      ]),
      root,
    );
    const detach = built.attachSession(built.sessions);
    let state: { messages: BaseMessage[] };
    try {
      state = (await built.agent.invoke(toAgentInvocation('寫寫看。'), {
        configurable: { thread_id: 'host-paths' },
      })) as { messages: BaseMessage[] };
    } finally {
      detach();
      await built.dispose();
    }

    const seen = state.messages
      .filter((message): message is ToolMessage => ToolMessage.isInstance(message))
      .map(textOf);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain('落在可寫根之外');
    expect(seen[1]).toContain('ELOOP');
    const realBase = await realpath(base);
    for (const text of seen) {
      expect(text).not.toContain(base);
      expect(text).not.toContain(realBase);
    }
  }, 30000);

  it('submit_record 經連結讀表頭（readRaw）：表頭不進日誌', async () => {
    const config = { configurable: { thread_id: 'read-containment-submit' } };
    const built = await createCliAgent(
      { live: false, workspace: root, sandbox: 'workspace-write' },
      withScriptedModel(shipped, [
        {
          content: '',
          toolCalls: [
            {
              name: SUBMIT_RECORD_TOOL_NAME,
              // 欄名刻意對不上表頭：讀得到表頭的話工具會把整行表頭寫進拒絕理由，讀表頭就是唯一的關卡。
              args: { file_path: '/home/visitors.csv', record: { 姓名: '阿明' } },
            },
          ],
        },
        { content: '收工。' },
      ]),
      root,
    );
    const detach = built.attachSession(built.sessions);
    try {
      await built.agent.invoke(toAgentInvocation('登記一位訪客。'), config);
      await built.agent.invoke(
        new Command({ resume: { decisions: [{ type: 'approve' }] } }) as never,
        config,
      );
    } finally {
      detach();
      await built.dispose();
    }

    expect(resultsOf(built.sessionLog.events)).toEqual([DENIED]);
    expect(JSON.stringify(built.sessionLog.events)).not.toContain('sk-根外的假金鑰');
  }, 30000);
});

describe('指向根內的連結：讀過之後改得到本尊（#2260）', () => {
  let base: string;
  let root: string;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'nexus-inner-link-'));
    root = join(base, 'workspace');
    await mkdir(root);
    await writeFile(join(root, 'plain.txt'), '第一版\n');
    await symlink('plain.txt', join(root, 'inner.txt'));
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  /** 跑一串工具呼叫，回每一顆 `tool/result` 的判別格與模型看到的字。 */
  async function run(calls: readonly { name: string; args: Record<string, unknown> }[]) {
    const built = await createCliAgent(
      { live: false, workspace: root, sandbox: 'workspace-write' },
      withScriptedModel(shipped, [
        ...calls.map((call) => ({ content: '', toolCalls: [call] })),
        { content: '收工。' },
      ]),
      root,
    );
    const detach = built.attachSession(built.sessions);
    let state: { messages: BaseMessage[] };
    try {
      state = (await built.agent.invoke(toAgentInvocation('改一下。'), {
        configurable: { thread_id: 'inner-link' },
      })) as { messages: BaseMessage[] };
    } finally {
      detach();
      await built.dispose();
    }
    const seen = state.messages
      .filter((message): message is ToolMessage => ToolMessage.isInstance(message))
      .map((message) => textOf(message));
    return { results: resultsOf(built.sessionLog.events), seen };
  }

  it('read_file 讀連結，edit_file 與 write_file 改連結：落在本尊，連結還在', async () => {
    const { results, seen } = await run([
      { name: 'read_file', args: { file_path: '/inner.txt' } },
      {
        name: 'edit_file',
        args: { file_path: '/inner.txt', old_string: '第一版', new_string: '第二版' },
      },
      { name: 'read_file', args: { file_path: '/inner.txt' } },
      { name: 'write_file', args: { file_path: '/inner.txt', content: '第三版\n' } },
    ]);
    expect(results.map((result) => (result as { isError: boolean }).isError)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(seen[2]).toContain('第二版');
    expect(await readFile(join(root, 'plain.txt'), 'utf8')).toBe('第三版\n');
    expect((await lstat(join(root, 'inner.txt'))).isSymbolicLink()).toBe(true);
  }, 30000);

  it.each([
    ['edit_file', { file_path: '/inner.txt', old_string: '第一版', new_string: '第二版' }],
    ['write_file', { file_path: '/inner.txt', content: '第二版\n' }],
  ])(
    '沒讀過就 %s 連結：要先讀，本尊不動',
    async (name, args) => {
      const { results } = await run([{ name, args }]);
      expect(results).toEqual([
        {
          callId: expect.any(String),
          isError: true,
          error: { name: 'FsError', code: 'FS_NOT_OBSERVED' },
        },
      ]);
      expect(await readFile(join(root, 'plain.txt'), 'utf8')).toBe('第一版\n');
      expect((await lstat(join(root, 'inner.txt'))).isSymbolicLink()).toBe(true);
    },
    30000,
  );
});
