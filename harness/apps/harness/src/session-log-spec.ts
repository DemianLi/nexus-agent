/**
 * Rust 寫入端（`native/sandbox-spawner/host/src/session_log`）和這一側共用的表。生成的 JSON 由
 * `gen-known-event-types` 一起寫出，新鮮度由 `session-log-spec.test.ts` 驗。
 *
 * @module
 */

import {
  SESSION_EVENT_ENVELOPE_KEYS,
  SESSION_EVENT_MAX_DEPTH,
  SESSION_LOG_FORMAT_VERSION,
  TURN_CLOSER_TYPES,
} from '@nexus/core';

import { HEADER_KEYS, REQUIRED_HEADER_KEYS } from './session-log-validation.js';

export const SESSION_LOG_SPEC_PATH = 'harness/native/sandbox-spawner/session-log-spec.json';

/** @param knownEventTypes - 掃原始碼得到的種類，不拿 `@nexus/core` 編進去的那份：生成器同一趟才在改它。 */
export function renderSessionLogSpec(knownEventTypes: readonly string[]): string {
  const spec = {
    formatVersion: SESSION_LOG_FORMAT_VERSION,
    maxDepth: SESSION_EVENT_MAX_DEPTH,
    knownEventTypes,
    turnClosers: TURN_CLOSER_TYPES,
    envelopeKeys: [...SESSION_EVENT_ENVELOPE_KEYS],
    requiredHeaderKeys: REQUIRED_HEADER_KEYS,
    headerKeys: HEADER_KEYS,
  };
  return `${JSON.stringify(spec, null, 2)}\n`;
}
