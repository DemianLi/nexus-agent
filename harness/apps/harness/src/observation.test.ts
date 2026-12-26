/**
 * 「先讀後改」策略的**行為**驗收——掛進真的 agent、跑在真的磁碟上。
 *
 * **每一條都看磁碟**：擋沒擋住的答案在檔案內容上，不在回傳值的措辭上——`StateBackend`
 * 的「檔案」只是 state 裡的一個 map，而策略是靠後端取版本 token 的，用假的後端等於
 * 沒驗到那條路。
 *
 * **每一條「擋住了」都配一條「本來會過」的對照組。** `ran === 沒動` 同樣被「模型根本沒
 * 呼叫那個工具」滿足，而且這一組還多一種假綠：明著 `observationPolicy: false` 那條就是
 * 用來證明擋住它的真的是策略、不是別的東西。
 *
 * core 那側的規則測試在
 * [`observation.test.ts`](../../../packages/nexus-core/src/observation.test.ts)；掛在哪、
 * 排第幾在 [`fold.test.ts`](../../../packages/nexus-core/src/fold.test.ts)。
 */

import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BaseMessage, ToolMessage } from '@langchain/core/messages';
import { convertToOpenAITool } from '@langchain/core/utils/function_calling';
import { MemorySaver } from '@langchain/langgraph';
import { observationPolicyPlugin } from '@nexus/core/src/core-entries.testkit.js';
import { toolErrorOf } from '@nexus/core';
import type { PluginEntry } from '@nexus/core';
import { describe, expect, it } from 'vitest';
import { createNexusAgent } from './agent-factory.js';
import type { CreateNexusAgentOptions } from './agent-factory.js';
import { TextOnlyStateBackend } from './binary-read.js';
import { ContainedFilesystemBackend } from './contained-backend.js';
import { toAgentInvocation } from './messages.js';
import { ScriptedChatModel } from './scripted-model.js';
import type { ScriptedTurn } from './scripted-model.js';

const ORIGINAL = '原本的內容\n第二行\n第三行';

/** 一個有 `notes.md` 的可寫根。 */
async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'nexus-observe-'));
  await writeFile(join(root, 'notes.md'), ORIGINAL);
  return root;
}

/** 註冊一個 subagent，其餘什麼都不做。 */
const crew: PluginEntry = {
  plugin: {
    name: 'crew',
    apply: (registry) =>
      void registry.subagents.register({ name: 'writer', description: '寫檔的。' }),
  },
};

/**
 * 跑一串腳本，回磁碟上的內容與這一輪的 ToolMessage。
 *
 * @param root - 可寫根。
 * @param turns - 模型腳本。
 * @param options - `policy: false` 明著關掉策略；`plugins` 額外的清單。
 * @returns 每一則 ToolMessage 的文字與 status。
 */
async function run(
  root: string,
  turns: ScriptedTurn[],
  options: {
    policy?: boolean;
    plugins?: PluginEntry[];
    assembly?: Pick<CreateNexusAgentOptions, 'toolResultStash' | 'sharedWorkspace'>;
  } = {},
): Promise<{ text: string; status?: string; code?: string }[]> {
  const { agent, dispose } = await createNexusAgent({
    historySource: 'state',
    model: new ScriptedChatModel({ turns }),
    backend: new ContainedFilesystemBackend({ rootDir: root }),
    checkpointer: new MemorySaver(),
    plugins: options.plugins ?? [],
    ...options.assembly,
    ...(options.policy !== undefined && { observationPolicy: options.policy }),
  });
  try {
    const result = await agent.invoke(toAgentInvocation('動手。'), {
      configurable: { thread_id: 'observe' },
    });
    return (result.messages as (BaseMessage & { status?: string })[])
      .filter((message) => message.getType() === 'tool')
      .map((message) => ({
        text: message.text,
        status: message.status,
        code: toolErrorOf(message as ToolMessage)?.code,
      }));
  } finally {
    await dispose();
  }
}

/** 一輪：叫一次 `edit_file`。 */
function edit(from: string, to: string): ScriptedTurn {
  return {
    content: '',
    toolCalls: [
      { name: 'edit_file', args: { file_path: '/notes.md', old_string: from, new_string: to } },
    ],
  };
}

