/**
 * `system-prompt` 上樹那一份的測試：服務的快照語意、掛載當下的驗證、一致性套件（#720、#1477；#3622）。
 *
 * @module
 */

import { Context } from '@nexus/cordis';
import type { Context as CordisContext } from '@nexus/cordis';
import Loader from '@nexus/cordis-plugin-loader';
import * as definition from '@nexus/plugin-system-prompt';
import { checkConformance } from '@nexus/sdk';
import {
  HARNESS_IDENTITY_SENTENCE,
  SystemPromptTemplateError,
  systemPromptConfigSchema,
  systemPromptSectionsOf,
} from '@nexus/plugin-system-prompt';
import {
  SECTION_ORDERS,
  SYSTEM_PROMPT_CONTRACT_VERSION,
  SYSTEM_PROMPT_SECTION_NAMES,
  systemPromptToken,
} from '@nexus/system-prompt';
import type { SystemPrompt } from '@nexus/system-prompt';
import { describe, expect, it } from 'vitest';

import { asTreeModule, mount, treeModule } from './cordis-system-prompt.js';
import type { SystemPromptServiceHandle } from './cordis-system-prompt.js';

type ServiceOnRoot = SystemPrompt & { provider: string; contractVersion: string };

/** 一棵只有 system-prompt 這一列的樹（設定可換）；回傳樹上取得的服務。 */
async function boot(config: unknown = {}, row = 'system-prompt') {
  const root = new Context();
  await root.plugin(Loader);
  Object.assign(root.loader.builtins, { 'system-prompt': treeModule });
  await root.loader.create({ id: row, name: 'cordis:system-prompt', config } as never, null);
  await root.loader.await();
  return {
    root,
    service: root.get(systemPromptToken.name) as ServiceOnRoot | undefined,
    dispose: () => root.fiber.dispose(),
  };
}

describe('一致性套件：真的 Loader', () => {
  it('system-prompt 全格通過：manifest、匯出形式、載入→卸載後登記與服務都撤掉、沒有必要依賴就直接起來', async () => {
    let latest: SystemPromptServiceHandle | undefined;
    const wrapped = {
      ...treeModule,
      // 量的是真的 `mount`（`apply` 就是它）：把它回的把手留下來，residue 讀把手的登記筆數。
      apply(ctx: CordisContext, config: definition.SystemPromptConfig): void {
        latest = mount(ctx, config);
      },
    };
    const failures = await checkConformance({
      row: 'system-prompt',
      module: wrapped,
      config: { personaPrefix: '你是 {{model}}。', personaSuffix: '在 {{cwd}}。' },
      residue: () => latest?.registrations() ?? 0,
    });
    expect(failures).toEqual([]);
  });
});

