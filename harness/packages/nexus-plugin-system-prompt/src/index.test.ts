/**
 * `@nexus/plugin-system-prompt` 的單元測試（[#720](https://github.com/DemianLi/nexus-agent/issues/720)、
 * [#1477](https://github.com/DemianLi/nexus-agent/issues/1477)）：設定與段的對應。
 *
 * 上樹那一份（服務的快照語意、一致性套件）的測試在 `@nexus/harness` 的 `cordis-system-prompt.test.ts`。
 *
 * 走得起一個 agent 的那些（CLI 與 serve 的產品組裝送出的文字、後綴排最後、子代理也帶）與宿主那顆 middleware 對請求的改寫在
 * `@nexus/harness` 的 `system-prompt-persona.test.ts`、`system-prompt-middleware.test.ts`。
 */

import { SECTION_ORDERS } from '@nexus/system-prompt';
import { describe, expect, it } from 'vitest';

import {
  HARNESS_IDENTITY_SENTENCE,
  renderCorePrompt,
  systemPromptConfigSchema,
  systemPromptSectionsOf,
} from './index.js';

describe('設定', () => {
  it('全部選填，回到預設：開身分句、前後綴空、沒有核心、領域包與組織設定', () => {
    expect(systemPromptConfigSchema.parse({})).toEqual({
      includeHarnessIdentity: true,
      personaPrefix: '',
      personaSuffix: '',
      core: false,
      agentName: 'the internal chatbot assistant',
      organizationName: 'an enterprise',
      domainPack: '',
      tenantConfig: '',
    });
  });

  it('多寫的鍵當場擋', () => {
    expect(systemPromptConfigSchema.safeParse({ personaPrefx: '打錯字' }).success).toBe(false);
  });
});

describe('設定對應的三段', () => {
  it('身分句開著：三段，order 固定；關掉：只剩前後綴（空字串也登記）', () => {
    const full = systemPromptSectionsOf(systemPromptConfigSchema.parse({ personaPrefix: '前' }));
    expect(full.map((section) => [section.name, section.order, section.text])).toEqual([
      ['harness:identity', SECTION_ORDERS.HARNESS_IDENTITY, HARNESS_IDENTITY_SENTENCE],
      ['deployment:persona-prefix', SECTION_ORDERS.DEPLOYMENT_PERSONA_PREFIX, '前'],
      ['deployment:persona-suffix', SECTION_ORDERS.DEPLOYMENT_PERSONA_SUFFIX, ''],
    ]);
    const bare = systemPromptSectionsOf(
      systemPromptConfigSchema.parse({ includeHarnessIdentity: false }),
    );
    expect(bare.map((section) => section.name)).toEqual([
      'deployment:persona-prefix',
      'deployment:persona-suffix',
    ]);
  });
});

describe('核心、領域包、組織設定', () => {
  const sectionsOf = (config: unknown) =>
    systemPromptSectionsOf(systemPromptConfigSchema.parse(config));

  it('三塊依序排在前綴之前；名字代進核心', () => {
    const sections = sectionsOf({
      core: true,
      agentName: 'Ada',
      organizationName: 'Acme',
      domainPack: '  行業規則\n',
      tenantConfig: '組織設定',
    });
    expect(sections.map((section) => section.name)).toEqual([
      'harness:core',
      'deployment:domain-pack',
      'deployment:tenant-config',
      'deployment:persona-prefix',
      'deployment:persona-suffix',
    ]);
    const orders = sections.map((section) => section.order);
    expect(orders).toEqual([...orders].sort((left, right) => left - right));
    expect(sections[0]!.text).toBe(renderCorePrompt('Ada', 'Acme'));
    expect(sections[1]!.text).toBe('<domain_pack>\n行業規則\n</domain_pack>');
    expect(sections[2]!.text).toBe('<tenant_config>\n組織設定\n</tenant_config>');
  });

  it('沒開、空的、只有空白：整塊不登記', () => {
    expect(
      sectionsOf({ domainPack: '  \n ', tenantConfig: '' }).map((section) => section.name),
    ).toEqual(['harness:identity', 'deployment:persona-prefix', 'deployment:persona-suffix']);
  });

  it('領域包不需要核心開著', () => {
    expect(sectionsOf({ domainPack: '規則' }).map((section) => section.name)).toContain(
      'deployment:domain-pack',
    );
  });
});