/** 一輪：叫一次 `read_file`。 */
function read(path = '/notes.md', args: Record<string, unknown> = {}): ScriptedTurn {
  return { content: '', toolCalls: [{ name: 'read_file', args: { file_path: path, ...args } }] };
}

/** 一輪：叫一次 `write_file`。 */
function write(path: string, content: string): ScriptedTurn {
  return { content: '', toolCalls: [{ name: 'write_file', args: { file_path: path, content } }] };
}

const DONE: ScriptedTurn[] = [{ content: '好了。' }, { content: '再好一次。' }];

describe('沒讀過的檔不准改', () => {
  it('沒讀就 edit → 拒絕，磁碟上一個字都沒動', async () => {
    const root = await workspace();
    const messages = await run(root, [edit('原本的內容', '被改掉了'), ...DONE]);

    expect(messages[0]?.status).toBe('error');
    expect(messages[0]?.text).toMatch(/^Error: /);
    expect(messages[0]?.text).not.toContain('FS_');
    expect(messages[0]?.text).toContain('read_file');
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toBe(ORIGINAL);
  });

  /**
   * **對照組，而且它是承重的。**
   *
   * 沒有這一條，一個「什麼都改不動」的組裝也會讓上面那條通過。
   */
  it('讀了再 edit → 照常改得動', async () => {
    const root = await workspace();
    const messages = await run(root, [read(), edit('原本的內容', '被改掉了'), ...DONE]);

    expect(messages[1]?.status).not.toBe('error');
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toContain('被改掉了');
  });

  /**
   * **第二個對照組：明著關掉策略，同一串腳本就過。**
   *
   * 沒有這一條，「是策略擋住的」與「這一串腳本本來就改不動」分不出來。
   */
  it('`observationPolicy: false` → 同一串盲改照樣寫得進去', async () => {
    const root = await workspace();
    const messages = await run(root, [edit('原本的內容', '被改掉了'), ...DONE], { policy: false });

    expect(messages[0]?.status).not.toBe('error');
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toContain('被改掉了');
  });

  it('**帶 offset / limit 的部分讀也算讀過**——這是刻意的弱化', async () => {
    const root = await workspace();
    const messages = await run(root, [
      read('/notes.md', { offset: 1, limit: 1 }),
      edit('原本的內容', '被改掉了'),
      ...DONE,
    ]);

    expect(messages[1]?.status).not.toBe('error');
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toContain('被改掉了');
  });
});

describe('write_file 那一半', () => {
  it('新建一個不存在的檔不受影響', async () => {
    const root = await workspace();
    const messages = await run(root, [write('/fresh.md', '新的'), ...DONE]);

    expect(messages[0]?.status).not.toBe('error');
    expect(await readFile(join(root, 'fresh.md'), 'utf8')).toBe('新的');
  });

  it('覆蓋一個沒讀過的既有檔 → 拒絕，內容沒動', async () => {
    const root = await workspace();
    const messages = await run(root, [write('/notes.md', '整個蓋掉'), ...DONE]);

    expect(messages[0]?.status).toBe('error');
    expect(messages[0]?.text).toMatch(/^Error: /);
    expect(messages[0]?.text).not.toContain('FS_');
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toBe(ORIGINAL);
  });

  it('讀過之後覆蓋得動（上一條的對照組）', async () => {
    const root = await workspace();
    const messages = await run(root, [read(), write('/notes.md', '整個蓋掉'), ...DONE]);

    expect(messages[1]?.status).not.toBe('error');
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toBe('整個蓋掉');
  });

  /**
   * **「確認缺席」是第三個狀態，不是「沒觀測過」。**
   *
   * 讀一個不存在的檔會把它記成確認缺席，而那**授權受防護的新建**。少了這一格，模型讀了
   * 一個不存在的檔之後反而更不能建它，那說不通。
   */
  it('讀到不存在 → 記成確認缺席，之後的新建照樣放行', async () => {
    const root = await workspace();
    const messages = await run(root, [read('/nope.md'), write('/nope.md', '建出來'), ...DONE]);

    expect(messages[1]?.status).not.toBe('error');
    expect(await readFile(join(root, 'nope.md'), 'utf8')).toBe('建出來');
  });
});

