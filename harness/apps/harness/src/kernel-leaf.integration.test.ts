/**
 * 核心掛列、葉子薄層，對真的 `nexus-composition`（[#3444](https://github.com/DemianLi/nexus-agent/issues/3444)）：
 * 子行程起組合行程執行檔（`NEXUS_COMPOSITION_BIN`），帶真的 `--tree`；測試行程當監督行程（說 `supervisor-protocol`）並在同一個行程裡
 * 接真的 `createKernelLeaf` 與 `PluginTree`，經真的橋（`PairClient`）。內核、橋、`LeafLink` 全是真的，沒有替身。
 *
 * 三格一致性（`unload`、`missing`、過時回報）與「echo 經新路登記」都在這裡，macOS 與 Linux 都跑得了。
 * 整條 serve 加 thread 跑 echo 的在 `per-thread.integration.test.ts`（要 Linux）。
 *
 * 沒設 `NEXUS_COMPOSITION_BIN` 整支跳過；CI 的 spawner 整合步驟先建出執行檔再設它。
 */

import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PairClient } from '@nexus/host-bridge';
import { v2 as echoV2 } from '@nexus/plugin-echo';
import { afterEach, describe, expect, it } from 'vitest';

import { createKernelLeaf } from './kernel-leaf-host.js';
import type { AnyLeafPlugin, KernelLeaf, LeafReportBody } from './kernel-leaf.js';
import { kernelTreeDocument } from './kernel-tree.js';
import { PluginTree } from './plugin-tree.js';
import {
  decodeConversationReport,
  encodeConversationCommand,
  frame,
  PROTOCOL_VERSION,
  takeFrames,
} from './supervisor-protocol.js';

const BIN = process.env.NEXUS_COMPOSITION_BIN;
/** 一件一定會發生的事最多等這麼久；正常幾百毫秒，到了就是壞了。 */
const GUARD_MS = 30_000;

