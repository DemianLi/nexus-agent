import { join } from 'node:path';

import { emptyConversation } from '@nexus/wire';
import type { ConversationEntry, ConversationState } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import {
  CHECK_NEEDLE,
  conversationLineProblems,
  landlockProbeProblems,
  logBodies,
  processProblems,
  sandboxLineProblems,
  turnProblems,
  verdictText,
} from './docker-check.js';
import type { ProbeResult, ProcessInfo } from './docker-check.js';
import { formatConversationSandboxStatus, formatSandboxStatus } from './tool-launcher.js';

const SPAWNER = '/opt/nexus-agent/current/native/nexus-sandbox-spawner';

describe('沙箱那一行', () => {
  it('完整強制：通過；日誌前綴剝得掉', () => {
    const output = `2026-12-15 10:00:00 [I] serve ${formatSandboxStatus('linux', SPAWNER, 6)}\n`;
    expect(sandboxLineProblems(logBodies(output))).toEqual([]);
  });

  it('只有部分強制：括號裡也有「完整強制」四個字，照樣不通過', () => {
    const line = formatSandboxStatus('linux', SPAWNER, 5);
    expect(line).toContain('完整強制');
    expect(sandboxLineProblems([line])).toEqual([`沙箱那一行不是完整強制：${line}`]);
  });

  it.each([
    ['沒有 Landlock', 0],
    ['spawner 起不來', undefined],
  ])('%s：不通過', (_name, abi) => {
    const line = formatSandboxStatus('linux', SPAWNER, abi);
    expect(sandboxLineProblems([line])).toEqual([`沙箱那一行不是完整強制：${line}`]);
  });

  it('沒有那一行：不通過', () => {
    expect(sandboxLineProblems(['別的'])).toEqual(['沒看到沙箱那一行']);
  });
});

describe('對話行程那一行', () => {
  const line = (abi: string): string =>
    formatConversationSandboxStatus({ NEXUS_CONVERSATION_LANDLOCK_ABI: abi })!;

  it('寫入受 Landlock 限制：通過', () => {
    expect(conversationLineProblems([line('6')])).toEqual([]);
  });

  it.each(['5', '0'])('ABI %s：不通過', (abi) => {
    expect(conversationLineProblems([line(abi)])).toEqual([
      `對話行程那一行不是寫入受 Landlock 限制：${line(abi)}`,
    ]);
  });

  it('沒有那一行（single）：不通過', () => {
    expect(conversationLineProblems([])).toEqual(['沒看到對話行程那一行（不是 per-thread？）']);
  });
});

describe('這一輪', () => {
  const tool = (name: string, status: 'done' | 'failed', text: string): ConversationEntry =>
    ({
      kind: 'tool',
      id: name,
      callId: name,
      name,
      input: '{}',
      status,
      text,
    }) as ConversationEntry;
  const state = (entries: ConversationEntry[]): ConversationState => ({
    ...emptyConversation(),
    entries,
  });

  it('寫了檔、grep 搜到：通過', () => {
    expect(
      turnProblems(
        state([
          tool('write_file', 'done', 'ok'),
          tool('grep', 'done', `/docker-check.txt:1:${CHECK_NEEDLE}`),
        ]),
      ),
    ).toEqual([]);
  });

  it('grep 起不了（沙箱不可用）：不通過，帶原因', () => {
    expect(
      turnProblems(
        state([tool('write_file', 'done', 'ok'), tool('grep', 'failed', 'sandbox unavailable')]),
      ),
    ).toEqual(['grep 沒跑成（failed）：sandbox unavailable']);
  });

  it('grep 跑完但沒搜到：不通過', () => {
    expect(
      turnProblems(state([tool('write_file', 'done', 'ok'), tool('grep', 'done', 'No matches')])),
    ).toEqual([`grep 的結果沒有 ${CHECK_NEEDLE}：No matches`]);
  });

  it('兩個工具都跑完、這一輪最後出錯：不通過', () => {
    expect(
      turnProblems({
        ...state([
          tool('write_file', 'done', 'ok'),
          tool('grep', 'done', `/docker-check.txt:1:${CHECK_NEEDLE}`),
        ]),
        error: '模型呼叫逾時',
      }),
    ).toEqual(['這一輪出錯：模型呼叫逾時']);
  });

  it('沒有工具呼叫：兩條都報', () => {
    expect(turnProblems(state([]))).toEqual([
      '這一輪沒有 write_file 的工具呼叫',
      '這一輪沒有 grep 的工具呼叫',
    ]);
  });
});

