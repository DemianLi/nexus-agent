/**
 * 真的組合行程（`nexus-composition`）的測試台（[#3444](https://github.com/DemianLi/nexus-agent/issues/3444)、
 * [#3028](https://github.com/DemianLi/nexus-agent/issues/3028)）：起行程、握手、宣告葉子、收它的 stderr 與回報。
 * 只給測試用：葉子薄層的整合測試與新一致性套件（`kernel-conformance.ts`）共用，不各寫一份。
 *
 * @module
 */

import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  decodeConversationReport,
  encodeConversationCommand,
  frame,
  PROTOCOL_VERSION,
  takeFrames,
} from './supervisor-protocol.js';

export const BIN = process.env.NEXUS_COMPOSITION_BIN;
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

  static async start(tree: unknown): Promise<Composition> {
    if (BIN === undefined) throw new Error('NEXUS_COMPOSITION_BIN 沒設');
    const dir = await mkdtemp(join(tmpdir(), 'nkl-'));
    const treeFile = join(dir, 'tree.json');
    await writeFile(treeFile, JSON.stringify(tree));
    const leafListener = createServer((socket) => socket.on('error', () => undefined));
    await new Promise<void>((resolve) => leafListener.listen(join(dir, 'leaf.sock'), resolve));
    const child = spawn(
      BIN,
      [
        '--socket',
        join(dir, 'front.sock'),
        '--pair-socket',
        join(dir, 'pair.sock'),
        '--leaf-socket',
        join(dir, 'leaf.sock'),
        '--tree',
        treeFile,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const composition = new Composition(dir, child, leafListener);
    composition.#send({ type: 'hello', version: PROTOCOL_VERSION, token: 'token' });
    await until(
      '組合行程的 hello',
      () => composition.reports.includes('hello'),
      () => composition.log(),
    );
    composition.announceLeaf();
    return composition;
  }

  announceLeaf(): void {
    this.#send({ type: 'leaf', pid: process.pid });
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

  async stop(): Promise<void> {
    if (!this.exited) this.#child.kill('SIGKILL');
    await this.#exit;
    await new Promise<void>((resolve) => this.#leafListener.close(() => resolve()));
    await rm(this.dir, { recursive: true, force: true });
  }
}
