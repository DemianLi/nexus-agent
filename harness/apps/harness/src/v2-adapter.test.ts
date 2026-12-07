import { Context } from '@nexus/cordis';
import type { Message } from '@nexus/cordis';
import Loader from '@nexus/cordis-plugin-loader';
import type { EntryOptions } from '@nexus/cordis-plugin-loader';
import { ContractError, defineManifest, defineToken, injectOf, need, service } from '@nexus/sdk';
import { ContractService } from '@nexus/sdk/contract';
import { toolsToken as realToolsToken } from '@nexus/tools';
import { v2WidgetManifest, v2WidgetPlugin } from '@nexus/sdk/src/fixtures/v2-widget-plugin.js';
import { defineHandle, defineManifestV2, definePluginV2, defineProvide } from '@nexus/sdk/v2';
import type { HandlesOf } from '@nexus/sdk/v2';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { mountDetached, PluginTree } from './plugin-tree.js';
import { ECHO_TOOL_NAME } from './echo.fixture.js';
import { adaptV2Module, installV2Adapter } from './v2-adapter.js';
import { isV2Module } from './v2-module.js';
import type { V2EventHost } from './v2-adapter.js';
import * as echoModule from '@nexus/plugin-echo';
import { createEchoTool, echoConfigSchema } from '@nexus/plugin-echo';

interface Tools {
  register(label: string): () => void;
  list(): string[];
}

const toolsToken = defineToken<Tools>('tools', '2.0.0');

function toolsProvider(log: string[]) {
  const items: string[] = [];
  class ToolsService extends ContractService<Tools> implements Tools {
    readonly kind = 'tools-field';
    constructor(ctx: Context) {
      super(ctx, toolsToken);
    }
    register(label: string): () => void {
      items.push(label);
      log.push(`+${label}`);
      return () => {
        const index = items.indexOf(label);
        if (index >= 0) items.splice(index, 1);
        log.push(`-${label}`);
      };
    }
    list(): string[] {
      return [...items];
    }
  }
  return { ToolsService, items };
}

async function boot(builtins: Record<string, unknown>, events?: V2EventHost) {
  const root = new Context();
  const errors: Message[] = [];
  const infos: Message[] = [];
  root.logger.exporter({
    export: (message) => {
      if (message.type === 'error') errors.push(message);
      if (message.type === 'info') infos.push(message);
    },
  });
  await root.plugin(Loader);
  installV2Adapter(root.loader, events);
  Object.assign(root.loader.builtins, builtins);
  const create = (options: EntryOptions) =>
    root.loader.create(options as Omit<EntryOptions, 'id'>, null);
  const state = (id: string) => root.loader.resolve(id).fiber?.ctx.fiber.state;
  return { root, create, state, errors, infos };
}

const widgetModule = { manifest: v2WidgetManifest, apply: v2WidgetPlugin.apply };