describe('掛上之後', () => {
  it('提供 systemPrompt 服務，歸屬是這一列、契約版本是定義套件的', async () => {
    const run = await boot({}, 'system-prompt-row');
    try {
      expect(run.service?.provider).toBe('system-prompt-row');
      expect(run.service?.contractVersion).toBe(SYSTEM_PROMPT_CONTRACT_VERSION);
    } finally {
      await run.dispose();
    }
  });

  it('這一列自己登記 model、cwd 兩個變數名，依這個順序；三段是設定的原文（還沒代入）', async () => {
    const run = await boot({ personaPrefix: '你是 {{model}}。', personaSuffix: '在 {{cwd}}。' });
    try {
      const assembly = await run.service!.assemble();
      expect(assembly.variables).toEqual(['model', 'cwd']);
      expect(assembly.sections).toEqual([
        { name: 'harness:identity', order: -1000, text: HARNESS_IDENTITY_SENTENCE },
        { name: 'deployment:persona-prefix', order: 0, text: '你是 {{model}}。' },
        { name: 'deployment:persona-suffix', order: 10200, text: '在 {{cwd}}。' },
      ]);
    } finally {
      await run.dispose();
    }
  });

  it('**一次掛載一份服務**：兩棵樹各掛一次，兩邊的設定各算各的', async () => {
    const first = await boot({ personaSuffix: '甲' });
    const second = await boot({ personaSuffix: '乙' });
    try {
      const a = await first.service!.assemble();
      const b = await second.service!.assemble();
      expect(a.sections.at(-1)?.text).toBe('甲');
      expect(b.sections.at(-1)?.text).toBe('乙');
    } finally {
      await first.dispose();
      await second.dispose();
    }
  });

  it('套一次、服務兩條 thread：同一份服務連續 assemble 兩次，各拿一份獨立的資料，互不影響', async () => {
    const run = await boot({ personaSuffix: '尾' });
    try {
      const one = await run.service!.assemble();
      const two = await run.service!.assemble();
      expect(two).toEqual(one);
      expect(two.sections).not.toBe(one.sections);
      expect(two.sections[0]).not.toBe(one.sections[0]);
    } finally {
      await run.dispose();
    }
  });

  it('快照是資料：列卸載之後，已經拿到的快照仍完整', async () => {
    const run = await boot({ personaPrefix: '前', personaSuffix: '後' });
    const service = run.service!;
    const taken = await service.assemble();
    await run.dispose();
    expect(taken.sections.map((section) => section.text)).toEqual([
      HARNESS_IDENTITY_SENTENCE,
      '前',
      '後',
    ]);
    // 卸載之後再問，登記已隨列撤掉：空的，不是舊資料。
    expect(await service.assemble()).toEqual({ sections: [], variables: [] });
  });

  it('其他列對服務登記的段：隨登記者那一列撤掉，且依 order 排進去', async () => {
    const root = new Context();
    await root.plugin(Loader);
    const guest = {
      name: 'guest',
      inject: { systemPrompt: { range: '^1.0.0' } },
      apply(ctx: CordisContext) {
        (ctx as unknown as { systemPrompt: SystemPrompt }).systemPrompt.section({
          name: 'guest:tail',
          order: SECTION_ORDERS.DEPLOYMENT_PERSONA_SUFFIX + 5,
          text: '客人的尾巴',
        });
      },
    };
    Object.assign(root.loader.builtins, { 'system-prompt': treeModule, guest });
    await root.loader.create({ id: 'sp', name: 'cordis:system-prompt', config: {} } as never, null);
    await root.loader.create({ id: 'g', name: 'cordis:guest' } as never, null);
    await root.loader.await();
    try {
      const service = root.get(systemPromptToken.name) as SystemPrompt;
      expect((await service.assemble()).sections.map((section) => section.name)).toEqual([
        'harness:identity',
        'deployment:persona-prefix',
        'deployment:persona-suffix',
        'guest:tail',
      ]);
      await root.loader.resolve('g').fiber?.ctx.fiber.dispose();
      expect((await service.assemble()).sections.map((section) => section.name)).toEqual([
        'harness:identity',
        'deployment:persona-prefix',
        'deployment:persona-suffix',
      ]);
    } finally {
      await root.fiber.dispose();
    }
  });

  it('登記時大聲拒絕：中間的 order、函式型 text、complete／interpolate、重名', async () => {
    const run = await boot({});
    try {
      const service = run.service!;
      expect(() => service.section({ name: 'a', order: 500, text: 'x' })).toThrow(/之間/u);
      expect(() =>
        service.section({ name: 'b', order: 10200, text: (() => 'x') as never }),
      ).toThrow(/函式/u);
      expect(() =>
        service.section({ name: 'c', order: 10200, text: 'x', complete: true } as never),
      ).toThrow(/complete/u);
      expect(() =>
        service.section({ name: 'd', order: 10200, text: 'x', interpolate: false } as never),
      ).toThrow(/interpolate/u);
      expect(() =>
        service.section({ name: 'deployment:persona-suffix', order: 10200, text: 'x' }),
      ).toThrow(/已經登記過/u);
      expect(() => service.variable('model')).toThrow(/已經登記過/u);
      expect(() => service.variable('Bad-Name')).toThrow(/不合規則/u);
    } finally {
      await run.dispose();
    }
  });
});

