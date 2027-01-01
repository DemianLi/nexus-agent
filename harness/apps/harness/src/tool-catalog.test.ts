/**
 * 工具 schema 目錄（[#442](https://github.com/DemianLi/nexus-agent/issues/442)）的驗收：**提交進 repo 的
 * `docs/reference/tool-catalog.md` 不能落後於模型實際收到的工具**，而且套件清單要完整。
 *
 * 新鮮度是在這個測試裡驗的，不是 CI 另開一個 step：它跑在 `test-harness` 裡。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { filesystemToolDescriptions, SEARCH_PARAMETER_DESCRIPTIONS } from '@nexus/core';
import { describe, expect, it } from 'vitest';
import { repositoryRoot } from './repository-root.js';
import {
  ASSEMBLY_SOURCE,
  assertManifestComplete,
  assertReplayMarked,
  BACKGROUND_SOURCE,
  BASE_SOURCE,
  CATALOG_REGEN_COMMAND,
  isV2Module,
  collectToolCatalog,
  OPTIONAL_SOURCE,
  PACKAGE_MANIFEST,
  packageFacts,
  REPLAY_LABELS,
  pluginPackageDirs,
  renderToolCatalog,
  v2Tools,
  withPlainWording,
} from './tool-catalog.js';
import { BUILTIN_REPLAY } from './tool-replay.js';
import type { ToolReplay } from '@nexus/tools';
import type { PackageExpectation, PackageFacts } from './tool-catalog.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const root = repositoryRoot();
const CATALOG_PATH = join(root, 'docs', 'reference', 'tool-catalog.md');
const TIMEOUT = 60_000;

describe('docs/reference/tool-catalog.md', () => {
  it(
    '沒有過期：重新產生的內容與提交進 repo 的那份逐字相同',
    async () => {
      const fresh = renderToolCatalog(await collectToolCatalog(root));
      const committed = readFileSync(CATALOG_PATH, 'utf8');
      // 不用 `toBe`：兩份各幾百行，差異淹在訊息裡。紅的時候要的是「怎麼修」那一句。
      if (fresh !== committed) {
        throw new Error(
          `docs/reference/tool-catalog.md 與模型實際收到的工具不一致。重新產生並一起提交：\n  ${CATALOG_REGEN_COMMAND}`,
        );
      }
    },
    TIMEOUT,
  );

  it(
    '每個工具都有描述與物件形狀的參數 schema，名字在整份目錄裡不重複',
    async () => {
      const sections = await collectToolCatalog(root);
      const tools = sections.flatMap((section) => section.tools);
      const names = tools.map((tool) => tool.name);
      // web 的覆蓋測試把目錄的工具標題當工具名並要求不重複；同名的選配版本因此接在原工具底下，不另開標題。
      expect(new Set(names).size).toBe(names.length);
      for (const tool of tools) {
        expect(tool.description, `${tool.name} 的描述`).not.toBe('');
        expect(tool.parameters, `${tool.name} 的參數`).toMatchObject({ type: 'object' });
        if (tool.optionalVariant !== undefined) {
          expect(tool.optionalVariant.parameters, `${tool.name} 選配版本的參數`).toMatchObject({
            type: 'object',
          });
          // 一模一樣的複本只是讓目錄變長。
          expect(tool.optionalVariant, `${tool.name} 的選配版本`).not.toEqual({
            description: tool.description,
            parameters: tool.parameters,
          });
        }
      }
      // 前提：基座、組裝點、背景續行、選配與 plugin 五種來源都真的在裡面，空目錄也「沒有重複」。
      const sources = sections.map((section) => section.source);
      expect(sources).toEqual(
        expect.arrayContaining([
          BASE_SOURCE,
          ASSEMBLY_SOURCE,
          BACKGROUND_SOURCE,
          OPTIONAL_SOURCE,
          'goal',
        ]),
      );
    },
    TIMEOUT,
  );

  /**
   * **目錄涵蓋兩條產品路徑。** CLI 委派用基座的 `task`；`serve` 出廠就是背景續行，模型看到的是 `subagent` 與三顆控制工具、
   * 沒有 `task`；`list_subagent_models` 要授權清單打開才有。只列 CLI 那一份，web 看到的工具就不在目錄裡（#1131 之後
   * web 的覆蓋測試讀這份目錄，缺了它新增或改名不會有任何一邊紅）。
   */
  it(
    'serve 的背景續行子代理與選配的模型清單各在自己那一節，task 只在基座，subagent 的選配版本接在它底下',
    async () => {
      const sections = await collectToolCatalog(root);
      const namesOf = (source: string) =>
        (sections.find((section) => section.source === source)?.tools ?? []).map(
          (tool) => tool.name,
        );
      expect(namesOf(BACKGROUND_SOURCE).sort()).toEqual(
        ['interrupt_agent', 'list_agents', 'send_message', 'subagent'].sort(),
      );
      expect(namesOf(OPTIONAL_SOURCE)).toEqual(['list_subagent_models']);
      // `subagent` 在授權清單打開時多出選模型的兩格：那個版本接在它底下，出廠版本沒有那兩格。
      const subagent = sections
        .find((section) => section.source === BACKGROUND_SOURCE)
        ?.tools.find((tool) => tool.name === 'subagent');
      const properties = (parameters: unknown) =>
        Object.keys((parameters as { properties: Record<string, unknown> }).properties);
      expect(properties(subagent?.parameters)).not.toContain('model');
      expect(properties(subagent?.optionalVariant?.parameters)).toEqual(
        expect.arrayContaining(['model', 'reasoning_effort']),
      );
      expect(namesOf(BASE_SOURCE)).toContain('task');
      expect(namesOf(BACKGROUND_SOURCE)).not.toContain('task');
    },
    TIMEOUT,
  );

  it(
    '每個工具的重做標示跟定案的表一致',
    async () => {
      const table = {
        repeatable:
          'ls read_file glob grep history_read history_search list_agents list_subagent_models interrupt_agent diagram todo_write ask_user_question exit_plan_mode present request_sandbox_escalation echo get_goal create_goal update_goal list_mcp_resources list_mcp_resource_templates read_mcp_resource',
        'check-first': 'write_file edit_file copy_file delete',
        never: 'send_message subagent task submit_record',
      };
      const expected = Object.entries(table).flatMap(([replay, names]) =>
        names.split(' ').map((name) => [name, replay] as const),
      );
      const actual = (await collectToolCatalog(root))
        .flatMap((section) => section.tools)
        .map((tool) => [tool.name, tool.replay] as const);
      // MCP 的資源工具目錄列不出，在 `harness/packages/nexus-plugin-mcp/src/resources.test.ts` 驗。
      expect(Object.fromEntries(actual)).toEqual(
        Object.fromEntries(expected.filter(([name]) => !name.includes('mcp_resource'))),
      );
    },
    TIMEOUT,
  );

  it(
    '出貨的工具沒人標：產生目錄就拋，指名它',
    async () => {
      const table = BUILTIN_REPLAY as Record<string, ToolReplay>;
      const saved = table['ls']!;
      delete table['ls'];
      try {
        await expect(collectToolCatalog(root)).rejects.toThrow(/重做標示：ls。/u);
      } finally {
        table['ls'] = saved;
      }
    },
    TIMEOUT,
  );

  it('中文版每個工具的重做標示跟英文版一樣', () => {
    const marks = (path: string): readonly string[] => {
      let name = '';
      return readFileSync(path, 'utf8')
        .split('\n')
        .flatMap((line) => {
          name = /^### `(.+)`$/u.exec(line)?.[1] ?? name;
          return line.startsWith('重做標示：') ? [`${name} ${line}`] : [];
        });
    };
    const english = marks(CATALOG_PATH);
    expect(english.length).toBeGreaterThan(Object.keys(REPLAY_LABELS).length);
    expect(marks(CATALOG_PATH.replace(/\.md$/u, '.zh.md'))).toEqual(english);
  });

  it('套件清單與磁碟一一對應：harness/packages/nexus-plugin-* 每個都有一列，沒有多的', () => {
    expect([...pluginPackageDirs(join(root, 'harness', 'packages'))]).toEqual(
      Object.keys(PACKAGE_MANIFEST).sort(),
    );
  });
});

