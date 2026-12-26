/**
 * `serve-session-wiring.test.ts` 的探針：一顆 plugin 同時當**參與者的簽到簿**與**遙測的收件匣**。
 *
 * 它是一個 patch 條目載進來的（`serve-session-wiring.patch.yml`），所以走的是 `runServe` 真正的組裝，
 * 而不是手搭的 `ThreadAgent`——手搭的測試沒走 `serve-run.ts` 的閉包，少轉交任何一個接線口都量不到。
 *
 * - 參與者：把接上的每一份日誌的號記進 {@link joinedSessions}。
 * - 遙測：把後端提供成服務，記錄收進模組層的 {@link probeSink}。測試與載入器讀的是同一個模組實例。
 */

import type { NexusPlugin, SessionTelemetryRecord, SessionTelemetryService } from '@nexus/core';
import { SESSION_TELEMETRY_SERVICE } from '@nexus/core';

export const joinedSessions: string[] = [];

/** 遙測收到的東西。每個測試開頭 {@link resetProbeSink}。 */
export const probeSink: Omit<SessionTelemetryService, 'sharing'> & {
  /** 測試可改：組裝接遙測的當下讀它。 */
  sharing: SessionTelemetryService['sharing'];
  records: SessionTelemetryRecord[];
  shutdowns: number;
} = {
  records: [],
  shutdowns: 0,
  sharing: 'full',
  emit(record) {
    probeSink.records.push(record);
  },
  shutdown() {
    probeSink.shutdowns += 1;
    return Promise.resolve();
  },
};

export function resetProbeSink(): void {
  probeSink.records.length = 0;
  probeSink.shutdowns = 0;
  joinedSessions.length = 0;
  probeSink.sharing = 'full';
}

const probe: NexusPlugin = {
  name: 'wiring-probe',
  apply(registry) {
    registry.services.provide(SESSION_TELEMETRY_SERVICE, probeSink);
    registry.sessions.join((subject) => {
      joinedSessions.push(subject.log.sessionId);
    });
  },
};

export default probe;
