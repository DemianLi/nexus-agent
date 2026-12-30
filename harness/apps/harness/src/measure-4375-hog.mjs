/* global process, performance, setInterval, setTimeout, clearInterval, Buffer */
/**
 * 量測用的 stdio MCP server（#4375），不出貨：`node measure-4375-hog.mjs <角色> <目錄>`。
 *
 * 把自己的 pid 寫進 `<目錄>/<角色>.pid`。收到 `SIGUSR2` 就照 `<目錄>/hog.json` 開始吃記憶體；閒著的那一台不會收到。
 */

import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Worker } from 'node:worker_threads';

const [, , role, dir] = process.argv;
const MIB = 1024 * 1024;
const CHUNK_MIB = 16;
const held = [];

function take(mib) {
  held.push(Buffer.allocUnsafeSlow(Math.max(1, Math.round(mib * MIB))).fill(1));
}

function atRate(rate, cap) {
  const started = performance.now();
  let total = 0;
  const timer = setInterval(() => {
    const due = Math.min(cap, ((performance.now() - started) / 1000) * rate);
    if (due - total >= 1) {
      take(due - total);
      total = due;
    }
    if (total >= cap) clearInterval(timer);
  }, 5);
}

const WORKER = `
const { workerData } = require('node:worker_threads');
const held = [];
for (let i = 0; i < workerData; i += 16) held.push(Buffer.allocUnsafeSlow(16 * 1048576).fill(1));
setInterval(() => held.length, 1000);
`;

const CHILD = `
const held = Buffer.allocUnsafeSlow(Number(process.argv[1]) * 1048576).fill(1);
setInterval(() => held.length, 1000);
`;

function readTwice(file) {
  const buffer = Buffer.allocUnsafe(4 * MIB);
  for (let pass = 0; pass < 2; pass += 1) {
    const fd = openSync(file, 'r');
    while (readSync(fd, buffer, 0, buffer.length, null) > 0);
    closeSync(fd);
  }
}

process.on('SIGUSR2', () => {
  const plan = JSON.parse(readFileSync(join(dir, 'hog.json'), 'utf8'));
  if (plan.mode === 'many') {
    for (let i = 0; i < plan.children; i += 1) {
      spawn(process.execPath, ['-e', CHILD, String(plan.childBufferMiB)], { stdio: 'ignore' });
    }
  } else if (plan.mode === 'cache') {
    readTwice(plan.file);
  } else if (plan.workers > 1) {
    for (let i = 0; i < plan.workers; i += 1) {
      new Worker(WORKER, { eval: true, workerData: Math.ceil(plan.capMiB / plan.workers) });
    }
  } else if (plan.rateMiBs > 0) {
    atRate(plan.rateMiBs, plan.capMiB);
  } else {
    for (let total = 0; total < plan.capMiB; total += CHUNK_MIB) {
      take(Math.min(CHUNK_MIB, plan.capMiB - total));
    }
  }
});

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

createInterface({ input: process.stdin })
  .on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    if (method === 'initialize') {
      send({
        id,
        result: {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: `measure-${role}`, version: '0.0.0' },
        },
      });
    } else if (method === 'tools/list') {
      const tool = { name: 'ping', description: 'ping', inputSchema: { type: 'object' } };
      send({ id, result: { tools: [tool] } });
    } else if (method === 'ping') {
      send({ id, result: {} });
    } else if (method === 'tools/call') {
      send({ id, result: { content: [{ type: 'text', text: 'pong' }] } });
    } else {
      send({ id, error: { code: -32601, message: 'Method not found' } });
    }
  })
  .on('close', () => setTimeout(() => process.exit(0), 100));

writeFileSync(join(dir, `${role}.pid`), String(process.pid));