describe('v2 的列經轉接層掛上、呼叫、卸載（single 模式、真的 Cordis 樹）', () => {
  it('掛上：handle 取自樹上同名的服務，apply 登記的東西進得去', async () => {
    const log: string[] = [];
    const { ToolsService, items } = toolsProvider(log);
    const { root, create, state } = await boot({ tools: ToolsService, widget: widgetModule });
    await create({ id: 'tools', name: 'cordis:tools' });
    await create({ id: 'widget', name: 'cordis:widget', config: { label: '小工具' } });
    await root.loader.await();
    expect(state('widget')).toBe(2);
    expect(items).toEqual(['小工具']);
    await root.fiber.dispose();
  });

  it('呼叫：handle 的方法就是服務的方法，回傳照給', async () => {
    const { ToolsService } = toolsProvider([]);
    let seen: unknown;
    const probe = {
      manifest: v2WidgetManifest,
      apply(handles: HandlesOf<typeof v2WidgetManifest.consumes>) {
        seen = handles.tools.register('a');
      },
    };
    const { root, create } = await boot({ tools: ToolsService, probe });
    await create({ id: 'tools', name: 'cordis:tools' });
    await create({ id: 'probe', name: 'cordis:probe', config: {} });
    await root.loader.await();
    expect(typeof seen).toBe('function');
    await root.fiber.dispose();
  });

  it('卸載：signal 先 abort，登記的東西逆序收回', async () => {
    const log: string[] = [];
    const { ToolsService, items } = toolsProvider(log);
    let signal: AbortSignal | undefined;
    const twice = definePluginV2({
      manifest: defineManifestV2({
        ...v2WidgetManifest,
        id: 'twice',
        config: z.strictObject({}),
      }),
      apply(handles, _config, abort) {
        signal = abort;
        abort.addEventListener('abort', () => log.push('abort'));
        handles.tools.register('first');
        handles.tools.register('second');
      },
    });
    const { root, create } = await boot({
      tools: ToolsService,
      twice: { manifest: twice.manifest, apply: twice.apply },
    });
    await create({ id: 'tools', name: 'cordis:tools' });
    await create({ id: 'twice', name: 'cordis:twice', config: {} });
    await root.loader.await();
    expect(items).toEqual(['first', 'second']);
    expect(signal?.aborted).toBe(false);
    log.length = 0;
    root.loader.remove('twice');
    await root.loader.await();
    expect(signal?.aborted).toBe(true);
    expect(items).toEqual([]);
    expect(log).toEqual(['abort', '-second', '-first']);
    await root.fiber.dispose();
  });

  it('manifest 沒宣告的服務：型別錯，執行期的 handles 也沒有它', async () => {
    const { ToolsService } = toolsProvider([]);
    let keys: string[] = [];
    const probe = {
      manifest: v2WidgetManifest,
      apply(handles: HandlesOf<typeof v2WidgetManifest.consumes>) {
        // @ts-expect-error `fs` 沒有宣告在 consumes
        void handles.fs;
        keys = Object.keys(handles).sort();
      },
    };
    const { root, create } = await boot({ tools: ToolsService, probe });
    await create({ id: 'tools', name: 'cordis:tools' });
    await create({ id: 'probe', name: 'cordis:probe', config: {} });
    await root.loader.await();
    expect(keys).toEqual(['log', 'tools']);
    await root.fiber.dispose();
  });

  it('範圍不合：照舊由契約服務擋，列起不來（inject 的範圍取自 manifest）', async () => {
    const { ToolsService } = toolsProvider([]);
    const stale = {
      manifest: defineManifestV2({
        ...v2WidgetManifest,
        id: 'stale',
        consumes: [defineHandle<Tools>()('tools', '^3.0.0')],
      }),
      apply() {},
    };
    const { root, create, state, errors } = await boot({ tools: ToolsService, stale });
    await create({ id: 'tools', name: 'cordis:tools' });
    await create({ id: 'stale', name: 'cordis:stale', config: {} });
    await root.loader.await();
    expect(state('stale')).not.toBe(2);
    expect(errors.flatMap((m) => m.args).some((arg) => arg instanceof ContractError)).toBe(true);
    await root.fiber.dispose();
  });

  it('選配的服務：沒有就沒有那個 handle，不擋掛上', async () => {
    let handles: Record<string, unknown> = {};
    const optional = {
      manifest: defineManifestV2({
        ...v2WidgetManifest,
        id: 'optional',
        consumes: [defineHandle<Tools>()('tools', '^2.0.0', { optional: true })],
      }),
      apply(given: Record<string, unknown>) {
        handles = given;
      },
    };
    const { root, create, state } = await boot({ optional });
    await create({ id: 'optional', name: 'cordis:optional', config: {} });
    await root.loader.await();
    expect(state('optional')).toBe(2);
    expect(Object.keys(handles)).toEqual(['log']);
    await root.fiber.dispose();
  });

  it('provides：apply 回傳的服務以宣告的版本提供到樹上，v1 的消費者照舊取得', async () => {
    interface Greeter {
      greet(name: string): string;
    }
    const greeterProvide = defineProvide<Greeter>()('greeter', '1.0.0');
    const provider = definePluginV2({
      manifest: defineManifestV2({
        id: 'greeter-provider',
        version: '1.0.0',
        owner: 'o',
        contract: 'v2',
        provides: [greeterProvide],
        consumes: [],
        config: z.strictObject({}),
        reload: { code: 'restart', config: 'next-thread' },
        capabilities: [],
      }),
      apply() {
        return { greeter: { greet: (name: string) => `你好，${name}` } };
      },
    });
    let greeting = '';
    const consumer = {
      name: 'greeter-consumer',
      inject: { greeter: { range: '^1.0.0' } },
      apply(ctx: Context) {
        greeting = (ctx as unknown as { greeter: Greeter }).greeter.greet('世界');
      },
    };
    const { root, create, state } = await boot({
      provider: { manifest: provider.manifest, apply: provider.apply },
      consumer,
    });
    await create({ id: 'greeter-provider', name: 'cordis:provider', config: {} });
    await create({ id: 'greeter-consumer', name: 'cordis:consumer' });
    await root.loader.await();
    expect(state('greeter-consumer')).toBe(2);
    expect(greeting).toBe('你好，世界');
    await root.fiber.dispose();
  });
});

