import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PairClient } from '@nexus/host-bridge';

import {
  decodeConversationReport,
  encodeConversationCommand,
  frame,
  PROTOCOL_VERSION,
  takeFrames,
} from './supervisor-protocol.js';

export const BIN = process.env.NEXUS_COMPOSITION_BIN;
export const HOOKS_BIN = process.env.NEXUS_COMPOSITION_HOOKS_BIN;
const GUARD_MS = 30_000;

export async function until(
  what: string,
  check: () => boolean,
  diagnose: () => string,
): Promise<void> {
  const deadline = Date.now() + GUARD_MS;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`等不到：${what}\n${diagnose()}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** 起好的組合行程（帶 `externalLeaf`）把這個行程認成葉子，連上橋、等它 ready。 */
export async function joinAsLeaf(composition: Composition): Promise<PairClient> {
  composition.announceLeaf(process.pid);
  const client = await PairClient.connect({
    socketPath: composition.pairSocket,
    startupDeadlineMs: 20_000,
    register: { tools: [], hooks: [] },
    // 帶 `--tree` 的組合行程先叫 `begin`，葉子要原樣帶回。
    methods: { begin: async (payload) => payload },
  });
  await until(
    '組合行程送 ready',
    () => composition.reports.includes('ready'),
    () => composition.log(),
  );
  return client;
}

export class Composition {
  readonly stderr: string[] = [];
  readonly reports: string[] = [];
  readonly dir: string;
  readonly pairSocket: string;
  #child: ChildProcessWithoutNullStreams;
  #leafListener: Server;
  #exit: Promise<number | null>;
  exited = false;

  private constructor(dir: string, child: ChildProcessWithoutNullStreams, leafListener: Server) {
    this.dir = dir;
    this.pairSocket = join(dir, 'pair.sock');
    this.#child = child;
    this.#leafListener = leafListener;
    let buffer: Buffer = Buffer.alloc(0);
    child.stdout.on('data', (chunk: Buffer) => {
      const taken = takeFrames(Buffer.concat([buffer, chunk]));
      buffer = taken.rest;
      for (const payload of taken.frames) {
        this.reports.push(decodeConversationReport(payload).type);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => this.stderr.push(chunk.toString('utf8')));
    this.#exit = new Promise((resolve) =>
      child.on('exit', (code) => {
        this.exited = true;
        resolve(code);
      }),
    );
  }

  /** `externalLeaf` 時不 listen {@link leafSocket}、也不送 `leaf`：由呼叫端起葉子、自己 {@link announceLeaf}。 */
  static async start(
    tree: unknown,
    options: {
      readonly externalLeaf?: boolean;
      readonly sessionLogRoot?: string;
      readonly approvalLedger?: boolean;
      readonly bin?: string;
      readonly env?: Readonly<Record<string, string>>;
    } = {},
  ): Promise<Composition> {
    const bin = options.bin ?? BIN;
    if (bin === undefined) throw new Error('NEXUS_COMPOSITION_BIN 沒設');
    const dir = await mkdtemp(join(tmpdir(), 'nkl-'));
    const treeFile = join(dir, 'tree.json');
    await writeFile(treeFile, JSON.stringify(tree));
    const leafListener = createServer((socket) => socket.on('error', () => undefined));
    if (options.externalLeaf !== true) {
      await new Promise<void>((resolve) => leafListener.listen(join(dir, 'leaf.sock'), resolve));
    }
    const child = spawn(
      bin,
      [
        '--socket',
        join(dir, 'front.sock'),
        '--pair-socket',
        join(dir, 'pair.sock'),
        '--leaf-socket',
        join(dir, 'leaf.sock'),
        '--tree',
        treeFile,
        ...(options.sessionLogRoot === undefined
          ? []
          : ['--session-log-root', options.sessionLogRoot]),
        ...(options.approvalLedger === true ? ['--approval-ledger'] : []),
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...options.env } },
    );
    const composition = new Composition(dir, child, leafListener);
    composition.#send({
      type: 'hello',
      version: PROTOCOL_VERSION,
      token: 'token',
      modelRequests: 0,
    });
    await until(
      '組合行程的 hello',
      () => composition.reports.includes('hello'),
      () => composition.log(),
    );
    if (options.externalLeaf !== true) composition.announceLeaf();
    return composition;
  }

  /** 葉子的 socket 路徑：組合行程把前台的連線轉到這裡。`externalLeaf` 時由葉子自己 listen。 */
  get leafSocket(): string {
    return join(this.dir, 'leaf.sock');
  }

  announceLeaf(pid: number = process.pid): void {
    this.#send({ type: 'leaf', pid });
  }

  /** 監督行程那一側的 `bind`：要等組合行程報過 `ready`。 */
  bind(threadId: string): void {
    this.#send({ type: 'bind', threadId });
  }

  async approve(interruptId: string): Promise<void> {
    const answered = (): number => this.reports.filter((type) => type === 'approved').length;
    const before = answered();
    this.#send({ type: 'approve', request: before + 1, interruptId, answer: { kind: 'approval' } });
    await until(
      '組合行程的 approved',
      () => answered() > before,
      () => this.log(),
    );
  }

  #send(command: Parameters<typeof encodeConversationCommand>[0]): void {
    this.#child.stdin.write(frame(encodeConversationCommand(command)));
  }

  log(): string {
    return this.stderr.join('');
  }

  closeStdin(): void {
    this.#child.stdin.end();
  }

  exitCode(): Promise<number | null> {
    return this.#exit;
  }

  /** 凍住（SIGSTOP）：已經在跑的寫入停在原地，之後送來的都沒有回覆，直到 {@link kill}。 */
  freeze(): void {
    this.#child.kill('SIGSTOP');
  }

  /** SIGKILL，等它真的結束。凍住的也殺得掉。 */
  async kill(): Promise<void> {
    this.#child.kill('SIGKILL');
    await this.#exit;
  }

  async stop(): Promise<void> {
    if (!this.exited) this.#child.kill('SIGKILL');
    await this.#exit;
    if (this.#leafListener.listening) {
      await new Promise<void>((resolve) => this.#leafListener.close(() => resolve()));
    }
    await rm(this.dir, { recursive: true, force: true });
  }
}
