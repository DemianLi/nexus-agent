/**
 * 測試行程的 tracing 護欄（[#3630](https://github.com/DemianLi/nexus-agent/issues/3630)）：清除邏輯本身，以及每一份 vitest config 都帶著它。
 * 新加的套件或 config 漏掛就紅。
 */
import { existsSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { tracingEnvSetup } from '../../../../vitest.shared.js';
import { stripTracingEnv } from '../../../../vitest.tracing-env.setup.js';

const HARNESS = fileURLToPath(new URL('../../../', import.meta.url));

const projects = ['apps', 'packages'].flatMap((kind) =>
  readdirSync(join(HARNESS, kind))
    .map((name) => join(HARNESS, kind, name))
    .filter((dir) => existsSync(join(dir, 'package.json'))),
);

const configs = projects.flatMap((dir) =>
  readdirSync(dir)
    .filter((name) => /^vitest.*\.config\.[cm]?[jt]s$/.test(name))
    .map((name) => relative(HARNESS, join(dir, name))),
);

describe('清掉 tracing 變數', () => {
  it('LANGSMITH_、LANGCHAIN_ 前綴的刪掉，其他的不動', () => {
    const kept = {
      OPENAI_API_KEY: 'k',
      NEXUS_AGENT_HOME: '/home',
      LANGSMITH: 'x',
      XLANGSMITH_TRACING: 'x',
      MY_LANGCHAIN_ENDPOINT: 'x',
    };
    const env: Record<string, string> = {
      ...kept,
      LANGSMITH_TRACING: 'true',
      LANGSMITH_RUNS_ENDPOINTS: '{}',
      LANGSMITH_SOMETHING_NEW: 'x',
      LANGCHAIN_TRACING_V2: 'true',
      LANGCHAIN_ENDPOINT: 'x',
    };
    stripTracingEnv(env);
    expect(env).toEqual(kept);
  });
});

describe('每一份 vitest config 都帶 tracing 護欄', () => {
  // 掃不到東西時下面那組會零條照綠。
  it('每個套件都有 vitest.config.ts，另外兩份 harness 的 config 也掃得到', () => {
    expect(projects.length).toBeGreaterThan(40);
    for (const dir of projects) {
      expect(configs).toContain(relative(HARNESS, join(dir, 'vitest.config.ts')));
    }
    expect(configs).toContain(join('apps', 'harness', 'vitest.smoke.config.ts'));
    expect(configs).toContain(join('apps', 'harness', 'vitest.native.config.ts'));
  });

  // 讀解析後的 config：`mergeConfig` 繼承來的 `setupFiles` 也算。
  it.each(configs)('%s', async (config) => {
    const loaded = (await import(/* @vite-ignore */ join(HARNESS, config))) as {
      default: { test?: { setupFiles?: string | string[] } };
    };
    expect([loaded.default.test?.setupFiles].flat()).toContain(tracingEnvSetup);
  });
});