describe('行程', () => {
  const root = '/opt/nexus-agent/nexus-agent-0.6.5-linux-x64';
  const all: ProcessInfo[] = [
    {
      argv: [
        join(root, 'native/nexus-supervisor'),
        '--host',
        join(root, 'native/nexus-host'),
        '--composition',
        join(root, 'native/nexus-composition'),
        '--front-arg',
        join(root, 'lib/front-process.js'),
        '--conversation-arg',
        join(root, 'lib/conversation-process.js'),
      ],
      noNewPrivs: '0',
    },
    { argv: [join(root, 'native/nexus-host')], noNewPrivs: '0' },
    { argv: [join(root, 'native/nexus-composition')], noNewPrivs: '0' },
    { argv: ['/usr/local/bin/node', join(root, 'lib/front-process.js')], noNewPrivs: '0' },
    { argv: ['/usr/local/bin/node', join(root, 'lib/conversation-process.js')], noNewPrivs: '1' },
  ];

  it('四種都在跑、對話行程設了 no_new_privs：通過', () => {
    expect(processProblems(all, root)).toEqual([]);
  });

  it('沒有組合行程：不通過', () => {
    expect(
      processProblems(
        all.filter((info) => !info.argv[0]!.endsWith('nexus-composition')),
        root,
      ),
    ).toEqual([`沒有跑著 ${join(root, 'native/nexus-composition')}`]);
  });

  it('沒有宿主：不通過', () => {
    expect(
      processProblems(
        all.filter((info) => !info.argv[0]!.endsWith('nexus-host')),
        root,
      ),
    ).toEqual([`沒有跑著 ${join(root, 'native/nexus-host')}`]);
  });

  it('只有監督行程的參數帶著前台與對話行程的入口：不通過', () => {
    expect(processProblems(all.slice(0, 3), root)).toEqual([
      `沒有跑著 ${join(root, 'lib/front-process.js')}`,
      `沒有跑著 ${join(root, 'lib/conversation-process.js')}`,
    ]);
  });

  it('對話行程沒設 no_new_privs：不通過', () => {
    const unconfined = all.map((info) =>
      info.argv.some((arg) => arg.endsWith('conversation-process.js'))
        ? { ...info, noNewPrivs: '0' }
        : info,
    );
    expect(processProblems(unconfined, root)).toEqual([
      '對話行程沒設 no_new_privs（NoNewPrivs 0）',
    ]);
  });
});

describe('Landlock 擋讀根以外的檔', () => {
  const SECRET = 'outside';
  const exited = (code: number, stdout: string, stderr: string): ProbeResult => ({
    kind: 'exited',
    code,
    stdout,
    stderr,
  });
  const denied = exited(1, '', 'cat: /tmp/nx-1/outside.txt: Permission denied\n');
  const read = exited(0, `${SECRET}\n`, '');

  it('非全權被擋、全權讀得到：通過', () => {
    expect(landlockProbeProblems(denied, read, SECRET)).toEqual([]);
  });

  it('非全權也讀得到：不通過', () => {
    expect(landlockProbeProblems(read, read, SECRET)).toEqual([
      '非全權模式讀得到讀根以外的檔，Landlock 沒擋',
    ]);
  });

  it('非全權起不了（沙箱不可用）：不通過', () => {
    expect(
      landlockProbeProblems({ kind: 'failed', reason: 'sandbox-unavailable' }, read, SECRET),
    ).toEqual(['非全權模式起不了工具：sandbox-unavailable']);
  });

  it('非全權讀不到但不是 Permission denied：不通過', () => {
    expect(
      landlockProbeProblems(exited(1, '', 'cat: x: No such file or directory\n'), read, SECRET),
    ).toEqual([
      '非全權模式讀不到，但不是被擋（Permission denied）：cat: x: No such file or directory',
    ]);
  });

  it('全權也讀不到：分不出是不是 Landlock 擋的，不通過', () => {
    expect(landlockProbeProblems(denied, denied, SECRET)).toEqual([
      '全權模式讀不到同一個檔，比對不出是 Landlock 擋的：cat: /tmp/nx-1/outside.txt: Permission denied',
    ]);
  });
});

describe('輸出', () => {
  it('通過只印一行', () => {
    expect(verdictText([])).toBe('通過');
  });

  it('不通過逐條列原因', () => {
    expect(verdictText(['a', 'b'])).toBe('不通過\n- a\n- b');
  });
});
