/**
 * 工具動手前，`tool/call` 要先落盤：組合行程在那之前死掉，工具本體就不跑，續接也不補跑。
 *
 * 組合行程是真的，這個測試行程當它的葉子。副作用是 `write_file` 寫出的檔，從磁碟找。
 *
 * @module
 */

import { readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { createWireClient } from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';

import { createSessionLogLink, type SessionLogLink } from './composition-session-store.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { BIN, Composition, joinAsLeaf, pause, until } from './kernel-composition-testkit.js';
import { kernelTreeDocument } from './kernel-tree.js';
import type { ScriptedTurn } from './scripted-model.js';
import { scriptedPatchText } from './scripted-serve.js';
import { runServe } from './serve-run.js';
import { OWNER_PRINCIPAL } from './wire-principal.js';

const THREAD = 'durable-thread';
const CALL_ID = 'call-write';
const FILE = 'side-effect.txt';
const WRITE_TURNS: readonly ScriptedTurn[] = [
  {
    content: '寫檔。',
    toolCalls: [
      { name: 'write_file', id: CALL_ID, args: { file_path: `/${FILE}`, content: '寫了' } },
    ],
  },
  { content: '收工。' },
];
/** 凍住之後看多久：沒有等落盤的寫法，本體在這段時間裡早就跑完了。 */
const FROZEN_WATCH_MS = 1_000;

const closing: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
}, 60_000);

function socketFetch(socketPath: string): typeof globalThis.fetch {
  return async (input, init) => {
    const sent = new Request(input, init);
    const body = await sent.text();
    const { pathname, search } = new URL(sent.url);
    return new Promise((resolve, reject) => {
      const outgoing = request(
        {
          socketPath,
          path: `${pathname}${search}`,
          method: sent.method,
          headers: Object.fromEntries(sent.headers),
        },
        (incoming) => {
          const chunks: Buffer[] = [];
          incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
          incoming.on('end', () =>
            resolve(
              new Response(chunks.length === 0 ? null : Buffer.concat(chunks), {
                status: incoming.statusCode ?? 500,
              }),
            ),
          );
        },
      );
      outgoing.on('error', reject);
      outgoing.end(body);
    });
  };
}

interface Places {
  readonly root: string;
  readonly home: string;
  readonly logs: string;
  readonly workspace: string;
}

async function places(): Promise<Places> {
  const root = await mkdtemp(join(tmpdir(), 'ntd-'));
  closing.push(() => rm(root, { recursive: true, force: true }));
  const at = {
    root,
    home: join(root, 'home'),
    logs: join(root, 'logs'),
    workspace: join(root, 'w'),
  };
  await mkdir(at.home, { mode: 0o700 });
  await mkdir(at.workspace);
  return at;
}

interface LoggedEvent {
  readonly type: string;
  readonly data?: { readonly callId?: string; readonly error?: { readonly code?: string } };
}

/** 從磁碟讀這條對話的日誌。 */
async function logged(logs: string): Promise<readonly LoggedEvent[]> {
  const names = await readdir(logs, { recursive: true }).catch(() => []);
  const texts = await Promise.all(
    names
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => readFile(join(logs, name), 'utf8')),
  );
  return texts
    .join('')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as LoggedEvent);
}

/** 這一輪寫出來的檔。落在這條對話的私有根，位置由 serve 配，所以整個暫存目錄都找。 */
const written = (at: Places): readonly string[] =>
  readdirSync(at.root, { recursive: true, encoding: 'utf8' }).filter(
    (name) => basename(name) === FILE,
  );

const ofCall = (events: readonly LoggedEvent[], type: string): readonly LoggedEvent[] =>
  events.filter((event) => event.type === type && event.data?.callId === CALL_ID);

/** 起一對：真的組合行程，加這個行程裡的對話 serve。日誌寫入先經 `tap` 再上橋。 */
async function startPair(
  at: Places,
  loop: string,
  turns: readonly ScriptedTurn[],
  tap: (link: SessionLogLink, composition: Composition) => SessionLogLink = (link) => link,
) {
  const composition = await Composition.start(kernelTreeDocument(), {
    externalLeaf: true,
    sessionLogRoot: at.logs,
  });
  closing.push(() => composition.stop());
  const client = await joinAsLeaf(composition);
  closing.push(async () => client.close());
  const link = createSessionLogLink();
  link.connect(client);

  const run = await mkdtemp(join(at.root, 'r-'));
  const patch = join(run, 'p.yml');
  await writeFile(patch, scriptedPatchText(turns));
  const socketPath = join(run, 'c.sock');
  let ended = 0;
  const serveLog: string[] = [];
  const running = await runServe({
    argv: [
      ...['--session-log', at.logs, '--workspace', at.workspace],
      ...['--patch', patch, '--agent-loop', loop],
    ],
    cwd: at.root,
    log: (line) => serveLog.push(line),
    env: { [HARNESS_HOME_ENV]: at.home },
    conversation: {
      socketPath,
      auth: { authenticate: () => OWNER_PRINCIPAL },
      boundThread: () => THREAD,
      onTurn: (_thread, phase) => {
        if (phase === 'end') ended += 1;
      },
      sessionLog: tap(link, composition),
    },
  });
  let closed: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closed ??= running?.close({ drain: false }) ?? Promise.resolve());
  closing.push(() => close().catch(() => undefined));
  // 收尾先殺組合行程：斷言紅在凍住的時候，serve 的收尾才不會等一個不會回的落盤。
  closing.push(() => composition.kill());
  await running?.conversationHandler?.open(THREAD);
  return {
    composition,
    diagnose: () => `${serveLog.join('\n')}\n--- 組合行程 ---\n${composition.log()}`,
    ended: () => ended,
    close,
    async say(text: string): Promise<void> {
      const started = await createWireClient({
        baseUrl: 'http://localhost',
        fetch: socketFetch(socketPath),
      }).runStart(THREAD, text);
      expect(started.type).toBe('success');
    },
  };
}