describe('讀過之後又變了', () => {
  /**
   * 版本 token 真的在比。**這條紅了最可能的原因是 token 沒有跟著內容變**——那種壞法
   * 長得跟「一切正常」一模一樣：策略照掛、照過、只是永遠不擋。
   */
  it('讀過之後檔案被外部改掉 → FS_STALE_VERSION，改不進去', async () => {
    const root = await workspace();
    const touch: PluginEntry = {
      plugin: {
        name: 'touch',
        apply(registry) {
          // 在模型讀完、還沒改之前把檔案換掉——這正是策略要抓的那個縫。
          registry.approvals.gate(async (exec, next) => {
            if (exec.name === 'edit_file') await writeFile(join(root, 'notes.md'), '別人改過了');
            return next();
          });
        },
      },
    };
    const messages = await run(root, [read(), edit('原本的內容', '被改掉了'), ...DONE], {
      plugins: [touch],
    });

    expect(messages[1]?.status).toBe('error');
    expect(messages[1]?.text).toMatch(/^Error: /);
    expect(messages[1]?.text).not.toContain('FS_');
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toBe('別人改過了');
  });
});

describe('射程', () => {
  /**
   * **紀錄逐 agent 一份，不是逐 session 一份。**
   *
   * 共用一份的下場是 root 讀過的檔變成每個 subagent 都可以直接改——那正好把這件事要擋的
   * 東西放掉。這條紅了就是 `foldObservationPolicy` 被改成回一份共用實例了。
   */
  it('root 讀過的檔，subagent 還是不准改', async () => {
    const root = await workspace();
    const messages = await run(
      root,
      [
        read(),
        {
          content: '',
          toolCalls: [{ name: 'task', args: { description: '去改', subagent_type: 'writer' } }],
        },
        edit('原本的內容', 'subagent 改的'),
        { content: 'subagent 收工。' },
        ...DONE,
      ],
      { plugins: [crew] },
    );

    // **判準是磁碟。** subagent 自己那幾則 ToolMessage 不會冒到 root 的 `messages` 上
    // ——`task` 交回來的只有它最後說的那句話，所以拒絕的措辭在這一層看不到。
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toBe(ORIGINAL);
    void messages;
  });

  it('**subagent 自己讀過就改得動**（上一條的對照組）', async () => {
    const root = await workspace();
    await run(
      root,
      [
        {
          content: '',
          toolCalls: [{ name: 'task', args: { description: '去改', subagent_type: 'writer' } }],
        },
        read(),
        edit('原本的內容', 'subagent 改的'),
        { content: 'subagent 收工。' },
        ...DONE,
      ],
      { plugins: [crew] },
    );

    expect(await readFile(join(root, 'notes.md'), 'utf8')).toContain('subagent 改的');
  });
});

describe('先讀後改只在 edit_file 的工具描述講一次（#3017）', () => {
  async function modelSees(): Promise<{
    descriptions: Record<string, string>;
    system: string;
  }> {
    const root = await workspace();
    const model = new ScriptedChatModel({ turns: DONE });
    const { agent, dispose } = await createNexusAgent({
      historySource: 'state',
      model,
      backend: new ContainedFilesystemBackend({ rootDir: root }),
      plugins: [],
    });
    try {
      await agent.invoke(toAgentInvocation('嗨。'));
    } finally {
      await dispose();
    }
    const descriptions = Object.fromEntries(
      model.boundTools.map((candidate) => {
        const definition = convertToOpenAITool(
          candidate as Parameters<typeof convertToOpenAITool>[0],
        );
        return [definition.function.name, definition.function.description ?? ''];
      }),
    );
    const system = model.lastPrompt
      .filter((message) => message.getType() === 'system')
      .map((message) => message.text)
      .join('\n');
    return { descriptions, system };
  }

  it('系統提示詞加全部工具描述裡，先讀後改只有 edit_file 那一句', async () => {
    const { descriptions, system } = await modelSees();
    expect(system).not.toContain('fs-observation-policy');
    expect(system).not.toMatch(/Read (an existing|a) file before/u);
    expect(descriptions['edit_file']).toContain('You must read the file before editing');
    const everywhere = [system, ...Object.values(descriptions)].join('\n');
    expect(everywhere.match(/read (the|an existing|a) file before/giu)).toHaveLength(1);
    expect(descriptions['write_file']).not.toContain('fs-observation-policy');
    expect(descriptions['write_file']).not.toContain('do not need to read');
  });
});