describe('開 core 時的身分', () => {
  it('沒寫 includeHarnessIdentity 也不放身分句：身分只由核心講', () => {
    const names = (core: boolean) =>
      systemPromptSectionsOf(systemPromptConfigSchema.parse({ core })).map(
        (section) => section.name,
      );
    expect(names(false)).toContain(SYSTEM_PROMPT_SECTION_NAMES.identity);
    expect(names(true)).not.toContain(SYSTEM_PROMPT_SECTION_NAMES.identity);
  });
});

describe('掛載當下驗', () => {
  async function failureOf(config: unknown): Promise<string> {
    const run = await boot(config);
    try {
      expect(run.service).toBeUndefined();
      const fiber = run.root.loader.resolve('system-prompt').fiber?.ctx.fiber;
      const error = await fiber?.await().then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(SystemPromptTemplateError);
      return (error as Error).message;
    } finally {
      await run.dispose();
    }
  }

  it('前綴寫了不存在的變數：那一列起不來，訊息逐字是 #720 的那句', async () => {
    expect(await failureOf({ personaPrefix: '你是 {{modle}}' })).toBe(
      'system-prompt 的 personaPrefix 引用了不存在的變數 "{{modle}}"；可用的變數：model、cwd',
    );
  });

  it('後綴寫壞的引用：指名 personaSuffix 這一格', async () => {
    expect(await failureOf({ personaSuffix: '{{a b}}' })).toBe(
      'system-prompt 的 personaSuffix 有寫壞的變數引用 "{{a b}}"：變數名要符合 /^[a-z][a-z0-9_]*$/u',
    );
  });

  it.each(['agentName', 'organizationName'])(
    '%s 含 "{{"：核心開著時那一列起不來，指名這一格',
    async (field) => {
      expect(await failureOf({ core: true, [field]: 'x {{' })).toBe(
        `system-prompt 的 ${field} 不能含 "{{"`,
      );
    },
  );

  it('核心沒開：兩個名字用不到，不驗', async () => {
    const run = await boot({ agentName: 'x {{' });
    try {
      expect(run.service).toBeDefined();
    } finally {
      await run.dispose();
    }
  });

  it.each(['domainPack', 'tenantConfig'])(
    '%s 寫了不存在的變數：那一列起不來，指名這一格',
    async (field) => {
      expect(await failureOf({ [field]: '{{nope}}' })).toBe(
        `system-prompt 的 ${field} 引用了不存在的變數 "{{nope}}"；可用的變數：model、cwd`,
      );
    },
  );

  it('壞的設定先驗後建：失敗時 root 上沒有服務', async () => {
    const run = await boot({ personaPrefix: '{{nope}}' });
    try {
      expect(run.root.get(systemPromptToken.name, false)).toBeUndefined();
    } finally {
      await run.dispose();
    }
  });
});

describe('mount 先驗再建', () => {
  it('樣板寫壞：拋出去，服務根本沒建', async () => {
    const root = new Context();
    try {
      expect(() => mount(root, { personaPrefix: '{{nope}}' } as never)).toThrow(
        SystemPromptTemplateError,
      );
      expect(root.get(systemPromptToken.name, false)).toBeUndefined();
    } finally {
      await root.fiber.dispose();
    }
  });
});

describe('asTreeModule', () => {
  it('只換帶 hostMount 記號的命名空間，其餘（含空值與別的記號）原樣交回', () => {
    expect(asTreeModule(definition)).toBe(treeModule);
    const other = { hostMount: Symbol('other') };
    for (const value of [null, undefined, 'x', other]) expect(asTreeModule(value)).toBe(value);
  });
});
