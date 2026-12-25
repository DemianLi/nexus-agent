import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * 行程內跑進入點，端點換成假的 `fetch`：看的是旗標有沒有接到送出去的請求上。
 */
async function runCli(argv: readonly string[]) {
  const maxTokens: unknown[] = [];
  vi.stubEnv('NVIDIA_API_KEY', 'fake-key');
  vi.stubGlobal('fetch', async (_input: unknown, init: { body: string }) => {
    const body = JSON.parse(init.body) as { max_tokens?: number; max_completion_tokens?: number };
    const limit = body.max_completion_tokens ?? body.max_tokens;
    maxTokens.push(limit);
    return new Response(
      JSON.stringify({
        id: 'x',
        object: 'chat.completion',
        created: 0,
        model: 'fake',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'Title: t\n- did' },
            finish_reason: limit === 1 ? 'length' : 'stop',
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 1, total_tokens: 101 },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  });
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const previous = process.argv;
  process.argv = [previous[0]!, 'summary-fidelity-cli.ts', ...argv];
  try {
    vi.resetModules();
    await import('./summary-fidelity-cli.js');
  } finally {
    process.argv = previous;
  }
  return { maxTokens, output: lines.join('\n') };
}

describe('eval:summary-fidelity 進入點（#3397）', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('--probe：quad 送 14 個請求，其中 6 個輸出上限是 1，印探針報表', async () => {
    const { maxTokens, output } = await runCli(['--probe']);

    expect(maxTokens).toHaveLength(14);
    expect(maxTokens.filter((limit) => limit === 1)).toHaveLength(6);
    expect(output).toContain('探針 3 對');
    expect(output).toContain('前綴快取探針');
    expect(output).not.toContain('摘要裡有');
  }, 60_000);

  it('不帶旗標：50 個請求，沒有一個壓輸出上限，印得分報表', async () => {
    const { maxTokens, output } = await runCli([]);

    expect(maxTokens).toHaveLength(50);
    expect(maxTokens).not.toContain(1);
    expect(output).toContain('摘要裡有');
    expect(output).not.toContain('前綴快取探針');
  }, 60_000);
});
