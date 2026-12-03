/**
 * telemetry-otel 掛進註冊點那一層（經相容層外殼 `telemetry-otel.fixture.ts`）：披露讀得到策略、設定錯誤在載入時爆。服務本身與
 * SDK 流水線在套件的 `index.test.ts`。
 */

import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';

import { createRegistry, loadPlugins, SESSION_TELEMETRY_SERVICE } from '@nexus/core';
import type { SessionTelemetryRecord, SessionTelemetryService } from '@nexus/core';
import type { SessionTelemetryBackend, TelemetryRecord } from '@nexus/plugin-telemetry-otel';
import { afterEach, describe, expect, it } from 'vitest';

import { createTelemetryOtelPlugin, telemetryOtelPlugin } from './telemetry-otel.fixture.js';

const servers: Server[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.close();
    server.closeAllConnections();
  }
});

/** 只收下請求的假 collector。 */
async function mockCollector(): Promise<{ url: string }> {
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => response.writeHead(200).end('{}'));
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('沒有拿到 port');
  return { url: `http://127.0.0.1:${address.port}/v1/logs` };
}

describe('plugin 這一層', () => {
  it('apply 把服務掛上註冊點，披露讀得到它的策略', async () => {
    const { url } = await mockCollector();
    const registry = createRegistry();
    await loadPlugins(
      [createTelemetryOtelPlugin({ mode: 'feedback-only', exporter: { url } })],
      registry,
    );

    expect(registry.services.get(SESSION_TELEMETRY_SERVICE)?.sharing).toBe('feedback-only');
    expect(registry.services.provider(SESSION_TELEMETRY_SERVICE)?.name).toBe('telemetry-otel');
    await registry.services.use(SESSION_TELEMETRY_SERVICE).shutdown();
  });

  // **翻面過的絆索**（#453）：原本是工廠當場拋，現在驗在載入的時候——工廠只是薄薄一層，
  // 錯誤訊息因此指得出是清單裡哪一個條目，那是從 YAML 載入時唯一指得到的東西。
  it('清單上寫 mode: full 的整份載入失敗', async () => {
    await expect(
      loadPlugins([
        {
          plugin: telemetryOtelPlugin,
          config: { mode: 'full', exporter: { url: 'http://x/v1/logs' } },
        },
      ]),
    ).rejects.toThrow(/mode/);
  });

  it('設定錯誤在載入時就爆，不會拖到跑起來', async () => {
    await expect(
      loadPlugins([createTelemetryOtelPlugin({ mode: 'feedback-only' })]),
    ).rejects.toThrow('exporter.url 是必填');
  });

  it('exporter 的未知欄位讓載入失敗——**這一格是登記過的 API 收窄**', async () => {
    // 原本 `exporter` 是原樣轉交整個 `OTLPExporterNodeConfigBase`，SDK 有什麼就收什麼。
    // 改成資料之後只留得下純資料的那幾格：`httpAgentOptions` 可以是工廠函式，擋掉了。
    const bad = [
      {
        plugin: telemetryOtelPlugin,
        config: {
          mode: 'feedback-only',
          exporter: { url: 'http://x/v1/logs', httpAgentOptions: {} },
        },
      },
    ];
    await expect(loadPlugins(bad)).rejects.toThrow('telemetry-otel#0 (telemetry-otel)');
    await expect(loadPlugins(bad)).rejects.toThrow(/httpAgentOptions/);
  });

  it('**一次組裝一份服務**：兩次載入拿到的不是同一顆', async () => {
    // 這一格帶著一個 OTel `LoggerProvider`，而協調器關機時會轉發它的 `shutdown()`。共用一份
    // 的話，`serve.ts` 裡第一條關掉的 thread 會把其他 thread 的遙測一起關掉。
    const { url } = await mockCollector();
    const entry = createTelemetryOtelPlugin({ mode: 'feedback-only', exporter: { url } });
    const a = await loadPlugins([entry]);
    const b = await loadPlugins([entry]);
    const first = a.registry.services.use(SESSION_TELEMETRY_SERVICE);
    const second = b.registry.services.use(SESSION_TELEMETRY_SERVICE);

    expect(first).not.toBe(second);
    await first.shutdown();
    await second.shutdown();
  });
});

describe('插件自己宣告的型別對得上核心的（插件不 import 核心）', () => {
  it('服務與記錄兩個方向都指得過去（型別檢查守）', () => {
    const asCore = (service: SessionTelemetryBackend): SessionTelemetryService => service;
    const asBackend = (service: SessionTelemetryService): SessionTelemetryBackend => service;
    const record = (value: SessionTelemetryRecord): TelemetryRecord => value;
    const back = (value: TelemetryRecord): SessionTelemetryRecord => value;
    expect([asCore, asBackend, record, back]).toHaveLength(4);
  });
});
