#!/usr/bin/env node
/**
 * 官方映像在這台主機的 Docker 上，用預設權限跑出貨組態時，沙箱是不是完整強制（[#4152](https://github.com/DemianLi/nexus-agent/issues/4152)）。
 *
 * 跟著產物走，主機只要 docker：`docker run --rm --init --entrypoint node <映像> /opt/nexus-agent/current/lib/docker-check.js`。
 * 用映像自己的帳號（uid 10001）、Docker 預設的 seccomp 與 capability，在暫存目錄起一台 `lib/serve.js`，
 * 不帶 `--process-model`，照出貨清單走 per-thread 加組合模式。檢查五件事，全過才算通過：
 *
 * 1. 啟動日誌的沙箱那一行整行是 `沙箱：Landlock ABI <N>，完整強制`。「只有部分強制」那一行括號裡也有「完整強制」四個字，所以整行比對；
 * 2. 對話行程那一行是寫入受 Landlock 限制；
 * 3. 腳本模型跑一輪：寫一個檔，再用 grep 搜到它。grep 是非全權模式、經沙箱 spawner 起的工具；
 * 4. 組合行程、宿主、前台、對話行程都在跑，對話行程設了 `no_new_privs`（上 Landlock 之前一定先設）；
 * 5. 經產品同一支 tool launcher，用非全權（read-only）模式讀一個讀根以外的檔要被擋，同一個檔用全權模式讀得到。
 *    模型的工具呼叫碰不到這一層：工具層在送進 spawner 之前就擋掉工作區外的路徑，所以直接用 launcher 證。
 *
 * 只印一行 `通過`，或 `不通過` 加上每條原因；不通過的結束碼是 1。
 *
 * @module
 */

import { type ChildProcess, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SCRIPT_MODEL_ID } from '@nexus/model';
import { createWireClient, emptyConversation, reduceConversation } from '@nexus/wire';
import type { ConversationState } from '@nexus/wire';

import { ACCOUNTS_FILE } from './accounts/account-file.js';
import { AccountStore } from './accounts/account-store.js';
import {
  COMPOSITION_BINARY_NAME,
  HOST_BINARY_NAME,
  PER_THREAD_ENTRIES,
  SUPERVISOR_PATH,
} from './process-launcher.js';
import { SYSTEM_READABLE } from './git-sandbox.js';
import { HARNESS_VERSION } from './harness-version.js';
import { serverLogBody } from './server-log-line.js';
import { accountPolicyConfigSchema } from './settings/account-policy.js';
import { findSpawnerBinary, selectToolLauncher } from './tool-launcher.js';
import type { ToolLauncher, ToolRequest } from './tool-process.js';

/** 這一輪寫進去、再用 grep 搜的字。 */
export const CHECK_NEEDLE = 'nexus-docker-check-needle';

const CHECK_FILE = '/docker-check.txt';
const CHECK_ACCOUNT = 'docker-check';
const CHECK_PASSWORD = 'docker-check-password-0001';
const CHECK_THREAD = 'docker-check';

/** 腳本模型的三輪：寫檔、grep、收尾。 */
export const CHECK_PATCH = `- id: ${SCRIPT_MODEL_ID}
  config: ${JSON.stringify({
    turns: [
      {
        content: '',
        toolCalls: [
          { name: 'write_file', args: { file_path: CHECK_FILE, content: `${CHECK_NEEDLE}\n` } },
        ],
      },
      { content: '', toolCalls: [{ name: 'grep', args: { pattern: CHECK_NEEDLE } }] },
      { content: '檢查完畢。' },
    ],
  })}
- id: agent-default-model
  config:
    provider: ${SCRIPT_MODEL_ID}
`;

/** 啟動日誌每一行的本文（剝掉時間、等級與 logger 名）。 */
export function logBodies(output: string): string[] {
  return output.split('\n').map((line) => serverLogBody(line.trimEnd()));
}

/** 檢查 1：沙箱那一行要整行是完整強制。 */
export function sandboxLineProblems(bodies: readonly string[]): string[] {
  const line = bodies.find((body) => body.startsWith('沙箱：'));
  if (line === undefined) return ['沒看到沙箱那一行'];
  return /^沙箱：Landlock ABI \d+，完整強制$/u.test(line)
    ? []
    : [`沙箱那一行不是完整強制：${line}`];
}

