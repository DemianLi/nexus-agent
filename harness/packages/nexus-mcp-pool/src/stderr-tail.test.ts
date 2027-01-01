import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { signalPid } from '@nexus/core/src/test-pids.fixture.js';
import { describe, expect, it } from 'vitest';
import { attemptsOn, openClient } from './connection.js';
import { serverConfig } from './server-config.fixture.js';
import { MAX_BYTES, MAX_LINES, StderrTail } from './stderr-tail.js';

const VECTORS_URL = new URL(
  '../../../native/sandbox-spawner/credentials-vectors.json',
  import.meta.url,
);

interface TailVector {
  name: string;
  values: string[];
  chunks: string[];
  eof: boolean;
  expect: string;
}

const vectors = (JSON.parse(readFileSync(VECTORS_URL, 'utf8')) as { stderrTail: TailVector[] })
  .stderrTail;

const SECRET = 'FAKE-secret-value-0001';
const ARG_SECRET = 'FAKE-arg-secret-0002';

function fed(values: string[], chunks: (string | Buffer)[]): StderrTail {
  const tail = new StderrTail(values);
  for (const chunk of chunks) tail.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return tail;
}

describe('stderr 尾段：同 Rust 宿主的樣本（credentials-vectors.json stderrTail[]）', () => {
  it('每一筆的輸出相同', () => {
    expect(vectors.length).toBeGreaterThan(0);
    for (const vector of vectors) {
      const tail = fed(vector.values, vector.chunks);
      if (vector.eof) tail.finish();
      expect(tail.text(), vector.name).toBe(vector.expect);
    }
  });
});

describe('stderr 尾段', () => {
  it('值被切在兩次讀取之間的任何位置都整個遮掉', () => {
    const bytes = Buffer.from(`token=${SECRET} done\n`);
    for (let cut = 1; cut < bytes.length; cut += 1) {
      const tail = fed([SECRET], [bytes.subarray(0, cut), bytes.subarray(cut)]);
      expect(tail.text(), `切在 ${cut}`).toBe('token=*** done');
    }
  });

  it('值的位元組被切在 UTF-8 字元中間也整個遮掉', () => {
    const value = '密碼值是一二三四五';
    const bytes = Buffer.from(`pw=${value}!\n`);
    for (let cut = 1; cut < bytes.length; cut += 1) {
      const tail = fed([value], [bytes.subarray(0, cut), bytes.subarray(cut)]);
      tail.finish();
      expect(tail.text(), `切在 ${cut}`).toBe('pw=***!');
    }
  });

  it('尾端的半個值遮掉：切在值的每一個位置，讀到 EOF 前後都一樣', () => {
    for (let seen = 1; seen <= SECRET.length; seen += 1) {
      const tail = fed([SECRET], [`x ${SECRET.slice(0, seen)}`]);
      expect(tail.text(), `${seen} 個位元組，還沒 EOF`).toBe('x ***');
      tail.finish();
      expect(tail.text(), `${seen} 個位元組，EOF 之後`).toBe('x ***');
    }
  });

  it('尾端的半個值疊在完整的值上也整段遮掉：切在哪裡、分幾次讀到都一樣', () => {
    const value = 'FAKE-tail-FAKE';
    const twice = 'x FAKE-tail-FAKE-tail-FAKE';
    for (let end = 2 + value.length; end <= twice.length; end += 1) {
      for (let cut = 0; cut < end; cut += 1) {
        const tail = fed([value], [twice.slice(0, cut), twice.slice(cut, end)]);
        expect(tail.text(), `${end} 個位元組，分在 ${cut}`).toBe('x ***');
        tail.finish();
        expect(tail.text(), `${end} 個位元組，分在 ${cut}，EOF 之後`).toBe('x ***');
      }
    }
  });

  it('遮過的值後面一次只來一個位元組，還是同一段', () => {
    const value = '密碼密碼密碼密碼';
    const more = Buffer.from('密碼密碼');
    for (let n = 0; n <= more.length; n += 1) {
      const tail = fed([value], [`pw=${value}`]);
      for (const byte of more.subarray(0, n)) {
        tail.push(Buffer.of(byte));
        tail.push(Buffer.alloc(0));
      }
      expect(tail.text(), `多 ${n} 個位元組`).toBe('pw=***');
    }
  });

  it('值被尾段上限切開也不留半截原文', () => {
    for (let pad = 0; pad < SECRET.length + 2; pad += 1) {
      const tail = fed([SECRET], [`${SECRET}${'x'.repeat(MAX_BYTES - pad)}\n`]);
      tail.finish();
      expect(tail.text()).not.toContain(SECRET.slice(SECRET.length / 2));
    }
  });

  it('只留最後二十行', () => {
    const text = Array.from({ length: 50 }, (_, n) => `line ${n}\n`).join('');
    const shown = fed([], [text]).text();
    expect(shown.split('\n')).toHaveLength(MAX_LINES);
    expect(shown.startsWith('line 30\n') && shown.endsWith('line 49')).toBe(true);
  });

  it('一直寫也不超過上限', () => {
    const tail = new StderrTail([SECRET]);
    const chunk = Buffer.from(`${SECRET} ${'y'.repeat(1000)}\n`);
    for (let i = 0; i < 10_000; i += 1) {
      tail.push(chunk);
      expect(tail.heldBytes()).toBeLessThanOrEqual(MAX_BYTES + SECRET.length);
    }
    const shown = tail.text();
    expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(MAX_BYTES);
    expect(shown).not.toContain(SECRET);
  });

  it('不合法的 UTF-8 一直寫也不超過上限', () => {
    const tail = new StderrTail([SECRET]);
    const chunk = Buffer.alloc(8 * 1024, 0x80);
    for (let i = 0; i < 200; i += 1) {
      tail.push(chunk);
      expect(tail.heldBytes()).toBeLessThanOrEqual(MAX_BYTES + SECRET.length + 3);
    }
  });

  it('stderr 一直不結束，等到上限就放手', async () => {
    const tail = new StderrTail([]);
    tail.attach(new PassThrough());
    await tail.settled(50);
  }, 2_000);

  it('日誌的形式是一行', () => {
    expect(fed([], ['a\nb\u001b[31m\n']).shown()).toBe('"a\\nb\\u001b[31m"');
    expect(new StderrTail([]).shown()).toBeUndefined();
  });
});

