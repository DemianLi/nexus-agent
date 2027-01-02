/**
 * 起出貨 serve 的那支工具自己：不必真的起 serve 就驗得到的部分。起錯行程模式的在 `per-thread.integration.shipped-serve.test.ts`。
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { checkFrame, frameViolations } from './channel-frame-check.fixture.js';
import { listenHttp } from './fake-openai.testkit.js';
import { PLUGIN_SNAPSHOT_FILE_NAME } from './plugin-snapshot.js';
import {
  bothWarned,
  describeShipped,
  framesChecked,
  snapshotAfter,
  startShippedServe,
  watchFrames,
  wholeMessage,
} from './shipped-serve.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('startShippedServe', () => {
  it('沒設監督行程的路徑：直接拋，不退回行程內', async () => {
    vi.stubEnv('NEXUS_SUPERVISOR_BIN', undefined);
    await expect(startShippedServe({ argv: ['--port', '0'] })).rejects.toThrow(
      'NEXUS_SUPERVISOR_BIN',
    );
  });

  it('給了行程內的鉤子：拋，說是哪一個', async () => {
    vi.stubEnv('NEXUS_SUPERVISOR_BIN', '/nonexistent/nexus-supervisor');
    await expect(
      startShippedServe({ argv: ['--port', '0'], workspaceRootOf: () => undefined }),
    ).rejects.toThrow('workspaceRootOf');
  });
});

describe('在 beforeAll 裡起', () => {
  let message = '';
  beforeAll(async () => {
    vi.stubEnv('NEXUS_SUPERVISOR_BIN', undefined);
    await startShippedServe({ argv: [] }).catch((error: unknown) => (message = String(error)));
  });

  it('拋的是起不來的原因，不是「不在測試裡」', () => {
    expect(message).toContain('NEXUS_SUPERVISOR_BIN');
  });
});

describe('bothWarned', () => {
  it('只印一次：等到時限就拋，講印了幾次', async () => {
    await expect(bothWarned(['掉了 a', '別的'], /掉了/u, 100)).rejects.toThrow('印了 1 次，要兩次');
  });

  it('第二行晚到：等得到', async () => {
    const lines = ['掉了 a'];
    setTimeout(() => lines.push('掉了 a'), 20);
    await bothWarned(lines, /掉了/u, 5_000);
  });
});

describe('wholeMessage', () => {
  it('下一行有縮排：一起交出來，到頂格的那一行為止', () => {
    expect(wholeMessage(['前', '錯了：', '  原因', '    細節', '別的', '  別的底下'], 1)).toBe(
      '錯了：\n  原因\n    細節',
    );
  });

  it('下一行頂格：只有它自己', () => {
    expect(wholeMessage(['錯了', '別的', '  別的底下'], 0)).toBe('錯了');
  });

  it('後面都是縮排、沒有別的行：交到最後；它就是最後一行：只有它自己', () => {
    expect(wholeMessage(['錯了：', '  原因', '  細節'], 0)).toBe('錯了：\n  原因\n  細節');
    expect(wholeMessage(['錯了'], 0)).toBe('錯了');
  });
});

describe('snapshotAfter', () => {
  const { tempDir } = useTempDirs();
  /** 一份快照：一列沒有 `live`，一列的每個版本各綁著這幾條對話。 */
  const snapshot = (...versions: readonly string[][]): string =>
    JSON.stringify({
      rows: [{ id: 'x' }, { id: 'echo', live: versions.map((threads) => ({ threads })) }],
    });

  it('只列出別條對話：繼續等，等到列出這一條的那一份', async () => {
    const home = tempDir('nexus-snapshot-after-');
    const path = join(home, PLUGIN_SNAPSHOT_FILE_NAME);
    writeFileSync(path, snapshot(['a']));
    setTimeout(() => writeFileSync(path, snapshot(['a', 'b'])), 100);
    expect(JSON.stringify(await snapshotAfter(home, 'b'))).toBe(snapshot(['a', 'b']));
  });

  it('兩個版本只有一個列到這條：放行', async () => {
    const home = tempDir('nexus-snapshot-after-');
    writeFileSync(join(home, PLUGIN_SNAPSHOT_FILE_NAME), snapshot(['a'], ['b']));
    expect(JSON.stringify(await snapshotAfter(home, 'b'))).toBe(snapshot(['a'], ['b']));
  }, 2_000);
});

describe('describeShipped', () => {
  it('不是 CI 會挑的檔名：拋', () => {
    expect(() => describeShipped('x', () => undefined)).toThrow('per-thread.integration');
  });
});