/**
 * 策略的開關從部署設定的條目來。
 *
 * **判準在磁碟上，不在 stack 名單上。** 這一顆沒有設定，所以「條目在場」跟「條目不在」
 * 長得一模一樣——唯一有行為差別的是 `disabled: true`，而它的差別正好是策略要擋的那件事
 * 有沒有發生：盲改過不過得去。
 */
describe('先讀後改的開關從條目來', () => {
  it('條目 `disabled: true` → 盲改過得去，磁碟真的被改了', async () => {
    const root = await workspace();
    const messages = await run(root, [edit('原本的內容', '被改掉了'), ...DONE], {
      plugins: [{ plugin: observationPolicyPlugin, disabled: true }],
    });

    expect(messages[0]?.status).not.toBe('error');
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toContain('被改掉了');
  });

  it('條目在清單上、沒被關 → 照樣擋，磁碟一個字都沒動', async () => {
    // **對照組，承重的。** 少了它，上面那條也會被「條目一放進去就壞掉」滿足。
    const root = await workspace();
    const messages = await run(root, [edit('原本的內容', '被改掉了'), ...DONE], {
      plugins: [{ plugin: observationPolicyPlugin }],
    });

    expect(messages[0]?.status).toBe('error');
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toBe(ORIGINAL);
  });

  it('組裝點明著傳 `true` 時，條目關不掉它', async () => {
    const root = await workspace();
    const messages = await run(root, [edit('原本的內容', '被改掉了'), ...DONE], {
      policy: true,
      plugins: [{ plugin: observationPolicyPlugin, disabled: true }],
    });

    expect(messages[0]?.status).toBe('error');
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toBe(ORIGINAL);
  });
});

describe('讀失敗不算讀過', () => {
  // 檔案在、讀卻失敗：基座回錯誤文字、fs-tool-errors 標成錯誤，策略看到的必須是那個錯誤，不能記成讀過、讓接著的覆蓋放行。
  const cases: [string, (root: string) => Promise<void>, Record<string, unknown>][] = [
    ['offset 超過檔尾', () => Promise.resolve(), { offset: 999 }],
    [
      '非 UTF-8',
      (root) => writeFile(join(root, 'notes.md'), Buffer.from([0x61, 0xff, 0xfe, 0x62])),
      {},
    ],
    [
      '二進位（含 NUL）',
      (root) => writeFile(join(root, 'notes.md'), Buffer.from([0x00, 0x01, 0x02, 0x00])),
      {},
    ],
  ];
  for (const [label, prepare, args] of cases) {
    it(`${label}：讀回錯誤，接著的覆蓋被擋、磁碟沒動`, async () => {
      const root = await workspace();
      await prepare(root);
      const before = await readFile(join(root, 'notes.md'));
      const messages = await run(root, [
        read('/notes.md', args),
        write('/notes.md', '整個蓋掉'),
        ...DONE,
      ]);
      expect(messages[0]?.status).toBe('error');
      expect(messages[1]?.status).toBe('error');
      expect(messages[1]?.text).toContain('覆蓋它之前要先讀過');
      expect((await readFile(join(root, 'notes.md'))).equals(before)).toBe(true);
    });
  }
});

/** 掛一條 `/mounted/` 路由：有它，組裝的 composite 就是三層。 */
const mounted: PluginEntry = {
  plugin: {
    name: 'mounted',
    apply: (registry) => void registry.backend.mount('/mounted/', new TextOnlyStateBackend()),
  },
};

/** 在工作區放一份 `relative`。 */
async function seed(root: string, relative: string): Promise<void> {
  await mkdir(join(root, relative, '..'), { recursive: true });
  await writeFile(join(root, relative), ORIGINAL);
}