describe('完整性檢查本身', () => {
  const facts = (dir: string, pluginName?: string): PackageFacts => ({ dir, pluginName });
  const shipped: PackageExpectation = { kind: 'shipped', reason: 'x' };
  const none: PackageExpectation = { kind: 'none', reason: 'x' };
  const contributed = (entries: Record<string, string[]>) => new Map(Object.entries(entries));

  it('沒有自己的 apply、由宿主掛的套件（system-prompt）一樣認得出插件名', async () => {
    const found = await packageFacts(
      join(root, 'harness', 'packages'),
      'nexus-plugin-system-prompt',
    );
    expect(found.pluginName).toBe('system-prompt');
  });

  it('有 manifest 卻沒有 apply、也不由宿主掛的套件不算插件', async () => {
    const dir = temps.tempDir('nexus-tool-catalog-');
    mkdirSync(join(dir, 'bare'));
    const echo = import.meta.resolve('@nexus/plugin-echo');
    const module = join(dir, 'bare', 'index.mjs');
    writeFileSync(module, `export { manifest } from ${JSON.stringify(echo)};\n`);
    writeFileSync(
      join(dir, 'bare', 'package.json'),
      JSON.stringify({ name: pathToFileURL(module).href }),
    );
    expect((await packageFacts(dir, 'bare')).pluginName).toBeUndefined();
  });

  it('有工具沒標重做標示：拋，指名它', () => {
    const tool = { name: 'shout', description: 'x', parameters: {} };
    expect(() => assertReplayMarked([{ ...tool, replay: 'never' }])).not.toThrow();
    expect(() => assertReplayMarked([tool])).toThrow(/shout/u);
    const render = (each: object) =>
      renderToolCatalog([{ source: 's', note: 'n', tools: [{ ...tool, ...each }] }]);
    expect(render({ replay: 'never' })).toContain(`重做標示：${REPLAY_LABELS.never}`);
    expect(render({})).not.toContain('重做標示：');
  });

  it('齊全時不拋', () => {
    expect(() =>
      assertManifestComplete(
        [facts('a', 'a'), facts('b', 'b')],
        { a: shipped, b: none },
        contributed({ a: ['t'] }),
      ),
    ).not.toThrow();
  });

  it('漏列一個套件：拋，指名它', () => {
    expect(() =>
      assertManifestComplete(
        [facts('a', 'a'), facts('b', 'b')],
        { a: shipped },
        contributed({ a: ['t'] }),
      ),
    ).toThrow(/b 不在 PACKAGE_MANIFEST/u);
  });

  it('清單說有工具、載入後零個：拋', () => {
    expect(() =>
      assertManifestComplete([facts('a', 'a')], { a: shipped }, contributed({})),
    ).toThrow(/a 清單說有工具.*一個工具都沒有/u);
    expect(() =>
      assertManifestComplete(
        [facts('a', 'a')],
        { a: { kind: 'standalone', reason: 'x', config: {} } },
        contributed({}),
      ),
    ).toThrow(/a 清單說有工具/u);
  });

  it('清單說沒有工具、卻冒出工具：拋', () => {
    expect(() =>
      assertManifestComplete([facts('a', 'a')], { a: none }, contributed({ a: ['t'] })),
    ).toThrow(/a 清單說沒有工具.*t/u);
  });

  it('清單列了磁碟上沒有的套件：拋', () => {
    expect(() =>
      assertManifestComplete([facts('a', 'a')], { a: none, gone: none }, contributed({})),
    ).toThrow(/列了 gone/u);
  });

  it('assembly：組裝出來沒有它宣稱的工具就拋', () => {
    const expectation: PackageExpectation = { kind: 'assembly', reason: 'x', tools: ['esc'] };
    expect(() =>
      assertManifestComplete(
        [facts('a', 'a')],
        { a: expectation },
        contributed({}),
        new Set(['esc']),
      ),
    ).not.toThrow();
    expect(() =>
      assertManifestComplete([facts('a', 'a')], { a: expectation }, contributed({}), new Set()),
    ).toThrow(/組裝點會掛 esc/u);
  });
});

