import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * 行程內跑進入點，端點換成假的 `fetch`：看的是旗標有沒有接到送出去的請求上。
 */
async function runCli(argv: readonly string[]) {
  const maxTokens: unknown[] = [];
  /** 每個探針請求裡，`<index>` 後的第一個字元。 */
  const indexHeads: string[] = [];
  vi.stubEnv('NVIDIA_API_KEY', 'fake-key');
  vi.stubGlobal('fetch', async (_input: unknown, init: { body: string }) => {
    const body = JSON.parse(init.body) as {
      max_tokens?: number;
      max_completion_tokens?: number;
      messages: { content?: unknown }[];
    };
    const limit = body.max_completion_tokens ?? body.max_tokens;
    maxTokens.push(limit);
    if (limit === 1) {
      for (const { content } of body.messages) {
        const head = typeof content === 'string' ? content.split('<index>\n')[1]?.[0] : undefined;
        if (head !== undefined) indexHeads.push(head);
      }
    }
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
  return { maxTokens, indexHeads, output: lines.join('\n') };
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

  it('--probe --samples 2：兩輪的對照字元不重複', async () => {
    const { indexHeads } = await runCli(['--probe', '--samples', '2']);

    // 實驗組開頭是指標原本的 `[`，其餘是對照組換上去的字元。
    const marks = indexHeads.filter((head) => head !== '[');
    expect(indexHeads).toHaveLength(12);
    expect(marks).toHaveLength(6);
    expect(new Set(marks).size).toBe(6);
  }, 60_000);

  it('不帶旗標：50 個請求，沒有一個壓輸出上限，印得分報表', async () => {
    const { maxTokens, output } = await runCli([]);

    expect(maxTokens).toHaveLength(50);
    expect(maxTokens).not.toContain(1);
    expect(output).toContain('摘要裡有');
    expect(output).not.toContain('前綴快取探針');
  }, 60_000);
});
