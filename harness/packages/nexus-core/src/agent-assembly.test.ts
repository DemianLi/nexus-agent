/**
 * 自有組裝點（`agent-assembly.ts`）的邊界：併法與「不支援就拋」。
 *
 * **組出來的東西與基座逐位元組相同**的證據在 `@nexus/harness` 的 `assembly-parity.test.ts`（它要整份產品路徑的
 * fold 產物與 `createDeepAgent` 當對照組）；這裡只驗不需要那些的：`mergeMiddlewareStack` 的規則，以及
 * 組裝點對「基座支援、我們不支援」的東西**拋並指名**而不是靜靜略過。
 */

import { FakeListChatModel } from '@langchain/core/utils/testing';
import { StateBackend } from 'deepagents';
import type { SubAgent } from 'deepagents';
import { createMiddleware } from 'langchain';
import { describe, expect, it } from 'vitest';

import { assembleAgent, mergeMiddlewareStack } from './agent-assembly.js';
import type { AssembleAgentParams, LayerTools } from './agent-assembly.js';
import { IMAGE_OFFLOAD_MIDDLEWARE_NAME } from './image-offload.js';
import { createSubagentToolFilterMiddleware } from './subagent-tool-filter.js';
import {
  MODEL_SELECTION_MIDDLEWARE_NAME,
  SUBAGENT_MODEL_FOLLOW_MIDDLEWARE_NAME,
} from './model-selection.js';

const named = (name: string, tag = name) => Object.assign(createMiddleware({ name }), { tag });
const namesOf = (stack: readonly { name: string }[]) => stack.map((entry) => entry.name);

describe('mergeMiddlewareStack', () => {
  it('同名的原地換掉預設與尾段，沒撞名的新 middleware 排在兩段之間', () => {
    const replacedDefault = named('summary', 'custom-summary');
    const replacedTail = named('memory', 'custom-memory');
    const merged = mergeMiddlewareStack(
      [named('fs'), named('summary')],
      [replacedTail, named('novel'), replacedDefault],
      [named('memory')],
    );

    expect(namesOf(merged)).toEqual(['fs', 'summary', 'novel', 'memory']);
    expect(merged[1]).toBe(replacedDefault);
    expect(merged[3]).toBe(replacedTail);
  });

  it('appendNew: false 時沒撞名的 custom 被丟掉，同名的照換', () => {
    const replaced = named('summary', 'custom');
    const merged = mergeMiddlewareStack(
      [named('fs'), named('summary')],
      [named('novel'), replaced],
      [],
      {
        appendNew: false,
      },
    );

    expect(namesOf(merged)).toEqual(['fs', 'summary']);
    expect(merged[1]).toBe(replaced);
  });

  it('custom 裡同名出現兩次時，後給的贏（基座用 Map.set 覆寫）', () => {
    const first = named('fs', 'first');
    const second = named('fs', 'second');

    expect(mergeMiddlewareStack([named('fs')], [first, second])[0]).toBe(second);
  });

  it('什麼都沒給時原樣回預設疊', () => {
    expect(namesOf(mergeMiddlewareStack([named('a'), named('b')], []))).toEqual(['a', 'b']);
  });

  /**
   * #1369：換模型與圖片省略的設計位置是洋蔥最外面，而新名字一律排在預設疊後面——摘要器同名取代回預設疊
   * 第三格，所以它實際在這兩顆外面（門檻按換模型之前那顆算、由那顆生摘要）。搬移在合併這一步做。
   */
  describe('排在預設疊前面的那幾顆（#1369）', () => {
    const defaults = () => [named('fs'), named('SummarizationMiddleware'), named('patch')];

    it('換模型與圖片省略搬到預設疊前面，彼此維持 custom 給的先後；其餘新名字照舊排在預設疊後面', () => {
      const merged = mergeMiddlewareStack(
        defaults(),
        [
          named('novel-a'),
          named(MODEL_SELECTION_MIDDLEWARE_NAME),
          named('novel-b'),
          named(IMAGE_OFFLOAD_MIDDLEWARE_NAME),
        ],
        [named('memory')],
      );

      expect(namesOf(merged)).toEqual([
        MODEL_SELECTION_MIDDLEWARE_NAME,
        IMAGE_OFFLOAD_MIDDLEWARE_NAME,
        'fs',
        'SummarizationMiddleware',
        'patch',
        'novel-a',
        'novel-b',
        'memory',
      ]);
    });

    it('子代理跟隨的那顆同樣搬到前面', () => {
      const merged = mergeMiddlewareStack(defaults(), [
        named('novel'),
        named(SUBAGENT_MODEL_FOLLOW_MIDDLEWARE_NAME),
      ]);

      expect(namesOf(merged).slice(0, 2)).toEqual([SUBAGENT_MODEL_FOLLOW_MIDDLEWARE_NAME, 'fs']);
      expect(namesOf(merged).indexOf(SUBAGENT_MODEL_FOLLOW_MIDDLEWARE_NAME)).toBeLessThan(
        namesOf(merged).indexOf('SummarizationMiddleware'),
      );
    });

    it('摘要器仍在原位被同名取代，位置沒動（縫是它唯一的入口）', () => {
      const ours = named('SummarizationMiddleware', 'ours');
      const merged = mergeMiddlewareStack(defaults(), [
        ours,
        named(MODEL_SELECTION_MIDDLEWARE_NAME),
      ]);

      expect(namesOf(merged)).toEqual([
        MODEL_SELECTION_MIDDLEWARE_NAME,
        'fs',
        'SummarizationMiddleware',
        'patch',
      ]);
      expect(merged[2]).toBe(ours);
    });

    it('appendNew: false 時它們跟其他沒撞名的新名字一樣被丟掉', () => {
      const merged = mergeMiddlewareStack(
        defaults(),
        [named(MODEL_SELECTION_MIDDLEWARE_NAME), named(IMAGE_OFFLOAD_MIDDLEWARE_NAME)],
        [],
        { appendNew: false },
      );

      expect(namesOf(merged)).toEqual(['fs', 'SummarizationMiddleware', 'patch']);
    });

    it('預設疊自己就有同名的不搬：留在原位', () => {
      const ours = named(MODEL_SELECTION_MIDDLEWARE_NAME, 'ours');
      const merged = mergeMiddlewareStack(
        [named('fs'), named(MODEL_SELECTION_MIDDLEWARE_NAME)],
        [ours],
      );

      expect(namesOf(merged)).toEqual(['fs', MODEL_SELECTION_MIDDLEWARE_NAME]);
      expect(merged[1]).toBe(ours);
    });
  });
});