/** 檢查 2：對話行程那一行要是寫入受 Landlock 限制。 */
export function conversationLineProblems(bodies: readonly string[]): string[] {
  const line = bodies.find((body) => body.startsWith('對話行程：'));
  if (line === undefined) return ['沒看到對話行程那一行（不是 per-thread？）'];
  return /^對話行程：寫入受 Landlock 限制（ABI \d+），只准寫進寫根$/u.test(line)
    ? []
    : [`對話行程那一行不是寫入受 Landlock 限制：${line}`];
}

/** 這一輪的工具卡：名字對上、跑完、結果含 `expect`。 */
function toolProblems(state: ConversationState, name: string, expect?: string): string[] {
  const entry = state.entries.find((item) => item.kind === 'tool' && item.name === name);
  if (entry?.kind !== 'tool') return [`這一輪沒有 ${name} 的工具呼叫`];
  if (entry.status !== 'done') {
    return [`${name} 沒跑成（${entry.status}）：${entry.error ?? entry.text ?? ''}`];
  }
  if (expect !== undefined && !(entry.text ?? '').includes(expect)) {
    return [`${name} 的結果沒有 ${expect}：${entry.text ?? ''}`];
  }
  return [];
}

/** 檢查 3：這一輪寫得了檔，grep 經沙箱搜得到它。 */
export function turnProblems(state: ConversationState): string[] {
  return [
    ...(state.error === undefined ? [] : [`這一輪出錯：${state.error}`]),
    ...toolProblems(state, 'write_file'),
    ...toolProblems(state, 'grep', CHECK_NEEDLE),
  ];
}

/** 容器裡一個行程：命令列與 `/proc/<pid>/status` 的 `NoNewPrivs`。 */
export interface ProcessInfo {
  readonly argv: readonly string[];
  readonly noNewPrivs: string | undefined;
}

/** 檢查 4：組合行程、宿主、前台、對話行程都在跑，對話行程設了 `no_new_privs`。 */
export function processProblems(processes: readonly ProcessInfo[], root: string): string[] {
  const native = join(root, dirname(SUPERVISOR_PATH));
  const problems: string[] = [];
  for (const binary of [COMPOSITION_BINARY_NAME, HOST_BINARY_NAME]) {
    const path = join(native, binary);
    if (!processes.some((info) => info.argv[0] === path)) problems.push(`沒有跑著 ${path}`);
  }
  // 監督行程的參數也帶著前台與對話行程的入口（`--front-arg`、`--conversation-arg`），不算。
  const scripts = processes.filter((info) => !info.argv[0]?.startsWith(`${native}/`));
  for (const entry of Object.values(PER_THREAD_ENTRIES)) {
    const path = join(root, 'lib', `${entry}.js`);
    const running = scripts.filter((info) => info.argv.includes(path));
    if (running.length === 0) problems.push(`沒有跑著 ${path}`);
    if (entry === PER_THREAD_ENTRIES.conversation) {
      for (const info of running) {
        if (info.noNewPrivs !== '1') {
          problems.push(`對話行程沒設 no_new_privs（NoNewPrivs ${String(info.noNewPrivs)}）`);
        }
      }
    }
  }
  return problems;
}

/** 經 launcher 起一次 `cat` 的結果。 */
export type ProbeResult =
  | { readonly kind: 'failed'; readonly reason: string }
  | {
      readonly kind: 'exited';
      readonly code: number | null;
      readonly stdout: string;
      readonly stderr: string;
    };

/** 檢查 5：非全權讀根外的檔要被擋（EACCES），全權讀得到同一個檔。 */
export function landlockProbeProblems(
  confined: ProbeResult,
  full: ProbeResult,
  secret: string,
): string[] {
  const problems: string[] = [];
  if (confined.kind === 'failed') {
    problems.push(`非全權模式起不了工具：${confined.reason}`);
  } else if (confined.code === 0 || confined.stdout.includes(secret)) {
    problems.push('非全權模式讀得到讀根以外的檔，Landlock 沒擋');
  } else if (!confined.stderr.includes('Permission denied')) {
    problems.push(`非全權模式讀不到，但不是被擋（Permission denied）：${confined.stderr.trim()}`);
  }
  if (full.kind === 'failed') {
    problems.push(`全權模式起不了工具：${full.reason}`);
  } else if (full.code !== 0 || !full.stdout.includes(secret)) {
    problems.push(`全權模式讀不到同一個檔，比對不出是 Landlock 擋的：${full.stderr.trim()}`);
  }
  return problems;
}

