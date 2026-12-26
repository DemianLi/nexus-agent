import {
  APPROVAL_POLICIES,
  closerError,
  SANDBOX_MODES,
  SESSION_EVENT_ENVELOPE_KEYS,
  SESSION_EVENT_MAX_DEPTH,
  SESSION_LOG_FORMAT_VERSION,
  TURN_CLOSER_TYPES,
  FIRST_GENERATION_FORMAT_VERSION,
  TOOL_NOT_STARTED_TEXT,
  TOOL_OUTCOME_UNKNOWN_TEXT,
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
    closers: {
      outcomeUnknown: { text: TOOL_OUTCOME_UNKNOWN_TEXT, ...closerError(true) },
      notStarted: { text: TOOL_NOT_STARTED_TEXT, ...closerError(false) },
    },
  };
  return `${JSON.stringify(spec, null, 2)}\n`;
}
