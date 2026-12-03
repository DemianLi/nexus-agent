import { afterEach, describe, expect, it, vi } from 'vitest';

import { createLiveModel, LIVE_API_KEY_ENV } from '../../live-model.js';
import { liveModelConfigSchema } from '../../settings/live-model.js';
import { ScriptedChatModel } from '../../scripted-model.js';
import { shippedSystemPrompt } from '../runner.js';
import {
  buildComposition,
  bytesOf,
  CompositionProbe,
  formatComposition,
  measureShippedComposition,
  verifyComposition,
} from './composition.js';
import type { CompositionProbeResult } from './composition.js';
import { BENCHMARK } from '../dataset.js';
import { runBenchmarkCase } from '../runner.js';

async function probeShipped(): Promise<{
  probe: CompositionProbe;
  boundTools: readonly unknown[];
}> {
  const scripted = new ScriptedChatModel({ turns: [{ content: '好。' }] });
  const probe = new CompositionProbe(() => scripted.boundTools);
  await runBenchmarkCase(BENCHMARK[0]!, { model: scripted, callbacks: [probe] });
  return { probe, boundTools: scripted.boundTools };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('出貨組裝的組成表', () => {
  it('系統提示詞各塊加總等於 shippedSystemPrompt 的位元組數', async () => {
    const composition = await measureShippedComposition();
    const shipped = await shippedSystemPrompt();
    expect(composition.systemBytes).toBe(bytesOf(shipped));
    expect(composition.rows.reduce((sum, row) => sum + row.bytes, 0)).toBe(bytesOf(shipped));
  });

  it('每個注入源都對得上請求裡的一塊；沒標來源的只剩基底句', async () => {
    const composition = await measureShippedComposition();
    const sourced = composition.rows.filter((row) => row.source !== undefined);
    expect(sourced.map((row) => row.source).sort()).toEqual(
      composition.sources.map((source) => source.id).sort(),
    );
    const unlabeled = composition.rows.filter((row) => row.source === undefined && !row.separator);
    expect(unlabeled.map((row) => row.head)).toEqual([
      'When a step needs a tool',
    ]);
  });

  it('各支工具加總等於真模型實際送出的工具陣列', async () => {
    const { probe, boundTools } = await probeShipped();
    const first = probe.first!;
    vi.stubEnv(LIVE_API_KEY_ENV, 'test-key-for-wire-shape-only');
    const real = createLiveModel(liveModelConfigSchema.parse({ baseUrl: 'http://127.0.0.1:9' }));
    const sent = real.bindTools(boundTools as never) as unknown as {
      invocationParams?: (options?: unknown) => { tools?: unknown[] };
      defaultOptions?: { tools?: unknown[] };
      config?: { tools?: unknown[] };
    };
    const wire =
      sent.config?.tools ?? sent.defaultOptions?.tools ?? sent.invocationParams?.({})?.tools;
    expect(wire, '真模型的工具陣列取不到').toBeDefined();
    expect(first.tools.map((tool) => tool.name)).toEqual(
      (wire as { function: { name: string } }[]).map((tool) => tool.function.name),
    );
    expect(first.toolsArrayBytes).toBe(bytesOf(JSON.stringify(wire)));
    expect(first.tools.reduce((sum, tool) => sum + tool.bytes, 0) + first.tools.length + 1).toBe(
      first.toolsArrayBytes,
    );
  });

  it('列出的工具跟綁在模型上的是同一批', async () => {
    const { probe, boundTools } = await probeShipped();
    expect(probe.first!.tools).toHaveLength(boundTools.length);
    expect(probe.first!.tools.length).toBeGreaterThan(10);
  });

  it('印得出來，含總量與比例', async () => {
    const text = formatComposition(await measureShippedComposition());
    expect(text).toContain('常駐總量');
    expect(text).toContain('read_file');
    expect(text).toContain('system-prompt-prefix');
    expect(text).toContain('（未標來源）');
  });
});

describe('對帳會紅（突變）', () => {
  async function shipped(): Promise<CompositionProbeResult> {
    return (await probeShipped()).probe.first!;
  }

  it('對得上時沒有問題', async () => {
    expect(verifyComposition(await shipped())).toEqual([]);
  });

  it('漏列一支工具：加總核對紅', async () => {
    const first = await shipped();
    const problems = verifyComposition({ ...first, tools: first.tools.slice(1) });
    expect(problems.some((line) => line.includes('工具 schema'))).toBe(true);
    expect(() => buildComposition({ ...first, tools: first.tools.slice(1) })).toThrow(
      '組成表對不上',
    );
  });

  it('少算一塊系統提示詞：加總核對紅', async () => {
    const first = await shipped();
    const problems = verifyComposition({ ...first, rows: first.rows.slice(1) });
    expect(problems.some((line) => line.includes('系統提示詞'))).toBe(true);
  });

  it('某個注入源在請求裡找不到塊：核對紅', async () => {
    const first = await shipped();
    const problems = verifyComposition(first, [{ id: 'ghost', bytes: 999 }]);
    expect(problems.some((line) => line.includes('ghost'))).toBe(true);
  });
});
