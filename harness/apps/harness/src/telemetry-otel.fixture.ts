/**
 * telemetry-otel 的**舊外殼**：`NexusPlugin` 形狀，給手搭 `PluginEntry` 清單的測試與手動驗證用的 patch（`cli-telemetry.fixture.ts`）。
 *
 * 插件本身是新契約的（`harness/packages/nexus-plugin-telemetry-otel`，沒有一行 `@nexus/core`）；服務、設定的形狀都取自同一份
 * （`OpenTelemetrySessionService`、`telemetryOtelConfigSchema`）。同 `feedback.fixture.ts` 的前例。
 *
 * **不能出現在任何產品路徑上**：`resolveEntryModule`、出貨清單（`cordis.yml`）、`fixtures.ts` 的 `shippedPlugins` 都不引用它。
 *
 * @module
 */

import { SESSION_TELEMETRY_SERVICE } from '@nexus/core';
import type { NexusPlugin, PluginEntry } from '@nexus/core';
import {
  OpenTelemetrySessionService,
  PLUGIN_NAME,
  telemetryOtelConfigSchema,
} from '@nexus/plugin-telemetry-otel';
import type { TelemetryOtelConfig, TelemetryOtelOptions } from '@nexus/plugin-telemetry-otel';

/** 一份組裝一份服務：每次 `apply` 各建一個。 */
export const telemetryOtelPlugin: NexusPlugin<TelemetryOtelConfig> = {
  Config: telemetryOtelConfigSchema,
  name: PLUGIN_NAME,
  apply(registry, config: TelemetryOtelConfig) {
    registry.services.provide(SESSION_TELEMETRY_SERVICE, new OpenTelemetrySessionService(config));
  },
};

/**
 * 建一個條目。設定不在這裡驗，驗在載入的時候。
 *
 * @param options - 設定。
 * @returns 可以放進組裝點清單的條目。
 */
export function createTelemetryOtelPlugin(options: TelemetryOtelOptions = {}): PluginEntry {
  return { plugin: telemetryOtelPlugin, config: options };
}