/** 真的 stdio MCP server（`@nexus/plugin-mcp` 的測試夾具）；腳本先寫 stderr，再 `exec` 成它，pid 不變。 */
const FIXTURE_SERVER = fileURLToPath(
  new URL('../../nexus-plugin-mcp/src/fixture-server.ts', import.meta.url),
);
const SERVE = `exec "$NODE" --import tsx "$FIXTURE"`;

/** `script` 當 `/bin/sh -c` 跑，`$1` 是 {@link ARG_SECRET}，環境裡的 `FAKE_SECRET` 是 {@link SECRET}、`ENV_PLAIN` 是沒標成憑證的長字面值。 */
function stdioConfig(
  script: string,
  extra: { env?: Record<string, string>; maxInstructionBytes?: number } = {},
): Parameters<typeof openClient>[0] {
  return serverConfig({
    serverName: 'fake',
    ...(extra.maxInstructionBytes !== undefined && {
      maxInstructionBytes: extra.maxInstructionBytes,
    }),
    connection: {
      transport: 'stdio',
      command: '/bin/sh',
      args: ['-c', script, 'sh', ARG_SECRET],
      env: {
        PATH: '/usr/bin:/bin',
        FAKE_SECRET: SECRET,
        ENV_PLAIN: 'env-plain-long-1',
        NODE: process.execPath,
        FIXTURE: FIXTURE_SERVER,
        ...extra.env,
      },
    },
  });
}

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等不到');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('openClient 的 stdio：stderr 只留遮過的尾段，寫進日誌', () => {
  it('起來就寫一行錯誤再退出：日誌帶著遮過的那一行，拋出的錯誤不帶', async () => {
    const logged: string[] = [];
    const script = `echo "fatal: cannot start env=$FAKE_SECRET plain=$ENV_PLAIN arg=$1 short=-y" >&2; exit 3`;
    const thrown = await openClient(
      stdioConfig(script),
      new Map(),
      () => {},
      undefined,
      (line) => logged.push(line),
    ).catch((error: unknown) => error as Error);
    expect(thrown).toBeInstanceOf(Error);
    const error = thrown as Error;
    expect(
      `${error.message}\n${String((error.cause as Error | undefined)?.message)}`,
    ).not.toContain('fatal');
    const line = logged.find((entry) => entry.includes('fatal'));
    expect(line, JSON.stringify(logged)).toBeDefined();
    expect(line).toContain('Failed to connect to stdio server "fake"');
    expect(line).toContain('fatal: cannot start env=*** plain=*** arg=*** short=-y');
    for (const raw of [SECRET, ARG_SECRET, 'env-plain-long-1']) expect(line).not.toContain(raw);
  });

  it('憑證寫到一半就結束：切在值的每一個位置，日誌都不留任何一段', async () => {
    await Promise.all(
      Array.from({ length: SECRET.length }, async (_, n) => {
        const logged: string[] = [];
        await openClient(
          stdioConfig(`printf 'died %.${n + 1}s' "$FAKE_SECRET" >&2; exit 3`),
          new Map(),
          () => {},
          undefined,
          (line) => logged.push(line),
        ).catch(() => undefined);
        const line = logged.find((entry) => entry.includes('died'));
        expect(line, `寫了 ${n + 1} 個位元組：${JSON.stringify(logged)}`).toContain('"died ***"');
      }),
    );
  }, 20_000);

  it('一直寫 stderr 不會卡住握手；連上之後掛掉，日誌只帶上限內、遮過的尾段', async () => {
    const logged: string[] = [];
    // 先寫 1 MiB 多（遠超過管線的 64 KiB）再當 server：沒人讀 stderr 的話寫的那一步就卡住，握手逾時。
    const script = `i=0; while [ $i -lt 20000 ]; do echo "noise $i $FAKE_SECRET $1 padding-padding-padding" >&2; i=$((i+1)); done
echo "late $FAKE_SECRET" >&2
${SERVE}`;
    const client = await openClient(
      stdioConfig(script),
      new Map(),
      () => {},
      undefined,
      (line) => logged.push(line),
    );
    const pid = (client.transport as unknown as { pid: number | null }).pid;
    expect(pid).not.toBeNull();
    signalPid(pid!, 'SIGKILL');
    await until(() => logged.some((entry) => entry.includes('的連線斷了')));
    const line = logged.find((entry) => entry.includes('的連線斷了'))!;
    expect(line).toContain('stdio server "fake"');
    expect(line).toContain('late ***');
    expect(line).not.toContain(SECRET);
    expect(line).not.toContain(ARG_SECRET);
    const shown = JSON.parse(line.split('（遮過）：')[1]!) as string;
    expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(MAX_BYTES);
    expect(shown.split('\n').length).toBeLessThanOrEqual(MAX_LINES);
    await client.close();
  }, 20_000);

  it(
    '握手之後列工具或指引上限失敗：日誌帶著遮過的尾段，拋出的錯誤不帶',
    { timeout: 20_000 },
    async () => {
      const logged: string[] = [];
      const attempts = attemptsOn(
        stdioConfig(`echo "booting $FAKE_SECRET" >&2\n${SERVE}`, {
          env: { FIXTURE_INSTRUCTIONS: 'x'.repeat(200) },
          maxInstructionBytes: 40,
        }),
        false,
        new Map(),
        undefined,
        (line) => logged.push(line),
      );
      const thrown = await attempts.first().catch((error: unknown) => error as Error);
      await attempts.close();
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain('maxInstructionBytes');
      expect((thrown as Error).message).not.toContain('booting');
      const line = logged.find((entry) => entry.includes('maxInstructionBytes'));
      expect(line, JSON.stringify(logged)).toBeDefined();
      expect(line).toContain('stderr 尾段（遮過）："booting ***"');
      expect(line).not.toContain(SECRET);
    },
  );

  it('這邊收掉的連線不記「連線斷了」', { timeout: 20_000 }, async () => {
    const logged: string[] = [];
    const client = await openClient(
      stdioConfig(`echo "hello $FAKE_SECRET" >&2\n${SERVE}`),
      new Map(),
      () => {},
      undefined,
      (line) => logged.push(line),
    );
    await client.close();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(logged).toEqual([]);
  });
});