describe('新契約（v2）的模組不經 Cordis 收工具（#3027）', () => {
  it('v2 模組用記錄用的 handle 跑 apply，設定照 manifest 的 schema 驗', async () => {
    const fixture = await import('./kernel-v2.fixture.js');
    expect(isV2Module(fixture)).toBe(true);
    const tools = await v2Tools(fixture, { suffix: '？' });
    expect([...tools.keys()]).toEqual(['shout']);
    await expect(v2Tools(fixture, { nope: 1 })).rejects.toThrow();
  });

  it('舊契約的模組不算 v2', async () => {
    const v1Module = {
      name: 'legacy',
      manifest: { id: 'legacy', version: '0.1.0', owner: '平台團隊', provides: [], consumes: [] },
      apply: () => undefined,
    };
    expect(isV2Module(v1Module)).toBe(false);
  });
});

describe('withPlainWording：有無工作區的比對只放過已知的措辭', () => {
  const plain = {
    name: 'grep',
    description: '基座描述',
    parameters: {
      type: 'object',
      properties: { pattern: { type: 'string', description: '基座參數' } },
    },
  };
  const worded = (description: string, pattern: object) => ({
    name: 'grep',
    description,
    parameters: { type: 'object', properties: { pattern } },
  });
  const known = filesystemToolDescriptions({ readContinuation: true, searchDescriptions: true });
  const ownPattern = SEARCH_PARAMETER_DESCRIPTIONS['grep']?.['pattern'];
  const same = (tool: Parameters<typeof withPlainWording>[0]) =>
    JSON.stringify(withPlainWording(tool, plain)) === JSON.stringify(plain);

  it('工具描述與參數說明是已知的那一句：換回之後逐位元組相同', () => {
    expect(same(worded(known.grep ?? '', { type: 'string', description: ownPattern }))).toBe(true);
  });

  it('不是已知的那一句、多一個參數、型別不同：換回之後仍不同', () => {
    const pattern = { type: 'string', description: ownPattern };
    expect(same(worded('別的描述', pattern))).toBe(false);
    expect(same(worded(known.grep ?? '', { type: 'string', description: '別的說明' }))).toBe(false);
    expect(same(worded(known.grep ?? '', { ...pattern, type: 'number' }))).toBe(false);
    const extra = worded(known.grep ?? '', pattern);
    expect(
      same({
        ...extra,
        parameters: { type: 'object', properties: { pattern, more: { type: 'string' } } },
      }),
    ).toBe(false);
  });
});
