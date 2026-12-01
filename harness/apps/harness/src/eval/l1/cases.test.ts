import { describe, expect, it, vi } from 'vitest';

import { L1_CASES, casesOfKind } from './cases.js';
import { gradeTrial } from './grade.js';

vi.setConfig({ testTimeout: 60_000 });

describe('題組', () => {
  it('20 到 50 題，id 不重複', () => {
    expect(L1_CASES.length).toBeGreaterThanOrEqual(20);
    expect(L1_CASES.length).toBeLessThanOrEqual(50);
    expect(new Set(L1_CASES.map((entry) => entry.id)).size).toBe(L1_CASES.length);
  });

  it('能力題、回歸題、語言題都有，各題都寫了來源', () => {
    for (const kind of ['capability', 'regression', 'language'] as const) {
      expect(casesOfKind(kind).length, kind).toBeGreaterThan(0);
    }
    for (const entry of L1_CASES) expect(entry.source.trim(), entry.id).not.toBe('');
  });

  it('題目是中文', () => {
    for (const entry of L1_CASES) expect(entry.prompt, entry.id).toMatch(/\p{Script=Han}/u);
  });

  it('用到的工具都是出貨的工具', async () => {
    const { measureShippedComposition } = await import('./composition.js');
    const shipped = new Set((await measureShippedComposition()).tools.map((tool) => tool.name));
    for (const entry of L1_CASES) {
      const named = [
        ...(entry.expect.calls ?? []).map((c) => c.name),
        ...(entry.expect.forbidden ?? []),
      ];
      for (const name of named) expect(shipped.has(name), `${entry.id}: ${name}`).toBe(true);
    }
  });

  it('什麼都不做（沒呼叫、沒回覆、檔案照起始）不會過任何一題', () => {
    for (const entry of L1_CASES) {
      const verdict = gradeTrial(entry, {
        toolCalls: [],
        finalText: '',
        files: { ...entry.seedFiles },
      });
      expect(verdict.pass, entry.id).toBe(false);
    }
  });
});
