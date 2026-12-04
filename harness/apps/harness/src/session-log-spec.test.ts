import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  collectSessionEventTypes,
  EVENT_CATALOG_ROOTS,
  KNOWN_EVENT_TYPES_REGENERATE,
} from './known-event-types-catalog.js';
import { repositoryRoot } from './repository-root.js';
import { renderSessionLogSpec, SESSION_LOG_SPEC_PATH } from './session-log-spec.js';

describe('和 Rust 寫入端共用的表', () => {
  const root = repositoryRoot();

  it(`已提交的 JSON 沒過期（過期了跑：${KNOWN_EVENT_TYPES_REGENERATE}）`, () => {
    const { events } = collectSessionEventTypes(root, EVENT_CATALOG_ROOTS);
    expect(readFileSync(join(root, SESSION_LOG_SPEC_PATH), 'utf8')).toBe(
      renderSessionLogSpec(events.map((event) => event.name)),
    );
  });
});
