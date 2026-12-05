import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadPlugins, SESSION_TELEMETRY_SERVICE, SessionLog } from '@nexus/core';
import { MESSAGE_FEEDBACK_SERVICE } from '@nexus/feedback';
import { PairClient } from '@nexus/host-bridge';
import { PERMISSION_PRESETS_SERVICE } from '@nexus/permission-presets';
import { manifest as feedbackManifest, plugin as feedback } from '@nexus/plugin-feedback';
import { manifest as presetsManifest, plugin as presets } from '@nexus/plugin-permission-presets';
import { manifest as telemetryManifest, plugin as telemetry } from '@nexus/plugin-telemetry-otel';
import { leafShapeOf } from '@nexus/sdk/v2';
import { afterEach, describe, expect, it } from 'vitest';

import { createCordisRoot } from './cordis-root.js';
import type { CordisRoot } from './cordis-root.js';
import { foldTurn } from './fixtures.js';
import { BIN, Composition, until } from './kernel-composition-testkit.js';
import { checkKernelConformance } from './kernel-conformance.js';
import { preStepArgs } from './kernel-conformance-hooks.testkit.js';
import type { KernelConformanceTarget } from './kernel-conformance.js';
import type { RowScope } from './kernel-leaf.js';
import { createKernelLeaf } from './kernel-leaf-host.js';
import { startPaired } from './kernel-paired.testkit.js';
import type { Paired } from './kernel-paired.testkit.js';
import { kernelTreeDocument } from './kernel-tree.js';
import { loadPluginConfig } from './plugin-config.js';
import { closedSessionEvents, sessionsUnder } from './session-files.fixture.js';

const GUARD = { timeout: 120_000 };

function registry() {
  const live = new Set<object>();
  const take = (scope: RowScope): (() => void) => {
    const token = {};
    live.add(token);
    const dispose = (): void => {
      live.delete(token);
    };
    scope.defer(dispose);
    return dispose;
  };
  return { live, take };
}

type Bindings = ReturnType<KernelConformanceTarget['bindings']>;

const bindingsOf: Record<string, () => Bindings> = {
  feedback: () => {
    const items = registry();
    return {
      handles: {
        commands: (scope) => ({ register: () => items.take(scope) }),
        sessionDurability: () => ({ checkpoint: () => Promise.resolve() }),
      },
      residue: () => items.live.size,
    };
  },
  'permission-presets': () => {
    const items = registry();
    const log = new SessionLog('conformance-thread');
    return {
      handles: {
        fs: () => ({ forThread: () => undefined, hasContainment: () => true }),
        commands: (scope) => ({ register: () => items.take(scope) }),
        projections: (scope) => ({ register: () => items.take(scope) }),
        // 掛上時就把 root 日誌接上帳本，並照 `/permission` 的順序寫一次核准政策切換，下一步才有通知可發。
        sessionLookup: (scope) => ({
          forCall: () => ({ kind: 'ok', log }),
          join: (participant: (subject: unknown) => unknown) => {
            let observe: (event: unknown) => void = () => undefined;
            participant({
              address: { kind: 'root' },
              log,
              rootLog: { sessionId: 'conformance-thread' },
              observe: (listener: (event: unknown) => void) => {
                observe = listener;
              },
              notify: () => undefined,
            });
            observe({ type: 'command/run', data: { name: 'permission' } });
            observe({ type: 'approval/policy', data: { policy: 'never' } });
            return items.take(scope);
          },
        }),
        agentLoop: (scope) => ({ preStep: () => items.take(scope) }),
      },
      residue: () => items.live.size,
      samples: { 'agentLoop/preStep': [preStepArgs()] },
    };
  },
  'telemetry-otel': () => ({ handles: {}, residue: () => 0 }),
};

const TARGETS: readonly {
  row: string;
  manifest: unknown;
  plugin: Parameters<typeof leafShapeOf>[0];
  config: Record<string, unknown>;
}[] = [
  { row: 'feedback', manifest: feedbackManifest, plugin: feedback, config: { maxNoteBytes: 64 } },
  { row: 'permission-presets', manifest: presetsManifest, plugin: presets, config: {} },
  { row: 'telemetry-otel', manifest: telemetryManifest, plugin: telemetry, config: {} },
] as never;

