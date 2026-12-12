import { describe, expect, it } from 'vitest';

import {
  beginAttemptReport,
  collectModelStream,
  isModelPort,
  runWithAttemptReports,
  runWithStreamFailureSink,
  streamFailureReporter,
} from './index.js';
import type { AttemptUsage, ModelStreamChunk, StreamFailure } from './index.js';

async function* chunksOf(...chunks: ModelStreamChunk[]): AsyncGenerator<ModelStreamChunk> {
  yield* chunks;
  await Promise.resolve();
}

describe('collectModelStream', () => {
  it('文字與工具呼叫組成一則訊息，交出原始的 finish_reason 與用量', async () => {
    const collected = await collectModelStream(
      chunksOf(
        { id: 'r', choices: [{ index: 0, delta: { role: 'assistant', content: '你' } }] },
        { id: 'r', choices: [{ index: 0, delta: { content: '好' } }] },
        {
          id: 'r',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'c1',
                    type: 'function',
                    function: { name: 'echo', arguments: '{"message":"x"}' },
                  },
                ],
              },
              finish_reason: 'length',
            },
          ],
        },
        {
          id: 'r',
          choices: [],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        },
      ),
    );
    expect(collected.message.text).toBe('你好');
    expect(collected.message.tool_calls?.map((call) => [call.name, call.args])).toEqual([
      ['echo', { message: 'x' }],
    ]);
    expect(collected.finishReason).toBe('length');
    expect(collected.usage?.total_tokens).toBe(5);
  });

  it('沒有任何 chunk 就拋，同今天的聚合路徑', async () => {
    await expect(collectModelStream(chunksOf())).rejects.toThrow(
      'Received empty response from chat model call.',
    );
  });

  it('中止訊號舉起來就拋', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      collectModelStream(chunksOf({ choices: [{ index: 0, delta: { content: '好' } }] }), {
        signal: controller.signal,
      }),
    ).rejects.toThrow();
  });
});

describe('環境通道', () => {
  it('範圍外兩條都是空操作', () => {
    expect(beginAttemptReport()).toBeUndefined();
    expect(() => streamFailureReporter()({ code: 'SERVER' })).not.toThrow();
  });

  it('範圍裡 beginAttemptReport 開的格，由開範圍的一側接住；每次請求各開一格', () => {
    const cells: AttemptUsage[][] = [];
    runWithAttemptReports(
      () => {
        const cell: AttemptUsage[] = [];
        cells.push(cell);
        return (usage) => cell.push(usage);
      },
      () => {
        const usage = { inputTokens: 1, outputTokens: 2, totalTokens: 3 };
        beginAttemptReport()?.(usage);
        beginAttemptReport()?.(usage);
      },
    );
    expect(cells.map((cell) => cell.length)).toEqual([1, 1]);
  });

  it('範圍裡 streamFailureReporter 交回開範圍的一側給的 sink，離開範圍後拿到的是空操作', () => {
    const seen: StreamFailure[] = [];
    let report: ((failure: StreamFailure) => void) | undefined;
    runWithStreamFailureSink(
      (failure) => seen.push(failure),
      () => {
        report = streamFailureReporter();
      },
    );
    report?.({ code: 'TIMEOUT' });
    streamFailureReporter()({ code: 'SERVER' });
    expect(seen).toEqual([{ code: 'TIMEOUT' }]);
  });

  it('兩條互相巢狀不蓋掉對方；同一條巢狀時內層的算，離開內層回到外層的', () => {
    const seen: string[] = [];
    const usage = { inputTokens: 1, outputTokens: 2, totalTokens: 3 };
    const begin = (name: string) => () => () => seen.push(`${name} 用量`);
    const sink = (name: string) => () => seen.push(`${name} 失敗`);
    runWithStreamFailureSink(sink('外'), () =>
      runWithAttemptReports(begin('外'), () => {
        streamFailureReporter()({ code: 'SERVER' });
        runWithStreamFailureSink(sink('內'), () => {
          beginAttemptReport()?.(usage);
          streamFailureReporter()({ code: 'SERVER' });
        });
        streamFailureReporter()({ code: 'SERVER' });
      }),
    );
    expect(seen).toEqual(['外 失敗', '外 用量', '內 失敗', '外 失敗']);
  });
});

describe('isModelPort', () => {
  it('三個成員都有才算', () => {
    const port = {
      streamChunks: () => chunksOf(),
      describeModel: () => ({}),
      previewParams: () => ({}),
    };
    expect(isModelPort(port)).toBe(true);
    expect(isModelPort({ streamChunks: port.streamChunks })).toBe(false);
    expect(isModelPort(null)).toBe(false);
  });
});