describe.each([
  { label: '沒有開工具結果暫存', stash: false },
  { label: '開了工具結果暫存', stash: true },
])('外掛掛了路由：看不到的那幾層路由也分得開（#1910，$label）', ({ stash }) => {
  async function assembly(): Promise<Pick<CreateNexusAgentOptions, 'toolResultStash'>> {
    if (!stash) return {};
    const rootDir = await mkdtemp(join(tmpdir(), 'nexus-observe-stash-'));
    return { toolResultStash: { rootDir, session: 'observe' } };
  }

  // 由外到內：外掛那層、歷史那層、暫存那層。
  it.each(['mounted', 'conversation_history', 'large_tool_results'])(
    '讀過 `/%s/x.txt` 不等於讀過工作區的同名檔',
    async (prefix) => {
      const root = await workspace();
      await seed(root, `${prefix}/x.txt`);
      const messages = await run(
        root,
        [
          write(`/${prefix}/x.txt`, '路由那份'),
          read(`/${prefix}/x.txt`),
          write(`${prefix}/x.txt`, '蓋掉'),
          ...DONE,
        ],
        { plugins: [mounted], assembly: await assembly() },
      );

      expect(messages[1]?.status).not.toBe('error');
      expect(messages[1]?.text).toContain('路由那份');
      expect(messages[2]?.code).toBe('FS_NOT_OBSERVED');
      expect(await readFile(join(root, prefix, 'x.txt'), 'utf8')).toBe(ORIGINAL);
    },
  );

  it('路由前綴當目錄比：讀過 `/shared/x.txt` 不等於讀過 `/sharedx.txt`', async () => {
    const root = await workspace();
    await seed(root, 'sharedx.txt');
    const shared = await workspace();
    await seed(shared, 'x.txt');
    const messages = await run(
      root,
      [read('/shared/x.txt'), write('/sharedx.txt', '蓋掉'), ...DONE],
      {
        plugins: [mounted],
        assembly: { ...(await assembly()), sharedWorkspace: { rootDir: shared } },
      },
    );

    expect(messages[0]?.status).not.toBe('error');
    expect(messages[1]?.code).toBe('FS_NOT_OBSERVED');
    expect(await readFile(join(root, 'sharedx.txt'), 'utf8')).toBe(ORIGINAL);
  });

  it('對照組：`/mounted/x.txt` 不等於 `/x.txt`', async () => {
    const root = await workspace();
    await seed(root, 'x.txt');
    const messages = await run(
      root,
      [
        write('/mounted/x.txt', '路由那份'),
        read('/mounted/x.txt'),
        write('/x.txt', '蓋掉'),
        ...DONE,
      ],
      { plugins: [mounted], assembly: await assembly() },
    );

    expect(messages[2]?.code).toBe('FS_NOT_OBSERVED');
    expect(await readFile(join(root, 'x.txt'), 'utf8')).toBe(ORIGINAL);
  });
});

describe('鍵跟工作區解路徑一致（#1912）', () => {
  it('讀 `/notes.md/` 之後改 `/notes.md` 改得動', async () => {
    const root = await workspace();
    await run(root, [read('/notes.md/'), edit('原本的內容', '被改掉了'), ...DONE]);

    expect(await readFile(join(root, 'notes.md'), 'utf8')).toContain('被改掉了');
  });

  it('讀 `/notes.md` 之後寫 `/notes.md/` 寫得進去', async () => {
    const root = await workspace();
    await run(root, [read(), write('/notes.md/', '整份換掉'), ...DONE]);

    expect(await readFile(join(root, 'notes.md'), 'utf8')).toBe('整份換掉');
  });

  it('讀 `/notes.md/` 之後檔案被外部改過，改 `/notes.md` 仍回 FS_STALE_VERSION', async () => {
    const root = await workspace();
    const outside: PluginEntry = {
      plugin: {
        name: 'outside-writer',
        apply: (registry) =>
          void registry.approvals.gate((exec, next) => {
            if (exec.name === 'edit_file')
              writeFileSync(join(root, 'notes.md'), `${ORIGINAL}\n別人加的`);
            return next();
          }),
      },
    };
    const messages = await run(
      root,
      [read('/notes.md/'), edit('原本的內容', '被改掉了'), ...DONE],
      { plugins: [outside] },
    );

    expect(messages[1]?.code).toBe('FS_STALE_VERSION');
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toBe(`${ORIGINAL}\n別人加的`);
  });

  it('讀 `~x` 之後改 `/~x` 改得動', async () => {
    const root = await workspace();
    await seed(root, '~x');
    await run(root, [
      read('~x'),
      {
        content: '',
        toolCalls: [
          {
            name: 'edit_file',
            args: { file_path: '/~x', old_string: '原本的內容', new_string: '被改掉了' },
          },
        ],
      },
      ...DONE,
    ]);

    expect(await readFile(join(root, '~x'), 'utf8')).toContain('被改掉了');
  });
});