type Cut = '還沒送到' | '已經落盤';

/**
 * 帶著那顆 `tool/call` 的 `log_append` 一到就凍住組合行程。`已經落盤`：先等它寫完那一行才凍。
 * 兩個切點之後的 `log_flush` 都不會有回覆。
 */
function freezeAtToolCall(cut: Cut) {
  const seen = { frozen: false, flushSent: false, flushReplied: false };
  const tap = (link: SessionLogLink, composition: Composition): SessionLogLink => ({
    async send(method, payload) {
      const { lines } = payload as { readonly lines?: string };
      const carries =
        method === 'log_append' &&
        lines?.includes('"tool/call"') === true &&
        lines.includes(CALL_ID);
      if (carries && cut === '還沒送到') {
        composition.freeze();
        seen.frozen = true;
      }
      const flushing = method === 'log_flush' && seen.frozen;
      const sent = await link.send(method, payload);
      if (flushing) {
        seen.flushSent = true;
        sent.reply.then(
          () => (seen.flushReplied = true),
          () => undefined,
        );
      }
      if (carries && cut === '已經落盤') {
        await sent.reply;
        composition.freeze();
        seen.frozen = true;
      }
      return sent;
    },
  });
  return { seen, tap };
}

describe.skipIf(BIN === undefined)('tool/call 落盤之前工具不動手（#4314）', () => {
  it.each([
    { loop: 'langgraph', cut: '還沒送到' },
    { loop: 'langgraph', cut: '已經落盤' },
    { loop: 'native', cut: '還沒送到' },
    { loop: 'native', cut: '已經落盤' },
  ] as const)(
    '$loop，那一行$cut就殺掉組合行程：檔案沒寫，續接後也沒寫',
    async ({ loop, cut }) => {
      const at = await places();
      const { seen, tap } = freezeAtToolCall(cut);
      const first = await startPair(at, loop, WRITE_TURNS, tap);
      await first.say('寫一個檔');

      await until(
        '凍住後送出 log_flush，或工具先動手',
        () => seen.flushSent || written(at).length > 0,
        first.diagnose,
      );
      await pause(FROZEN_WATCH_MS);
      expect(written(at), '凍住時').toEqual([]);
      expect(seen).toEqual({ frozen: true, flushSent: true, flushReplied: false });
      expect(first.ended(), '這一輪還停在等落盤').toBe(0);

      await first.composition.kill();
      await until('那一輪收尾', () => first.ended() > 0, first.diagnose);
      expect(written(at), '殺掉之後').toEqual([]);
      await first.close().catch(() => undefined);
      expect(ofCall(await logged(at.logs), 'tool/call')).toHaveLength(cut === '已經落盤' ? 1 : 0);
      expect(ofCall(await logged(at.logs), 'tool/result')).toHaveLength(0);

      const second = await startPair(at, loop, [{ content: '接著講。' }]);
      await second.say('繼續');
      await until('續接那一輪收尾', () => second.ended() > 0, second.diagnose);
      await second.close();
      expect(written(at), '續接之後').toEqual([]);
      const after = await logged(at.logs);
      expect(JSON.stringify(after)).toContain('接著講。');
      expect(ofCall(after, 'tool/call')).toHaveLength(cut === '已經落盤' ? 1 : 0);
      expect(ofCall(after, 'tool/result').map((event) => event.data?.error?.code)).toEqual(
        cut === '已經落盤' ? ['TOOL_OUTCOME_UNKNOWN'] : [],
      );
    },
    120_000,
  );

  it.each(['langgraph', 'native'])(
    '對照：%s 沒凍住時同一輪寫得出檔案',
    async (loop) => {
      const at = await places();
      const pair = await startPair(at, loop, WRITE_TURNS);
      await pair.say('寫一個檔');
      await until('那一輪收尾', () => pair.ended() > 0, pair.diagnose);
      await pair.close();
      expect(written(at)).toHaveLength(1);
      expect(await readFile(join(at.root, written(at)[0] ?? ''), 'utf8')).toBe('寫了');
    },
    120_000,
  );
});
