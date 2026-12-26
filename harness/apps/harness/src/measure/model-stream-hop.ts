import { createServer, type Server, type Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';

import { PairFrameReader, decodePairMessage, encodePairMessage, frame } from '@nexus/host-bridge';
import type { PairMessage } from '@nexus/host-bridge';

import { percentile } from './host-kill-stats.js';

export const FIRST_CHUNK_BUDGET_US = 5_000;
export const CHUNK_GAP_BUDGET_US = 1_000;

export const FAKE_CHUNK = JSON.stringify({
  type: 'text-delta',
  index: 0,
  text: '這是一段假的模型輸出，長度約等於一般串流的一塊。',
});

export interface HopRequest {
  readonly chunks: number;
  readonly intervalUs: number;
}

export async function* fakeModelStream(request: HopRequest): AsyncGenerator<string> {
  for (let i = 0; i < request.chunks; i += 1) {
    await (request.intervalUs === 0 ? nextTurn() : sleep(request.intervalUs / 1000));
    yield FAKE_CHUNK;
  }
}

type CallMessage = Extract<PairMessage, { type: 'call' }>;

export async function answerCall(
  call: CallMessage,
  send: (message: PairMessage) => void,
): Promise<void> {
  const request = call.payload as unknown as HopRequest;
  const head = { side: call.side, id: call.id } as const;
  switch (call.method) {
    case 'model_stream': {
      let seq = 0;
      for await (const payload of fakeModelStream(request)) {
        send({ type: 'chunk', ...head, seq, payload });
        seq += 1;
      }
      send({ type: 'result', ...head, ok: null });
      return;
    }
    case 'model_stream_direct': {
      const started = performance.now();
      let previous: number | undefined;
      let firstUs = 0;
      const gapsUs: number[] = [];
      for await (const _ of fakeModelStream(request)) {
        const now = performance.now();
        if (previous === undefined) firstUs = (now - started) * 1000;
        else gapsUs.push((now - previous) * 1000);
        previous = now;
      }
      send({ type: 'result', ...head, ok: { firstUs, gapsUs } });
      return;
    }
    default:
      throw new Error(`不認得的 method：${call.method}`);
  }
}

export interface HopArgs {
  readonly peer: string;
  readonly peerArgs: readonly string[];
  readonly rawOut: string | undefined;
}

export function parseHopArgs(argv: readonly string[]): HopArgs {
  if (argv.length < 5) {
    throw new Error(
      '用法：model-stream-hop-cli <peer> <runs> <warmup> <chunks> <interval_us> [<原始輸出檔>]',
    );
  }
  const [peer, runs, warmup, chunks, intervalUs, rawOut] = argv as readonly [
    string,
    string,
    string,
    string,
    string,
    string?,
  ];
  return { peer, peerArgs: [runs, warmup, chunks, intervalUs], rawOut };
}

export function serveLeaf(socketPath: string): Promise<Server> {
  const server = createServer((socket: Socket) => {
    const reader = new PairFrameReader();
    const send = (message: PairMessage): void => {
      socket.write(frame(encodePairMessage(message)));
    };
    let queue = Promise.resolve();
    socket.on('data', (data: Buffer) => {
      for (const payload of reader.push(data)) {
        const message = decodePairMessage(payload);
        if (message.type !== 'call') {
          socket.destroy();
          return;
        }
        queue = queue.then(() => answerCall(message, send));
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      resolve(server);
    });
  });
}

export interface ArmStats {
  readonly runs: number;
  readonly firstUs: { readonly p50: number; readonly p95: number };
  readonly gapUs: { readonly p50: number; readonly p95: number; readonly n: number };
}

export interface HopSummary {
  readonly direct: ArmStats;
  readonly hop: ArmStats;
  readonly extraFirstUsP50: number;
  readonly extraGapUsP50: number;
  readonly withinBudget: boolean;
}

interface RunLine {
  readonly arm: 'direct' | 'hop';
  readonly firstUs: number;
  readonly gapsUs: readonly number[];
}

function armStats(lines: readonly RunLine[]): ArmStats {
  const firsts = lines.map((line) => line.firstUs);
  const gaps = lines.flatMap((line) => line.gapsUs);
  return {
    runs: lines.length,
    firstUs: { p50: percentile(firsts, 50), p95: percentile(firsts, 95) },
    gapUs: { p50: percentile(gaps, 50), p95: percentile(gaps, 95), n: gaps.length },
  };
}

/** `stdoutLines` 是 `model_stream_hop` 印的每一行（一行一輪一臂的 JSON，可含空行）。 */
export function summarizeHop(stdoutLines: readonly string[]): HopSummary {
  const lines = stdoutLines
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as RunLine);
  const direct = armStats(lines.filter((line) => line.arm === 'direct'));
  const hop = armStats(lines.filter((line) => line.arm === 'hop'));
  const extraFirstUsP50 = hop.firstUs.p50 - direct.firstUs.p50;
  const extraGapUsP50 = hop.gapUs.p50 - direct.gapUs.p50;
  return {
    direct,
    hop,
    extraFirstUsP50,
    extraGapUsP50,
    withinBudget: extraFirstUsP50 <= FIRST_CHUNK_BUDGET_US && extraGapUsP50 <= CHUNK_GAP_BUDGET_US,
  };
}