describe.skipIf(BIN === undefined)(
  '批 3 的新一致性套件：真的內核加真的葉子（#3411）',
  GUARD,
  () => {
    for (const target of TARGETS) {
      it(`${target.row}（contract: v2）九格全綠，而且真的跑了`, async () => {
        const result = await checkKernelConformance({
          row: target.row,
          manifest: target.manifest,
          plugin: leafShapeOf(target.plugin),
          config: target.config,
          bindings: bindingsOf[target.row]!,
        });
        expect(result.failures).toEqual([]);
        expect(result.ran).toBe(true);
      });
    }

    it('突變：把 commands 從 feedback 的 manifest 拿掉、apply 仍用 → 掛不上來，unload 紅', async () => {
      const result = await checkKernelConformance({
        row: 'feedback',
        manifest: {
          ...feedbackManifest,
          consumes: feedbackManifest.consumes.filter((item) => item.token !== 'commands'),
        },
        plugin: leafShapeOf(feedback),
        config: { maxNoteBytes: 64 },
        bindings: bindingsOf.feedback!,
      });
      expect(result.ran).toBe(true);
      expect(result.failures.map((failure) => failure.check)).toContain('unload');
      expect(result.failures.map((failure) => failure.message).join('\n')).toContain('掛不上來');
    });

    it('突變：telemetry-otel 的 apply 不交出宣告的 sessionTelemetry → 掛不上來，unload 紅', async () => {
      const result = await checkKernelConformance({
        row: 'telemetry-otel',
        manifest: telemetryManifest,
        plugin: { ...leafShapeOf(telemetry), apply: () => ({}) },
        config: {},
        bindings: bindingsOf['telemetry-otel']!,
      });
      expect(result.ran).toBe(true);
      expect(result.failures.map((failure) => failure.check)).toContain('unload');
      expect(result.failures.map((failure) => failure.message).join('\n')).toContain(
        'sessionTelemetry',
      );
    });
  },
);

const servers: Server[] = [];
const opened: Paired[] = [];
const dirs: string[] = [];

interface Booted {
  readonly composition: Composition;
  readonly root: CordisRoot;
  readonly client: PairClient;
  readonly logs: string[];
}
const booted: Booted[] = [];

afterEach(async () => {
  for (const paired of opened.splice(0)) await paired.close();
  for (const one of booted.splice(0)) {
    one.client.close();
    await one.root.dispose().catch(() => undefined);
    await one.composition.stop();
  }
  for (const server of servers.splice(0)) {
    server.close();
    server.closeAllConnections();
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
}

async function collector(): Promise<{ url: string; bodies: string[] }> {
  const bodies: string[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('utf8'));
      response.writeHead(200).end('{}');
    });
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('沒有拿到 port');
  return { url: `http://127.0.0.1:${address.port}/v1/logs`, bodies };
}

const telemetryRow = (url: string): string =>
  `- insert:\n    - id: telemetry-otel\n      name: '@nexus/plugin-telemetry-otel'\n      config: ${JSON.stringify(
    { mode: 'feedback-only', exporter: { url }, processor: { scheduledDelayMillis: 200 } },
  )}\n`;

async function say(paired: Paired, text: string): Promise<void> {
  const events = await paired.client.openEvents(paired.thread);
  await paired.client.runStart(paired.thread, text);
  await foldTurn(events);
  await events.return?.(undefined);
}

async function logTypes(paired: Paired): Promise<string[]> {
  const sessions = join(paired.home, 'sessions');
  if (!existsSync(sessions)) return [];
  const types: string[] = [];
  for (const session of await sessionsUnder(sessions)) {
    for (const event of await closedSessionEvents(session)) types.push(event.type);
  }
  return types;
}

const diagnose = (paired: Paired) => (): string =>
  `${paired.compositionLog()}\n${paired.leafLog()}`;

describe.skipIf(BIN === undefined)(
  '批 3 在組合模式：掛上、呼叫（真的組合行程加真的對話行程）',
  GUARD,
  () => {
    it('三顆一起：/feedback 與 /permission 打得到、目錄讀得到、起始組合釘進日誌、遙測送到 collector', async () => {
      const { url, bodies } = await collector();
      const workspace = scratch('nkw-');
      const paired = await startPaired({
        turns: [{ content: '好。' }],
        extraRows: telemetryRow(url),
        serveArgs: ['--workspace', workspace],
      });
      opened.push(paired);
      await say(paired, '你好');

      const catalog = await paired.client.permissionCatalog(paired.thread);
      expect(JSON.stringify(catalog)).toContain('workspace-write');
      const status = await paired.client.slashRun(paired.thread, '/permission');
      expect(JSON.stringify(status)).toContain('目前的權限組合');
      const noted = await paired.client.slashRun(paired.thread, '/feedback 組合模式的回饋');
      expect(JSON.stringify(noted)).toContain('已記下對這個會話的回饋');
      const listed = await paired.client.feedbackList(paired.thread);
      expect(JSON.stringify(listed)).not.toContain('not_supported');

      await until(
        'collector 收到回饋那一筆',
        () => bodies.some((body) => body.includes('組合模式的回饋')),
        diagnose(paired),
      );
      for (const id of ['feedback', 'permission-presets', 'telemetry-otel']) {
        expect(paired.compositionLog()).toMatch(new RegExp(`${id} Loading → Active`));
        expect(paired.compositionLog()).not.toMatch(new RegExp(`${id}.*(Failed|ApplyFailed)`));
      }
      await paired.close();
      opened.splice(opened.indexOf(paired), 1);
    });

    it('起始組合由內核那一列的會話參與者釘進 root 日誌', async () => {
      const workspace = scratch('nkw-');
      const paired = await startPaired({
        turns: [{ content: '好。' }],
        serveArgs: ['--workspace', workspace],
      });
      opened.push(paired);
      await say(paired, '你好');
      await expect
        .poll(() => logTypes(paired), { timeout: 20_000, interval: 200 })
        .toContain('permission/preset');
    });

    it('有 --workspace 而 permission-presets 那一列起不來：thread 建不起來，訊息指名它', async () => {
      const workspace = scratch('nkw-');
      const paired = await startPaired({
        turns: [{ content: '好。' }],
        extraRows: '- id: permission-presets\n  config:\n    presets: {}\n',
        serveArgs: ['--workspace', workspace],
      });
      opened.push(paired);
      let refused = '';
      try {
        const events = await paired.client.openEvents(paired.thread);
        const started = await paired.client.runStart(paired.thread, '你好');
        refused = JSON.stringify(started);
        await events.return?.(undefined);
      } catch (error) {
        refused = error instanceof Error ? error.message : String(error);
      }
      expect(`${refused}\n${paired.leafLog()}`).toContain('permission-presets');
      expect(refused).not.toContain('"type":"success"');
    });
  },
);