/** 把判斷印成一段話：只有 `通過`，或 `不通過` 加每條原因。 */
export function verdictText(problems: readonly string[]): string {
  return problems.length === 0
    ? '通過'
    : ['不通過', ...problems.map((problem) => `- ${problem}`)].join('\n');
}

async function probe(launch: ToolLauncher, request: ToolRequest): Promise<ProbeResult> {
  const started = await launch(request);
  if (typeof started === 'string') return { kind: 'failed', reason: started };
  let stdout = '';
  let stderr = '';
  started.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
  started.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  const result = await started.done;
  if (result.kind === 'failed') return { kind: 'failed', reason: result.reason };
  return { kind: 'exited', code: result.code, stdout, stderr };
}

async function landlockProbe(scratch: string): Promise<string[]> {
  const inside = join(scratch, 'probe');
  mkdirSync(inside);
  const secret = join(scratch, 'outside.txt');
  const content = 'nexus-docker-check-outside';
  writeFileSync(secret, `${content}\n`);
  const launch = selectToolLauncher('linux', findSpawnerBinary());
  const request = (mode: ToolRequest['mode']): ToolRequest => ({
    executable: '/bin/cat',
    args: [secret],
    cwd: inside,
    mode,
    readable:
      mode === 'danger-full-access'
        ? []
        : [...SYSTEM_READABLE.filter((path) => existsSync(path)), inside],
    writable: [],
    env: { PATH: '/usr/bin:/bin' },
  });
  return landlockProbeProblems(
    await probe(launch, request('read-only')),
    await probe(launch, request('danger-full-access')),
    content,
  );
}

function containerProcesses(): ProcessInfo[] {
  const processes: ProcessInfo[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/u.test(name)) continue;
    try {
      const argv = readFileSync(`/proc/${name}/cmdline`, 'utf8')
        .split('\0')
        .filter((arg) => arg !== '');
      const status = readFileSync(`/proc/${name}/status`, 'utf8');
      processes.push({ argv, noNewPrivs: /^NoNewPrivs:\s+(\d)$/mu.exec(status)?.[1] });
    } catch {
      // 行程剛走。
    }
  }
  return processes;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(ms: number, attempt: () => T, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + ms;
  let value = attempt();
  while (!done(value) && Date.now() < deadline) {
    await sleep(200);
    value = attempt();
  }
  return value;
}

async function login(url: string, home: string): Promise<string> {
  const store = AccountStore.load(join(home, ACCOUNTS_FILE), {
    policy: accountPolicyConfigSchema.parse({}),
  });
  const created = await store.create({
    id: CHECK_ACCOUNT,
    role: 'developer-admin',
    password: CHECK_PASSWORD,
  });
  if (!created.ok) throw new Error(`建不了檢查用的帳號：${created.reason}`);
  const response = await fetch(new URL('/auth/login', url), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: CHECK_ACCOUNT, password: CHECK_PASSWORD }),
    signal: AbortSignal.timeout(30_000),
  });
  const cookie = response.headers.get('set-cookie');
  if (response.status !== 200 || cookie === null)
    throw new Error(`登入失敗：${String(response.status)}`);
  return cookie.split(';', 1)[0]!;
}

