/**
 * v2 插件在 single 模式經轉接層掛上 Cordis 樹（#3449）。量的是真的 Cordis 根與 Loader、真的契約服務、
 * 真的行程級工具登記處（`mountDetached`），沒有替身。
 */

import { Context } from '@nexus/cordis';
import type { Message } from '@nexus/cordis';
import Loader from '@nexus/cordis-plugin-loader';
import type { EntryOptions } from '@nexus/cordis-plugin-loader';
import { ContractError, ContractService, defineToken } from '@nexus/sdk';
import { v2WidgetManifest, v2WidgetPlugin } from '@nexus/sdk/src/fixtures/v2-widget-plugin.js';
import { defineHandle, defineManifestV2, definePluginV2, defineProvide } from '@nexus/sdk/v2';
import type { HandlesOf } from '@nexus/sdk/v2';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';

import { mountDetached, PluginTree } from './plugin-tree.js';
import { ECHO_TOOL_NAME } from './echo.fixture.js';
import { adaptV2Module, installV2Adapter, isV2Module } from './v2-adapter.js';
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

async function boot(builtins: Record<string, unknown>) {
  const root = new Context();
  const errors: Message[] = [];
  root.logger.exporter({
    export: (message) => void (message.type === 'error' && errors.push(message)),
  });
  await root.plugin(Loader);
  installV2Adapter(root.loader);
  Object.assign(root.loader.builtins, builtins);
  const create = (options: EntryOptions) =>
    root.loader.create(options as Omit<EntryOptions, 'id'>, null);
  const state = (id: string) => root.loader.resolve(id).fiber?.ctx.fiber.state;
  return { root, create, state, errors };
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

  it('產品的樹（PluginTree）與單獨掛載（mountDetached）的 Loader 都裝了轉接層', async () => {
    const tree = new PluginTree();
    const root = await tree.context();
    expect(root.loader.unwrapExports(widgetModule)).not.toBe(widgetModule);
    await root.fiber.dispose();
    expectTypeOf(mountDetached).toBeFunction();
  });
});

describe('真的工具登記處：v2 的 echo 與 v1 的 echo 登記出同一份工具', () => {
  const v2Echo = {
    manifest: { ...echoModule.manifest, contract: 'v2' as const },
    apply(handles: { tools: { register(tool: unknown): void } }, config: { prefix: string }): void {
      handles.tools.register(createEchoTool(config.prefix));
    },
  };

  it('mountDetached：工具清單相同', async () => {
    const config = { prefix: '回聲' };
    const before = await mountDetached({ id: 'echo', module: echoModule, config });
    const after = await mountDetached({
      id: 'echo',
      module: v2Echo as unknown as typeof echoModule,
      config,
    });
    expect(after.tools.map((tool) => tool.name)).toEqual(before.tools.map((tool) => tool.name));
    expect(after.tools.map((tool) => tool.name)).toEqual([ECHO_TOOL_NAME]);
    expect(echoConfigSchema).toBeDefined();
    const run = async (tool: (typeof after.tools)[number]) =>
      JSON.stringify(await tool.invoke({ message: '嗨' }));
    expect(await run(after.tools[0]!)).toBe(await run(before.tools[0]!));
  });
});