const GENERAL_PURPOSE: SubAgent = {
  name: 'general-purpose',
  description: '通用。',
  systemPrompt: '通用子代理。',
  tools: [],
};

function paramsWith(overrides: Partial<AssembleAgentParams> = {}): AssembleAgentParams {
  return {
    tools: [],
    subagents: [GENERAL_PURPOSE],
    middleware: [],
    model: new FakeListChatModel({ responses: ['好。'] }),
    backend: new StateBackend(),
    ...overrides,
  };
}

describe('assembleAgent 拒絕基座支援而我們不支援的東西', () => {
  it('組得起來的最小參數不拋', () => {
    expect(() => assembleAgent(paramsWith())).not.toThrow();
  });

  it('沒有模型、沒有 backend 就拋，指名缺哪一個', () => {
    expect(() => assembleAgent(paramsWith({ model: undefined }))).toThrow(/model/);
    expect(() => assembleAgent(paramsWith({ backend: undefined }))).toThrow(/backend/);
  });

  it('清單裡沒有 general-purpose 就拋：fold 一律自己補，缺了表示 fold 壞了', () => {
    expect(() => assembleAgent(paramsWith({ subagents: [] }))).toThrow(/general-purpose/);
  });

  it.each([
    ['async 子代理（帶 graphId）', { graphId: 'remote' }, /graphId/],
    ['fork 模式', { mode: 'fork' }, /fork/],
    ['interruptOn', { interruptOn: { write_file: true } }, /interruptOn/],
    ['responseFormat', { responseFormat: {} }, /responseFormat/],
  ])('子代理帶了 %s 就拋並指名', (_label, extra, pattern) => {
    const worker = {
      name: 'worker',
      description: '幹活。',
      systemPrompt: '幹活。',
      tools: [],
      ...extra,
    };

    expect(() =>
      assembleAgent(paramsWith({ subagents: [GENERAL_PURPOSE, worker as unknown as SubAgent] })),
    ).toThrow(pattern);
  });
});

describe('onLayerTools 交出每一層實際掛著的工具', () => {
  const layersOf = (overrides: Partial<AssembleAgentParams> = {}) => {
    const layers = new Map<string | undefined, LayerTools>();
    assembleAgent(
      paramsWith({ ...overrides, onLayerTools: (scope, layer) => void layers.set(scope, layer) }),
    );
    return layers;
  };
  const base = (layer: LayerTools | undefined) => layer?.baseTools.map((each) => each.name).sort();
  const FILES = ['delete', 'edit_file', 'glob', 'grep', 'ls', 'read_file', 'write_file'];

  it('root 多一顆 task；backend 不能執行命令時沒有 execute', () => {
    const layers = layersOf();
    expect(base(layers.get(undefined))).toEqual([...FILES, 'task'].sort());
    expect(base(layers.get('general-purpose'))).toEqual(FILES);
  });

  it('backend 刪不了檔時沒有 delete', () => {
    const backend = Object.assign(new StateBackend(), { delete: undefined });
    const layers = layersOf({ backend: backend as never });
    expect(base(layers.get(undefined))).not.toContain('delete');
    expect(base(layers.get('general-purpose'))).not.toContain('delete');
  });

  it('工具過濾遮掉的不在，別層不受影響', () => {
    const worker = {
      ...GENERAL_PURPOSE,
      name: 'worker',
      middleware: [createSubagentToolFilterMiddleware(new Set(['read_file']))],
    } as SubAgent;
    const layers = layersOf({ subagents: [GENERAL_PURPOSE, worker] });
    expect(base(layers.get('worker'))).toEqual(FILES.filter((name) => name !== 'read_file'));
    expect(base(layers.get('general-purpose'))).toEqual(FILES);
  });

  it('基座那一顆被同名換掉：換上的那顆帶什麼都不算基座的', () => {
    const replaced = Object.assign(createMiddleware({ name: 'FilesystemMiddleware' }), {
      tools: [{ name: 'read_file' }],
    });
    const worker = { ...GENERAL_PURPOSE, name: 'worker', middleware: [replaced] };
    const layers = layersOf({ subagents: [GENERAL_PURPOSE, worker as unknown as SubAgent] });
    expect(base(layers.get('worker'))).toEqual([]);
  });

  it('沒有組出來的層不叫：withoutSubagents 的子代理、自帶 runnable 的規格', () => {
    const compiled = { name: 'compiled', description: 'd', runnable: {} } as unknown as SubAgent;
    expect([...layersOf({ subagents: [GENERAL_PURPOSE, compiled] }).keys()]).toEqual([
      'general-purpose',
      undefined,
    ]);
    const embedded = layersOf({ withoutSubagents: true });
    expect([...embedded.keys()]).toEqual([undefined]);
    expect(base(embedded.get(undefined))).toEqual(FILES);
  });
});