async function boot(): Promise<
  Booted & { list(rows: string): ReturnType<typeof loadPluginConfig> }
> {
  const composition = await Composition.start(kernelTreeDocument());
  const root = createCordisRoot();
  root.tree.hostKernel();
  const logs: string[] = [];
  const holder: { client?: PairClient } = {};
  const kernel = createKernelLeaf(
    root.tree,
    async (body) => {
      await holder.client?.call('report', { ...body });
    },
    async (rows, host) => {
      await holder.client?.call('tree', { rows: rows as never, host: host as never });
    },
    (line) => logs.push(line),
  );
  const client = await PairClient.connect({
    socketPath: composition.pairSocket,
    startupDeadlineMs: 20_000,
    register: { tools: [], hooks: [] },
    methods: kernel.methods(),
  });
  holder.client = client;
  const shipped = join(scratch('nexus-kernel-batch3-'), 'cordis.yml');
  const one = { composition, root, client, logs };
  booted.push(one);
  return {
    ...one,
    list: (rows) => {
      writeFileSync(shipped, rows, { mode: 0o600 });
      chmodSync(shipped, 0o600);
      return loadPluginConfig(
        { shipped, overlays: [], warn: () => undefined },
        { tree: root.tree },
      );
    },
  };
}

describe.skipIf(BIN === undefined)(
  '批 3 在組合模式：宿主取得到服務、卸載後讀回 undefined（真的樹、真的葉子薄層、真的內核）',
  GUARD,
  () => {
    const SERVICES = [
      MESSAGE_FEEDBACK_SERVICE,
      PERMISSION_PRESETS_SERVICE,
      SESSION_TELEMETRY_SERVICE,
    ];
    const BASE = "- id: session-persistence\n  name: '@nexus/core/session-persistence'\n";
    const row = (id: string, config = ''): string =>
      `- id: ${id}\n  name: '@nexus/plugin-${id}'\n${config}`;
    const ROWS = [
      row('feedback', '  config: { maxNoteBytes: 64 }\n'),
      row('permission-presets'),
      row('telemetry-otel'),
    ].join('');

    async function hostReads(mounted: Awaited<ReturnType<typeof loadPluginConfig>>) {
      const { registry: assembled, dispose } = await loadPlugins([...mounted.plugins]);
      const read = SERVICES.map((name) => [name, assembled.services.get(name) !== undefined]);
      await dispose();
      return Object.fromEntries(read) as Record<string, boolean>;
    }

    const all = (value: boolean) => Object.fromEntries(SERVICES.map((name) => [name, value]));

    it('三個服務掛上後宿主取得到；列拿掉之後讀回 undefined', async () => {
      const one = await boot();
      const mounted = await one.list(`${BASE}${ROWS}`);
      expect(mounted.dropped).toEqual([]);
      expect(await hostReads(mounted)).toEqual(all(true));

      const removed = await one.list(BASE);
      expect(removed.dropped).toEqual([]);
      await until(
        '三列都收掉',
        () =>
          ['feedback', 'permission-presets', 'telemetry-otel'].every((id) =>
            one.logs.some((line) => line.includes(`收掉 ${id}`)),
          ),
        () => `${one.composition.log()}\n${one.logs.join('\n')}`,
      );
      expect(await hostReads(removed)).toEqual(all(false));
      for (const id of ['feedback', 'permission-presets']) {
        expect(one.root.tree.kernelRegistrations(id)).toEqual({
          projections: [],
          skillSources: [],
          commands: [],
        });
      }
    });
  },
);