describe('checkFrame', () => {
  const frame = (method: string) => ({
    type: 'event',
    method,
    params: { namespace: [], timestamp: 1, data: { nope: true } },
  });

  it.each(['messages', 'tools', 'lifecycle', 'input.requested', 'custom'])(
    '%s 的形狀不對：記下來',
    (method) => {
      checkFrame('x', frame(method));
      expect(frameViolations.splice(0)).toHaveLength(1);
    },
  );

  it('全域下行包著的那一顆也看', () => {
    checkFrame('x', { type: 'input-requested', event: frame('input.requested') });
    expect(frameViolations.splice(0)).toHaveLength(1);
  });

  it('不是這幾種的略過', () => {
    const others = [
      null,
      undefined,
      'text',
      { ...frame('messages'), type: 'x' },
      frame('process/down'),
    ];
    for (const other of others) checkFrame('x', other);
    expect(frameViolations).toEqual([]);
  });
});

describe('watchFrames：收到的下行框照宣告驗', () => {
  const GOOD = {
    type: 'event',
    method: 'lifecycle',
    params: { namespace: [], data: { event: 'started', graph_name: 'root' }, timestamp: 1 },
  };
  const BAD = { ...GOOD, params: { ...GOOD.params, data: { event: '沒有這一種' } } };
  const sse = (...frames: unknown[]): string =>
    frames.map((frame) => `event: x\ndata: ${JSON.stringify(frame)}\n\n`).join('');

  /** 一台只回這份內容的假 serve；`pieces` 一段一段送，客戶端收到上一段才送下一段。 */
  async function served<T>(
    type: string,
    pieces: readonly string[],
    use: (url: string, read: () => Promise<string>) => Promise<T>,
  ): Promise<T> {
    let received: () => void = () => undefined;
    const server = await listenHttp(async (_request, response) => {
      response.writeHead(200, { 'content-type': type });
      for (const piece of pieces.slice(0, -1)) {
        const arrived = new Promise<void>((resolve) => (received = resolve));
        response.write(piece);
        await arrived;
      }
      response.end(pieces.at(-1));
    });
    const read = async (): Promise<string> => {
      const response = await fetch(`${server.origin}/stream`);
      const decoder = new TextDecoder();
      let text = '';
      for await (const chunk of response.body!) {
        text += decoder.decode(chunk as Uint8Array, { stream: true });
        received();
      }
      return text;
    };
    try {
      return await use(server.origin, read);
    } finally {
      await server.close({ closeAllConnections: true });
    }
  }

  it('SSE 裡不合宣告的那一顆記下來，合的不記；內容原樣交給下游', async () => {
    const body = `: connected\n\n${sse(GOOD, BAD)}`;
    // 切在一顆的中間：到齊了才驗。
    const pieces = [body.slice(0, body.length - 30), body.slice(body.length - 30)];
    await served('text/event-stream', pieces, async (url, read) => {
      const before = framesChecked();
      watchFrames(url);
      expect(await read()).toBe(body);
      expect(framesChecked() - before).toBe(2);
    });
    const found = frameViolations.splice(0);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('沒有這一種');
  });

  it('歷史那一頁裡的也驗', async () => {
    const page = JSON.stringify({ result: { events: [GOOD, BAD] } });
    await served('application/json; charset=utf-8', [page], async (url, read) => {
      watchFrames(url);
      expect(await read()).toBe(page);
    });
    expect(frameViolations.splice(0)).toHaveLength(1);
  });

  it('JSON 是 null：沒有框可驗，原樣交回', async () => {
    await served('application/json', ['null'], async (url, read) => {
      watchFrames(url);
      expect(await read()).toBe('null');
    });
    expect(frameViolations).toEqual([]);
  });

  it('不是 SSE 也不是 JSON 的：原樣交回', async () => {
    await served('text/plain', ['不是 JSON'], async (url, read) => {
      watchFrames(url);
      expect(await read()).toBe('不是 JSON');
    });
  });

  it('沒登記的 origin 不驗', async () => {
    await served('text/event-stream', [sse(BAD)], (_url, read) => read());
    expect(frameViolations).toEqual([]);
  });

  // 這條要紅在 `channel-frame-tap.setup.ts` 的收尾，不是紅在自己：自己出錯就清掉紀錄、當它綠，`it.fails` 會因此紅。
  it.fails('收到不合宣告的框而沒人處理：那條測試紅', async () => {
    const received = served('text/event-stream', [sse(BAD)], async (url, read) => {
      watchFrames(url);
      await read();
    });
    await received.catch(() => void frameViolations.splice(0));
  });
});