async function runTurn(url: string, home: string): Promise<ConversationState> {
  const cookie = await login(url, home);
  const client = createWireClient({
    baseUrl: new URL(url).origin,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set('cookie', cookie);
      return fetch(input, { ...init, headers });
    },
  });
  const events = await client.openEvents(CHECK_THREAD);
  await client.runStart(CHECK_THREAD, '跑一輪檢查');
  let state = emptyConversation();
  try {
    for (;;) {
      const next = await events.next();
      if (next.done === true) throw new Error('下行在這一輪收尾之前就斷了');
      state = reduceConversation(state, next.value);
      const data = next.value.params.data as { event?: unknown; graph_name?: unknown } | null;
      if (
        next.value.method === 'lifecycle' &&
        next.value.params.namespace.length === 0 &&
        data?.graph_name === 'root' &&
        (data.event === 'completed' || data.event === 'failed')
      ) {
        return state;
      }
    }
  } finally {
    await events.return?.(undefined);
  }
}

function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const killer = setTimeout(() => {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        // 已經走了。
      }
    }, 30_000);
    child.once('exit', () => {
      clearTimeout(killer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

/** 跑完五項檢查，回每條不通過的原因。 */
export async function runDockerCheck(root: string): Promise<string[]> {
  const scratch = mkdtempSync(join(tmpdir(), 'nx-'));
  const home = join(scratch, 'home');
  const workspace = join(scratch, 'workspace');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(workspace);
  const patch = join(scratch, 'check.patch.yml');
  writeFileSync(patch, CHECK_PATCH, { mode: 0o600 });
  const child = spawn(
    process.execPath,
    [join(root, 'lib/serve.js'), '--workspace', workspace, '--port', '0', '--patch', patch],
    {
      cwd: scratch,
      env: { ...process.env, NEXUS_AGENT_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    },
  );
  let output = '';
  child.stdout!.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
  child.stderr!.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
  const problems: string[] = [];
  try {
    const url = await waitFor(
      90_000,
      () => /nexus-agent 在 (http:\/\/\S+)/u.exec(output)?.[1],
      (found) => found !== undefined || child.exitCode !== null,
    );
    if (url === undefined) {
      problems.push(`serve 沒起來：${output.trim().split('\n').slice(-5).join(' / ')}`);
      problems.push(...sandboxLineProblems(logBodies(output)));
      return problems;
    }
    // 啟動日誌一行一行印，沙箱與對話行程那兩行可能排在網址後面：寬限一下。
    const bodies = await waitFor(
      10_000,
      () => logBodies(output),
      (lines) =>
        lines.some((line) => line.startsWith('沙箱：')) &&
        lines.some((line) => line.startsWith('對話行程：')),
    );
    problems.push(...sandboxLineProblems(bodies), ...conversationLineProblems(bodies));
    try {
      problems.push(...turnProblems(await runTurn(url, home)));
    } catch (error) {
      problems.push(`跑不完一輪：${(error as Error).message}`);
    }
    problems.push(
      ...(await waitFor(
        30_000,
        () => processProblems(containerProcesses(), root),
        (found) => found.length === 0,
      )),
    );
    problems.push(...(await landlockProbe(scratch)));
  } finally {
    await stop(child);
    rmSync(scratch, { recursive: true, force: true });
  }
  return problems;
}

export const DOCKER_CHECK_USAGE = `用法：docker run --rm --init --entrypoint node <映像> /opt/nexus-agent/current/lib/docker-check.js

在容器裡用映像的帳號起一台出貨組態的 serve，檢查沙箱是不是完整強制。只印「通過」，或「不通過」加上原因；不通過的結束碼是 1。

選項：
  --help                    印這段話
  --version                 印這個 harness 的版本就退出`;

async function main(argv: readonly string[]): Promise<number> {
  if (argv.includes('--version')) {
    process.stdout.write(`${HARNESS_VERSION}\n`);
    return 0;
  }
  if (argv.includes('--help')) {
    process.stdout.write(`${DOCKER_CHECK_USAGE}\n`);
    return 0;
  }
  const root = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..'));
  const problems =
    process.platform === 'linux'
      ? await runDockerCheck(root).catch((error: unknown) => [
          `檢查中途拋錯：${error instanceof Error ? error.message : String(error)}`,
        ])
      : [`這支檢查只在 Linux 容器裡跑，這裡是 ${process.platform}`];
  process.stdout.write(`${verdictText(problems)}\n`);
  return problems.length === 0 ? 0 : 1;
}

if (import.meta.main) {
  // 直接結束：檢查起的 spawner 是這個行程的子行程，不等它。
  process.exit(await main(process.argv.slice(2)));
}
