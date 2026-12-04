/**
 * 提示詞的中文對照版（#3515）：上線版是英文，`.zh.md` 只給開發者看。章節標題要跟英文版對得上（不比對內容），
 * 而且中文不進出貨組成。核心那一對在 `@nexus/plugin-system-prompt` 的 `core-prompt.test.ts`。
 */

import { readFileSync } from 'node:fs';

import {
  APPROVAL_POLICY_ASK_SENTENCE,
  APPROVAL_POLICY_BACKGROUND_SENTENCE,
  APPROVAL_POLICY_NEVER_SENTENCE,
  FOREGROUND_SUBAGENT_DELEGATION_CONTEXT,
  SUBAGENT_DELEGATION_CONTEXT,
} from '@nexus/core';
import { sandboxPolicySentence } from '@nexus/plugin-sandbox-policy';
import { describe, expect, it } from 'vitest';

import { FIXED_PROFILES, measureFixed } from './context-budget.fixture.js';
import { FILE_REFERENCE_PROMPT } from './file-references.js';
import { shippedPlugins } from './fixtures.js';

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');

/** 程式碼區塊外的標題行。 */
function headings(text: string): readonly string[] {
  let fenced = false;
  return text.split('\n').filter((line) => {
    if (line.startsWith('```')) fenced = !fenced;
    return !fenced && /^#{1,6} /u.test(line);
  });
}

function sections(text: string): ReadonlyMap<string, string> {
  return new Map(
    text
      .split(/^## /mu)
      .slice(1)
      .map((part) => {
        const [key, ...body] = part.split('\n');
        return [key!, body.join('\n').trim()] as const;
      }),
  );
}

const PAIRS = [
  ['工具描述', '../../../../docs/tool-catalog.md', '../../../../docs/tool-catalog.zh.md'],
  ['系統提示詞各段', '../prompts/system-sections.en.md', '../prompts/system-sections.zh.md'],
] as const;

const english = sections(read('../prompts/system-sections.en.md'));

describe('提示詞的中文對照版（#3515）', () => {
  it.each(PAIRS)('%s：中英兩版的章節標題一樣、順序一樣', (_label, en, zh) => {
    const expected = headings(read(en));
    expect(expected.length).toBeGreaterThan(10);
    expect(headings(read(zh))).toEqual(expected);
  });

  it('英文版系統提示詞各段跟出貨的字一樣', async () => {
    const shared = sandboxPolicySentence('read-only', { sharedPrefix: '/shared/' })
      .slice(sandboxPolicySentence('read-only').length)
      .trim();
    const plan = (await shippedPlugins()).find((entry) => entry.id === 'plan-mode');
    expect(Object.fromEntries(english)).toMatchObject({
      'file-policy-read-only': sandboxPolicySentence('read-only'),
      'file-policy-workspace-write': sandboxPolicySentence('workspace-write'),
      'file-policy-danger-full-access': sandboxPolicySentence('danger-full-access'),
      'shared-reference': shared,
      'file-references': FILE_REFERENCE_PROMPT,
      'approval-ask': APPROVAL_POLICY_ASK_SENTENCE,
      'approval-never': APPROVAL_POLICY_NEVER_SENTENCE,
      'approval-background': APPROVAL_POLICY_BACKGROUND_SENTENCE,
      'subagent-delegation': SUBAGENT_DELEGATION_CONTEXT,
      'subagent-delegation-foreground': FOREGROUND_SUBAGENT_DELEGATION_CONTEXT,
      'plan-mode': (plan?.config as { guidance: string }).guidance,
    });
  });

  it.each(FIXED_PROFILES)(
    '%s：核心之後的每一段都列在英文版裡，送出的內容沒有中文',
    async (_label, invocation) => {
      const fixed = await measureFixed(invocation);
      const end = fixed.systemText.indexOf('</output>');
      expect(end).toBeGreaterThan(0);
      const tail = fixed.systemText
        .slice(end + '</output>'.length)
        .split('\n')
        .filter((line) => line.trim() !== '');
      expect(tail.length).toBeGreaterThan(0);
      const listed = [...english.values()].join('\n');
      expect(tail.filter((line) => !listed.includes(line))).toEqual([]);
      // web 認這個字尾，是工具描述裡唯一的中文。
      const sent = `${fixed.systemText}${JSON.stringify(fixed.wires)}`.replaceAll(
        '「（推薦）」',
        '',
      );
      expect(sent.match(/\p{Script=Han}+/gu) ?? []).toEqual([]);
    },
  );
});