describe('判斷表上補的方向', () => {
  it('宣告了 provides、apply 卻沒回傳：那一列起不來，錯誤指名 token', async () => {
    const forgetful = {
      manifest: defineManifestV2({
        id: 'forgetful',
        version: '1.0.0',
        owner: 'o',
        contract: 'v2',
        provides: [defineProvide<object>()('greeter', '1.0.0')],
        consumes: [],
        config: z.strictObject({}),
        reload: { code: 'restart', config: 'next-thread' },
        capabilities: [],
      }),
      apply() {},
    };
    const { root, create, state, errors } = await boot({ forgetful });
    await create({ id: 'forgetful', name: 'cordis:forgetful', config: {} });
    await root.loader.await();
    expect(state('forgetful')).not.toBe(2);
    expect(errors.flatMap((m) => m.args.map(String)).join('\n')).toContain('greeter');
    await root.fiber.dispose();
  });

  it('選配而且樹上有那個服務：handle 在場，也不進 inject', async () => {
    const { ToolsService } = toolsProvider([]);
    let handles: Record<string, unknown> = {};
    const optional = {
      manifest: defineManifestV2({
        ...v2WidgetManifest,
        id: 'optional-present',
        consumes: [defineHandle<Tools>()('tools', '^2.0.0', { optional: true })],
      }),
      apply(given: Record<string, unknown>) {
        handles = given;
      },
    };
    const { root, create, state } = await boot({ tools: ToolsService, optional });
    await create({ id: 'tools', name: 'cordis:tools' });
    await create({ id: 'optional-present', name: 'cordis:optional', config: {} });
    await root.loader.await();
    expect(state('optional-present')).toBe(2);
    expect(Object.keys(handles).sort()).toEqual(['log', 'tools']);
    expect(adaptV2Module(optional as never).inject).toEqual({});
    await root.fiber.dispose();
  });

  it('模組有字串 name 就用它，沒有才用 manifest.id', () => {
    expect(adaptV2Module({ ...widgetModule, name: '自訂名' }).name).toBe('自訂名');
    expect(adaptV2Module({ ...widgetModule, name: '' }).name).toBe('v2-widget');
    expect(adaptV2Module({ ...widgetModule, name: 3 }).name).toBe('v2-widget');
  });

  it('handle 的方法回傳非函式：原值照給，不當 disposer', async () => {
    const { ToolsService, items } = toolsProvider([]);
    let listed: unknown;
    const probe = {
      manifest: v2WidgetManifest,
      apply(handles: HandlesOf<typeof v2WidgetManifest.consumes>) {
        handles.tools.register('x');
        listed = (handles.tools as unknown as Tools).list();
      },
    };
    const { root, create, errors } = await boot({ tools: ToolsService, probe });
    await create({ id: 'tools', name: 'cordis:tools' });
    await create({ id: 'probe', name: 'cordis:probe', config: {} });
    await root.loader.await();
    expect(listed).toEqual(['x']);
    expect(items).toEqual(['x']);
    await root.fiber.dispose();
    expect(items).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('provides 的服務：方法綁回原值（this 可用）、非函式屬性照讀、constructor 與已有的鍵不被蓋', async () => {
    class Counter {
      readonly label = '計數';
      readonly name = '值上的 name';
      #n = 0;
      next(): number {
        this.#n += 1;
        return this.#n;
      }
    }
    const provider = {
      manifest: defineManifestV2({
        id: 'counter-provider',
        version: '1.0.0',
        owner: 'o',
        contract: 'v2',
        provides: [defineProvide<Counter>()('counter', '1.0.0')],
        consumes: [],
        config: z.strictObject({}),
        reload: { code: 'restart', config: 'next-thread' },
        capabilities: [],
      }),
      apply: () => ({ counter: new Counter() }),
    };
    let seen: { label: string; next: () => number; name: string } | undefined;
    const consumer = {
      name: 'counter-consumer',
      inject: { counter: { range: '^1.0.0' } },
      apply(ctx: Context) {
        seen = (ctx as unknown as { counter: NonNullable<typeof seen> }).counter;
      },
    };
    const { root, create } = await boot({ provider, consumer });
    await create({ id: 'counter-provider', name: 'cordis:provider', config: {} });
    await create({ id: 'counter-consumer', name: 'cordis:consumer' });
    await root.loader.await();
    const { next } = seen!;
    expect([next(), next()]).toEqual([1, 2]);
    expect(seen?.label).toBe('計數');
    expect(seen?.name).toBe('counter');
    await root.fiber.dispose();
  });
});

describe('判斷表上補的方向（二）', () => {
  it('經 handle 讀服務上非函式的欄位：拿到的是值', async () => {
    const { ToolsService } = toolsProvider([]);
    let kind: unknown;
    const probe = {
      manifest: v2WidgetManifest,
      apply(handles: HandlesOf<typeof v2WidgetManifest.consumes>) {
        kind = (handles.tools as unknown as { kind: unknown }).kind;
      },
    };
    const { root, create } = await boot({ tools: ToolsService, probe });
    await create({ id: 'tools', name: 'cordis:tools' });
    await create({ id: 'probe', name: 'cordis:probe', config: {} });
    await root.loader.await();
    expect(kind).toBe('tools-field');
    await root.fiber.dispose();
  });

  it('log handle：寫進這一列的 logger', async () => {
    const { ToolsService } = toolsProvider([]);
    const { root, create, infos } = await boot({ tools: ToolsService, widget: widgetModule });
    await create({ id: 'tools', name: 'cordis:tools' });
    await create({ id: 'widget', name: 'cordis:widget', config: { label: '記一筆' } });
    await root.loader.await();
    expect(infos.flatMap((m) => m.args.map(String)).join('\n')).toContain('記一筆');
    await root.fiber.dispose();
  });

  it('設定經 manifest.config 驗過並補預設值', async () => {
    const { ToolsService, items } = toolsProvider([]);
    const { root, create } = await boot({ tools: ToolsService, widget: widgetModule });
    await create({ id: 'tools', name: 'cordis:tools' });
    await create({ id: 'widget', name: 'cordis:widget', config: {} });
    await root.loader.await();
    expect(items).toEqual(['widget']);
    await root.fiber.dispose();
  });

  it.each([
    ['null', null],
    ['字串', 'hello'],
    ['undefined', undefined],
  ])('provides 的服務回傳 %s：那一列起不來，錯誤指名 token', async (_name, value) => {
    const bad = {
      manifest: defineManifestV2({
        id: 'bad-provider',
        version: '1.0.0',
        owner: 'o',
        contract: 'v2',
        provides: [defineProvide<object>()('greeter', '1.0.0')],
        consumes: [],
        config: z.strictObject({}),
        reload: { code: 'restart', config: 'next-thread' },
        capabilities: [],
      }),
      apply: () => ({ greeter: value }),
    };
    const { root, create, state, errors } = await boot({ bad });
    await create({ id: 'bad-provider', name: 'cordis:bad', config: {} });
    await root.loader.await();
    expect(state('bad-provider')).not.toBe(2);
    expect(errors.flatMap((m) => m.args.map(String)).join('\n')).toContain('greeter');
    await root.fiber.dispose();
  });

  it('isV2Module：不是物件、沒有 manifest、manifest 不是物件都是 false', () => {
    expect(isV2Module(null)).toBe(false);
    expect(isV2Module(undefined)).toBe(false);
    expect(isV2Module('字串')).toBe(false);
    expect(isV2Module({})).toBe(false);
    expect(isV2Module({ manifest: null })).toBe(false);
    expect(isV2Module({ manifest: 'v2' })).toBe(false);
    expect(isV2Module(widgetModule)).toBe(true);
  });

  it('installV2Adapter：先經原本的 unwrapExports（default 照取），而且原函式的 this 還是 Loader', () => {
    const loader = {
      marker: 'loader',
      unwrapExports(this: { marker: string }, exports: unknown): unknown {
        expect(this.marker).toBe('loader');
        return (exports as { default?: unknown }).default ?? exports;
      },
    };
    installV2Adapter(loader);
    const legacy = { name: 'legacy', apply() {} };
    expect(loader.unwrapExports({ default: legacy })).toBe(legacy);
    expect(loader.unwrapExports({ default: widgetModule })).not.toBe(widgetModule);
    expect((loader.unwrapExports({ default: widgetModule }) as { inject: unknown }).inject).toEqual(
      {
        tools: { range: '^2.0.0' },
      },
    );
  });
});

describe('分流', () => {
  it('v1-cordis（缺 contract 欄也算）的列照舊 apply(ctx)，不經轉接層', async () => {
    const seen: unknown[] = [];
    const legacy = {
      name: 'legacy',
      apply(ctx: Context, config: unknown) {
        seen.push(ctx, config);
      },
    };
    const { root, create, state } = await boot({ legacy });
    await create({ id: 'legacy', name: 'cordis:legacy', config: { a: 1 } });
    await root.loader.await();
    expect(state('legacy')).toBe(2);
    expect(seen[0]).toBeInstanceOf(Context);
    expect(isV2Module(legacy)).toBe(false);
    expect(isV2Module({ manifest: { ...v2WidgetManifest, contract: 'v1-cordis' } })).toBe(false);
    await root.fiber.dispose();
  });

  it('v2 的列經轉接層：轉出來的是有 inject 與 Config 的 Cordis 插件', () => {
    const adapted = adaptV2Module(widgetModule);
    expect(adapted.inject).toEqual({ tools: { range: '^2.0.0' } });
    expect(adapted.Config).toBe(v2WidgetManifest.config);
    expect(adapted.name).toBe('v2-widget');
  });

  it('沒裝轉接層的 Loader 掛不起 v2 的列（對照：分流真的是這一層做的）', async () => {
    const { ToolsService } = toolsProvider([]);
    const root = new Context();
    await root.plugin(Loader);
    Object.assign(root.loader.builtins, { tools: ToolsService, widget: widgetModule });
    const create = (options: EntryOptions) =>
      root.loader.create(options as Omit<EntryOptions, 'id'>, null);
    await create({ id: 'tools', name: 'cordis:tools' });
    await create({ id: 'widget', name: 'cordis:widget' });
    await root.loader.await();
    expect(root.loader.resolve('widget').fiber?.ctx.fiber.state).not.toBe(2);
    await root.fiber.dispose();
  });

  it('產品的樹（PluginTree）的 Loader 裝了轉接層', async () => {
    const tree = new PluginTree();
    const root = await tree.context();
    expect(root.loader.unwrapExports(widgetModule)).not.toBe(widgetModule);
    await root.fiber.dispose();
  });
});

describe('真的工具登記處：v2 的 echo 與測試自己的 v1 echo 登記出同一份工具', () => {
  const v1Echo = {
    name: 'echo',
    inject: injectOf(need(realToolsToken, '^2.0.0')),
    Config: echoConfigSchema,
    manifest: defineManifest({
      id: 'echo',
      version: '0.1.0',
      owner: '平台團隊',
      provides: [],
      consumes: [{ token: realToolsToken.name, range: '^2.0.0' }],
      config: echoConfigSchema,
      reload: { code: 'restart', config: 'next-thread' },
      capabilities: [],
    }),
    apply(ctx: Context, config: { prefix: string }): void {
      service(ctx, realToolsToken).register(createEchoTool(config.prefix));
    },
  };

  it('mountDetached：工具清單相同', async () => {
    const config = { prefix: '回聲' };
    expect(isV2Module(echoModule)).toBe(true);
    expect(isV2Module(v1Echo)).toBe(false);
    const before = await mountDetached({
      id: 'echo',
      module: v1Echo as unknown as typeof echoModule,
      config,
    });
    const after = await mountDetached({ id: 'echo', module: echoModule, config });
    expect(after.tools.map((tool) => tool.name)).toEqual(before.tools.map((tool) => tool.name));
    expect(after.tools.map((tool) => tool.name)).toEqual([ECHO_TOOL_NAME]);
    const run = async (tool: (typeof after.tools)[number]) =>
      JSON.stringify(await tool.invoke({ message: '嗨' }));
    expect(await run(after.tools[0]!)).toBe(await run(before.tools[0]!));
  });
});

describe('events handle（single 模式、真的 Cordis 樹）', () => {
  const listening = (tried: string[]) => ({
    manifest: {
      ...v2WidgetManifest,
      id: 'listener',
      consumes: [],
      provides: [],
      subscribes: ['probe/declared'],
    },
    apply: (handles: { events: { on(name: string, listener: unknown): () => void } }) => {
      handles.events.on('probe/declared', () => undefined);
      try {
        handles.events.on('probe/other', () => undefined);
      } catch (error) {
        tried.push((error as Error).message);
      }
    },
  });

  it('宣告過的訂得到、卸載時撤掉；沒宣告的拒絕', async () => {
    const live: string[] = [];
    const tried: string[] = [];
    const one = await boot(
      { listener: listening(tried) },
      {
        listen: (_ctx, name) => {
          live.push(name);
          return () => {
            live.splice(live.indexOf(name), 1);
          };
        },
      },
    );
    await one.create({ id: 'listener', name: 'cordis:listener', config: {} });
    await one.root.loader.await();
    expect(one.errors.map((message) => String(message.args[0]))).toEqual([]);
    expect(live).toEqual(['probe/declared']);
    expect(tried).toEqual([expect.stringContaining('probe/other，events.on 回 Denied')]);

    await one.root.loader.remove('listener');
    await one.root.loader.await();
    expect(live).toEqual([]);
    await one.root.fiber.dispose();
  });

  it('沒有宿主接訂閱：宣告過的事件訂了拋 Unavailable', async () => {
    const tried: string[] = [];
    const module = {
      ...listening([]),
      apply: (handles: { events: { on(name: string, listener: unknown): () => void } }) => {
        try {
          handles.events.on('probe/declared', () => undefined);
        } catch (error) {
          tried.push((error as Error).message);
        }
      },
    };
    const one = await boot({ listener: module });
    await one.create({ id: 'listener', name: 'cordis:listener', config: {} });
    await one.root.loader.await();
    expect(tried).toEqual([expect.stringContaining('events.on 回 Unavailable')]);
    await one.root.fiber.dispose();
  });

  it('manifest 沒有 subscribes：handles 裡沒有 events', async () => {
    const seen: boolean[] = [];
    const module = {
      manifest: { ...v2WidgetManifest, id: 'quiet', consumes: [], provides: [] },
      apply: (handles: object) => void seen.push('events' in handles),
    };
    const one = await boot({ quiet: module }, { listen: () => () => undefined });
    await one.create({ id: 'quiet', name: 'cordis:quiet', config: {} });
    await one.root.loader.await();
    expect(seen).toEqual([false]);
    await one.root.fiber.dispose();
  });
});
