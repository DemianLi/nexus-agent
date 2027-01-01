import { HostCallError } from '@nexus/host-bridge';
import { HostMcpClient } from '@nexus/plugin-mcp';
import { describe, expect, it } from 'vitest';

import { entryApprovalChannel } from './assembly-host.js';
import { createCordisRoot } from './cordis-root.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { TRIAL_HOST_BRIDGE } from './mcp-trial-host-bridge.js';
import { compositionProbeBridge } from './per-thread-mcp-report.js';
import { loadDefaultPlugins } from './plugin-config.js';
import { seedHomePatch } from './plugin-journal.fixture.js';
import { optionalEntriesOf } from './startup-audit.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

describe('試組用的宿主門面', () => {
  it('mcp/client 的 open 當場 ready、清單是空的，不等任何連線', async () => {
    const started = Date.now();
    const client = await HostMcpClient.open(TRIAL_HOST_BRIDGE, {
      server: { serverName: 'crm' },
      elicitation: false,
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(await client.listTools()).toEqual({ tools: [] });
    await client.close();
  });

  it('其他服務一律當宿主不在', async () => {
    const failure = await TRIAL_HOST_BRIDGE.call('other', 'm', null).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(HostCallError);
    expect((failure as HostCallError).code).toBe('host_absent');
  });
});

describe('起動時不連線的兩個門面各組一次', () => {
  it.each([
    ['試組', TRIAL_HOST_BRIDGE],
    ['組合模式的起動試連', compositionProbeBridge(async () => ({ kind: 'ready' }))],
  ])('%s：免問與可以重做的名單不跟空清單比，不報 tools/list 沒列出', async (_name, hostBridge) => {
    const home = temps.tempDir('nexus-mcp-trial-home-');
    seedHomePatch(
      home,
      [
        '- insert:',
        '    - id: mcp-crm',
        "      name: '@nexus/plugin-mcp'",
        `      config: ${JSON.stringify({
          serverName: 'crm',
          connection: { transport: 'stdio', command: process.execPath, args: ['-e', ''] },
          approval: { default: 'ask', exempt: ['search'] },
          repeatable: ['search'],
        })}`,
        '',
      ].join('\n'),
    );
    const workspace = temps.tempDir('nexus-mcp-trial-workspace-', { base: '/var/tmp' });
    const root = createCordisRoot({ channel: entryApprovalChannel(undefined), contained: true });
    try {
      const loaded = await loadDefaultPlugins(
        {
          env: { [HARNESS_HOME_ENV]: home },
          serve: true,
          warn: (message) => {
            throw new Error(message);
          },
        },
        { tree: root.tree },
      );
      const assembly = await root.boot('serve', { plugins: loaded.plugins, cwd: workspace });
      const trial = await assembly.create(
        { live: false, workspace, optionalEntries: optionalEntriesOf(loaded, { live: false }) },
        { session: { hostBridge } },
      );
      try {
        expect(trial.dropped).toEqual([]);
        expect(trial.warnings.filter(({ origin }) => origin.id === 'mcp-crm')).toEqual([]);
      } finally {
        await trial.dispose();
      }
    } finally {
      await root.dispose();
    }
  });
});
