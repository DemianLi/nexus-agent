import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { renderCorePrompt } from '@nexus/plugin-system-prompt';
import { describe, expect, it } from 'vitest';

import { shippedSystemPrompt } from './eval/runner.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { loadDefaultPlugins } from './plugin-config.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const PACK = '<domain name="rd-facility-safety">\nPurpose: monitor an R&D facility.\n</domain>';

async function promptWith(config: Record<string, unknown>): Promise<string> {
  const home = temps.tempDir('nexus-domain-pack-');
  const patch = join(home, 'system-prompt.patch.yml');
  const row = { id: 'system-prompt', config: { includeHarnessIdentity: false, ...config } };
  writeFileSync(patch, JSON.stringify([row]), { mode: 0o600 });
  const { plugins } = await loadDefaultPlugins({
    serve: true,
    env: { [HARNESS_HOME_ENV]: home },
    patches: [patch],
    warn: () => {},
  });
  return shippedSystemPrompt(plugins, 'model-under-test');
}

describe('系統提示詞的核心與領域包', () => {
  it('三塊依序出現在最前面，變數代入，其後仍是 runtime 的段', async () => {
    const without = await promptWith({});
    const prompt = await promptWith({
      core: true,
      organizationName: 'Acme',
      domainPack: PACK,
      tenantConfig: 'Region: north.',
    });
    const head = [
      renderCorePrompt('the internal chatbot assistant', 'Acme').replace(
        '{{model}}',
        'model-under-test',
      ),
      `<domain_pack>\n${PACK}\n</domain_pack>`,
      '<tenant_config>\nRegion: north.\n</tenant_config>',
    ].join('\n\n');
    expect(without.length).toBeGreaterThan(0);
    expect(prompt).toBe(`${head}\n\n${without}`);
  });

  it('沒有領域包與組織設定：提示詞裡沒有這兩個標籤', async () => {
    const prompt = await promptWith({ core: true });
    expect(prompt).toContain('<role>');
    expect(prompt).not.toContain('<domain_pack>');
    expect(prompt).not.toContain('<tenant_config>');
  });
});
