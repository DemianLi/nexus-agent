import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { createWireClient } from '@nexus/wire';
import type { WireClient } from '@nexus/wire';

import { Composition, until } from './kernel-composition-testkit.js';
import { kernelTreeDocument } from './kernel-tree.js';
import type { ScriptedTurn } from './scripted-model.js';
import { scriptedPatchText } from './scripted-serve.js';
import {
  decodeConversationReport,
  encodeConversationCommand,
  frame,
  PROTOCOL_VERSION,
  takeFrames,
} from './supervisor-protocol.js';

const ENTRY = fileURLToPath(new URL('./conversation-process.ts', import.meta.url));
const TSX = import.meta.resolve('tsx');
const SOURCE_PATHS =
  process.env.TSX_TSCONFIG_PATH === undefined
    ? {}
    : { TSX_TSCONFIG_PATH: process.env.TSX_TSCONFIG_PATH };

function socketFetch(socketPath: string): typeof globalThis.fetch {
  return async (input, init) => {
    const outgoing = new Request(input, init);
    const body = outgoing.body === null ? undefined : Buffer.from(await outgoing.arrayBuffer());
    const url = new URL(outgoing.url);
    return new Promise<Response>((resolve, reject) => {
      const req = request(
        {
          socketPath,
          method: outgoing.method,
          path: `${url.pathname}${url.search}`,
          headers: Object.fromEntries(outgoing.headers),
        },
        (res) => {
          const headers = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            if (value !== undefined)
              headers.set(name, Array.isArray(value) ? value.join(', ') : value);
          }
          const status = res.statusCode ?? 0;
          const stream = status === 204 || status === 304 ? null : Readable.toWeb(res);
          resolve(new Response(stream as globalThis.ReadableStream | null, { status, headers }));
        },
      );
      req.on('error', reject);
      outgoing.signal.addEventListener('abort', () => req.destroy(new Error('aborted')));
      req.end(body);
    });
  };
}

export interface PairedOptions {
  readonly turns: readonly ScriptedTurn[];
  /** 接在腳本 patch 後面的列（YAML 文字）。 */
  readonly extraRows?: string;
  /** 加在對話行程後面的 serve 旗標。 */
  readonly serveArgs?: readonly string[];
  readonly compositionLogRoot?: 'same-as-leaf' | 'different-from-leaf';
  readonly approvalLedger?: boolean;
  /** 加在對話行程環境裡的變數（例如 `--live` 要的金鑰）。 */
  readonly env?: Readonly<Record<string, string>>;
}

export interface Paired {
  readonly thread: string;
  readonly client: WireClient;
  /** 打葉子的 HTTP socket：wire client 沒有包的那幾條路由用它。 */
  readonly fetch: typeof globalThis.fetch;
  readonly composition: Composition;
  /** 對話行程（葉子）的 harness home。 */
  readonly home: string;
  /** 對話行程的 cwd。 */
  readonly dir: string;
  leafLog(): string;
  compositionLog(): string;
  close(): Promise<void>;
}

/**
 * 真的組合行程加真的對話行程（`--pair-socket --kernel`），中間沒有監督行程：測試自己扮監督行程那一側（`hello`、`leaf`、`bind`）。
 * 前台的那一段（登入、轉送）不在這裡，wire client 直接連對話行程的 socket；內核、橋、葉子薄層、樹與插件都是真的。
 */
export async function startPaired(options: PairedOptions): Promise<Paired> {
  const thread = 'paired-thread';
  const dir = await mkdtemp(join(tmpdir(), 'nkp-'));
  const logRoot = join(dir, 'logs');
  const composition = await Composition.start(kernelTreeDocument(), {
    externalLeaf: true,
    ...(options.compositionLogRoot !== undefined && {
      sessionLogRoot:
        options.compositionLogRoot === 'same-as-leaf' ? logRoot : join(dir, 'elsewhere'),
    }),
    ...(options.approvalLedger === true && { approvalLedger: true }),
  });
  const home = join(dir, 'home', 'harness-home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  const patch = join(dir, 'script.patch.yml');
  await writeFile(patch, scriptedPatchText(options.turns, options.extraRows ?? ''), 'utf8');
  const child: ChildProcess = spawn(
    process.execPath,
    [
      '--import',
      TSX,
      ENTRY,
      '--socket',
      composition.leafSocket,
      '--pair-socket',
      composition.pairSocket,
      '--kernel',
      ...(options.compositionLogRoot === undefined
        ? []
        : ['--composition-session-log', '--session-log', logRoot]),
      '--patch',
      patch,
      ...(options.serveArgs ?? []),
    ],
    {
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: join(dir, 'home'),
        NEXUS_AGENT_HOME: home,
        ...SOURCE_PATHS,
        ...options.env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const reports: string[] = [];
  let pending: Buffer = Buffer.alloc(0);
  child.stdout?.on('data', (chunk: Buffer) => {
    const taken = takeFrames(Buffer.concat([pending, chunk]));
    pending = taken.rest;
    for (const payload of taken.frames) reports.push(decodeConversationReport(payload).type);
  });
  child.stdin?.write(
    frame(
      encodeConversationCommand({
        type: 'hello',
        version: PROTOCOL_VERSION,
        token: '00112233445566778899aabbccddeeff',
        modelRequests: 0,
      }),
    ),
  );
  const diagnose = (): string => `${composition.log()}\n--- 葉子 ---\n${stderr}`;
  try {
    await until('葉子送 ready', () => reports.includes('ready'), diagnose);
    composition.announceLeaf(child.pid);
    await until('組合行程送 ready', () => composition.reports.includes('ready'), diagnose);
    composition.bind(thread);
    await until('組合行程送 bound', () => composition.reports.includes('bound'), diagnose);
  } catch (error) {
    child.kill('SIGKILL');
    await composition.stop();
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return {
    thread,
    client: createWireClient({
      baseUrl: 'http://localhost',
      fetch: socketFetch(composition.leafSocket),
    }),
    fetch: socketFetch(composition.leafSocket),
    composition,
    home,
    dir,
    leafLog: () => stderr,
    compositionLog: () => composition.log(),
    close: async () => {
      child.stdin?.end();
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else {
          const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        }
      });
      await composition.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