async function until(what: string, check: () => boolean, diagnose: () => string): Promise<void> {
  const deadline = Date.now() + GUARD_MS;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`等不到：${what}\n${diagnose()}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 組合行程那一頭：執行檔加期望樹檔，測試行程當監督行程。 */
class Composition {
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

  /** 監督行程告訴組合行程這一對裡葉子現在的 pid（每起一個新葉子都要再說一次）。 */
  announceLeaf(): void {
    this.#send({ type: 'leaf', pid: process.pid });
  }

  #send(command: Parameters<typeof encodeConversationCommand>[0]): void {
    this.#child.stdin.write(frame(encodeConversationCommand(command)));
  }

  log(): string {
    return this.stderr.join('');
  }

  /** 監督行程這一頭關了 stdin：組合行程收尾。 */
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

interface LeafOptions {
  readonly plugins?: Readonly<Record<string, AnyLeafPlugin>>;
  /** 一開始就扣著 `report`，不送出去；由 {@link Leaf.release} 放。 */
  readonly hold?: boolean;
}

/** 葉子那一頭：真的薄層加真的樹，經真的橋連組合行程。 */
class Leaf {
  readonly tree = new PluginTree();
  readonly held: LeafReportBody[] = [];
  readonly sent: LeafReportBody[] = [];
  readonly logs: string[] = [];
  holding: boolean;
  client!: PairClient;
  kernel!: KernelLeaf;

  private constructor(hold: boolean) {
    this.holding = hold;
  }

  static async join(socketPath: string, options: LeafOptions = {}): Promise<Leaf> {
    const leaf = new Leaf(options.hold === true);
    leaf.tree.hostKernelRows(['echo']);
    leaf.kernel = createKernelLeaf(
      leaf.tree,
      async (body) => {
        if (leaf.holding) {
          leaf.held.push(body);
          return;
        }
        await leaf.client.call('report', { ...body });
        leaf.sent.push(body);
      },
      (line) => leaf.logs.push(line),
      options.plugins,
    );
    leaf.client = await PairClient.connect({
      socketPath,
      startupDeadlineMs: 20_000,
      register: { tools: [], hooks: [] },
      methods: leaf.kernel.methods(),
    });
    return leaf;
  }

  tools(): readonly string[] {
    return this.tree.kernelTools('echo');
  }

  /** 把扣著的 `report` 一次送出去，之後不再扣。 */
  async release(): Promise<void> {
    this.holding = false;
    for (const body of this.held.splice(0)) {
      await this.client.call('report', { ...body });
      this.sent.push(body);
    }
  }

  /** 照原樣把一份回報送上橋（過時回報的來源）。 */
  async resend(body: LeafReportBody): Promise<void> {
    await this.client.call('report', { ...body });
  }

  close(): void {
    this.client.close();
  }
}

/** 包一層觀察的 echo：同一顆插件，量 `apply` 有沒有被叫、`signal` 有沒有 abort。 */
function observed(events: string[]): Record<string, AnyLeafPlugin> {
  return {
    echo: {
      config: echoV2.config,
      apply: (handles: never, config: never, signal: AbortSignal) => {
        events.push('apply');
        signal.addEventListener('abort', () => events.push('abort'));
        return echoV2.apply(handles, config, signal);
      },
    },
  };
}

describe.skipIf(BIN === undefined)(
  '核心掛列：真的組合行程加真的葉子薄層（#3444）',
  { timeout: 60_000 },
  () => {
    const composition: Composition[] = [];
    const leaves: Leaf[] = [];

    afterEach(async () => {
      for (const leaf of leaves.splice(0)) leaf.close();
      for (const one of composition.splice(0)) await one.stop();
    });

    async function start(tree: unknown): Promise<Composition> {
      const one = await Composition.start(tree);
      composition.push(one);
      return one;
    }

    async function join(one: Composition, options?: LeafOptions): Promise<Leaf> {
      const leaf = await Leaf.join(one.pairSocket, options);
      leaves.push(leaf);
      return leaf;
    }

    it('echo 經新路掛上：內核發 begin、apply，薄層把 echo 的工具登進樹，報 applied', async () => {
      const one = await start(kernelTreeDocument());
      const events: string[] = [];
      const leaf = await join(one, { plugins: observed(events) });

      await until(
        'echo 的工具經新路登記',
        () => leaf.tools().length === 1,
        () => `${one.log()}\n${leaf.logs.join('\n')}`,
      );
      expect(leaf.tools()).toEqual(['echo']);
      expect(events).toEqual(['apply']);
      await until(
        '葉子的 applied 被收下',
        () => leaf.sent.some((body) => body.outcome === 'applied'),
        () => one.log(),
      );
      await until(
        '內核判 echo 起來了',
        () => /echo.*Active/.test(one.log()),
        () => one.log(),
      );
      expect(one.log()).not.toMatch(/echo.*Failed/);
    });

    it('unload：監督行程關 stdin，內核對葉子發 dispose，薄層 abort signal、撤回工具、報 disposed，組合行程結束', async () => {
      const one = await start(kernelTreeDocument());
      const events: string[] = [];
      const leaf = await join(one, { plugins: observed(events) });
      await until(
        'echo 掛上',
        () => leaf.tools().length === 1,
        () => one.log(),
      );

      one.closeStdin();

      await until(
        '工具被撤回',
        () => leaf.tools().length === 0,
        () => `${one.log()}\n${leaf.logs.join('\n')}`,
      );
      expect(events).toEqual(['apply', 'abort']);
      await until(
        '葉子的 disposed 被收下',
        () => leaf.sent.some((body) => body.outcome === 'disposed'),
        () => one.log(),
      );
      expect(await one.exitCode()).toBe(0);
    });

    it('missing：內核這一側沒有 echo 依賴的 tools，那一列停在等待，葉子收不到 apply，不拋也不卡住', async () => {
      const one = await start({ ...kernelTreeDocument(), host: [] });
      const events: string[] = [];
      const leaf = await join(one, { plugins: observed(events) });

      await until(
        '葉子握手成功',
        () => /葉子握手成功/.test(one.log()),
        () => one.log(),
      );
      await pause(1_500);
      expect(events).toEqual([]);
      expect(one.log()).not.toMatch(/echo.*(Active|Failed|ApplyFailed)/);
      expect(leaf.tools()).toEqual([]);
      expect(leaf.sent).toEqual([]);
      expect(one.exited).toBe(false);
    });

    it('過時回報：舊世代送來的 failed 被內核丟掉，新世代的那一列照樣起來', async () => {
      const one = await start(kernelTreeDocument());
      const first = await join(one, { hold: true });
      await until(
        '第一個葉子收到 apply',
        () => first.held.length === 1,
        () => `${one.log()}\n${first.logs.join('\n')}`,
      );
      const old = first.held[0];
      if (old === undefined) throw new Error('沒有扣到回報');
      first.close();
      await until(
        '內核看到橋斷了、換世代',
        () => /葉子斷線，換到世代/.test(one.log()),
        () => one.log(),
      );

      one.announceLeaf();
      const second = await join(one, { hold: true });
      await until(
        '第二個葉子收到 apply',
        () => second.held.length === 1,
        () => `${one.log()}\n${second.logs.join('\n')}`,
      );
      const current = second.held[0];
      if (current === undefined) throw new Error('沒有扣到回報');
      expect(current.era).toBeGreaterThan(old.era);

      await second.resend({ ...old, outcome: 'failed', message: '舊世代的回報' });
      await second.release();

      await until(
        '內核判 echo 起來了',
        () => /echo.*Active/.test(one.log()),
        () => one.log(),
      );
      expect(one.log()).not.toMatch(/echo.*Failed/);
      expect(second.tools()).toEqual(['echo']);
    });
  },
);
