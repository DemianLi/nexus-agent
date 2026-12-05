import {
  APPROVAL_POLICIES,
  SANDBOX_MODES,
  SESSION_EVENT_ENVELOPE_KEYS,
  SESSION_EVENT_MAX_DEPTH,
  SESSION_LOG_FORMAT_VERSION,
  TURN_CLOSER_TYPES,
  FIRST_GENERATION_FORMAT_VERSION,
} from '@nexus/core';

import { HEADER_KEYS, REQUIRED_HEADER_KEYS } from './session-log-validation.js';

export const SESSION_LOG_SPEC_PATH = 'harness/native/sandbox-spawner/session-log-spec.json';

export function renderSessionLogSpec(knownEventTypes: readonly string[]): string {
  const spec = {
    formatVersion: SESSION_LOG_FORMAT_VERSION,
    firstGenerationFormatVersion: FIRST_GENERATION_FORMAT_VERSION,
    maxDepth: SESSION_EVENT_MAX_DEPTH,
    knownEventTypes,
    turnClosers: TURN_CLOSER_TYPES,
    envelopeKeys: [...SESSION_EVENT_ENVELOPE_KEYS],
    requiredHeaderKeys: REQUIRED_HEADER_KEYS,
    headerKeys: HEADER_KEYS,
    approvalPolicies: APPROVAL_POLICIES,
    sandboxModes: SANDBOX_MODES,
  };
  return `${JSON.stringify(spec, null, 2)}\n`;
}
