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

  it('用到的工具都是出貨的工具（禁止清單可以點名出貨停用的工具）', async () => {
    const { measureShippedComposition } = await import('./composition.js');
    const shipped = new Set((await measureShippedComposition()).tools.map((tool) => tool.name));
    // 出貨停用的工具（#3515）：`cordis.yml` 關了它們，不會出現在出貨清單裡。禁止清單點名它們仍有意義（部署方打開後不該被叫），
    // 所以只放行這份名單；名單本身要真的不在出貨清單裡，否則是過期的，這裡就紅。
    const SHIPPED_OFF = new Set(['create_goal', 'echo', 'submit_record']);
    for (const name of SHIPPED_OFF) expect(shipped.has(name), `${name} 其實出貨了`).toBe(false);
    for (const entry of L1_CASES) {
      for (const c of entry.expect.calls ?? [])
        expect(shipped.has(c.name), `${entry.id}: ${c.name}`).toBe(true);
      for (const name of entry.expect.forbidden ?? [])
        expect(shipped.has(name) || SHIPPED_OFF.has(name), `${entry.id}: ${name}`).toBe(true);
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
