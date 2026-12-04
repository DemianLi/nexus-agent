/**
 * `session-log-vectors.json` 在這一側的結果；Rust 那一側是 `native/sandbox-spawner/host/tests/session_log.rs`。
 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SessionCorruptionError, SessionEventUnsupportedError } from '@nexus/core';
import type { SessionEvent, StoredSessionHeader } from '@nexus/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createJsonlSessionStore,
  parseJsonlSessionBody,
  readSessionEntry,
  sessionPathsIn,
} from './jsonl-session-store.js';
import { repositoryRoot } from './repository-root.js';

interface ReadVector {
  readonly name: string;
  readonly body?: string;
  readonly bodyHex?: string;
  readonly events?: number;
  readonly validBytes?: number;
  readonly error?: 'corrupt' | 'unsupported';
}

interface Vectors {
  readonly read: readonly ReadVector[];
  readonly write: {
    readonly header: StoredSessionHeader;
    readonly batches: readonly (readonly SessionEvent[])[];
    readonly file: string;
  };
}

const vectors = JSON.parse(
  await readFile(
    join(repositoryRoot(), 'harness/native/sandbox-spawner/session-log-vectors.json'),
    'utf8',
  ),
) as Vectors;

describe('讀盤判定向量', () => {
  it.each(vectors.read)('$name', (vector) => {
    const body =
      vector.bodyHex === undefined
        ? Buffer.from(vector.body!, 'utf8')
        : Buffer.from(vector.bodyHex, 'hex');
    const parse = (): { events: SessionEvent[]; validBytes: number } =>
      parseJsonlSessionBody('v', body, { version: 56, recovery: 'recoverable' });

    if (vector.error !== undefined) {
      expect(parse).toThrow(
        vector.error === 'corrupt' ? SessionCorruptionError : SessionEventUnsupportedError,
      );
      return;
    }
    const { events, validBytes } = parse();
    expect({ events: events.length, validBytes }).toEqual({
      events: vector.events,
      validBytes: vector.validBytes,
    });
  });
});

describe('寫入向量', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'nexus-vectors-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('這一側的寫入器寫出的整個檔逐位元組相同', async () => {
    const { header, batches, file } = vectors.write;
    const store = createJsonlSessionStore({ rootDir: root });
    const stored = store.create(header);
    for (const batch of batches) await stored.append(batch);
    await stored.close();

    const found: string[] = [];
    for (const entry of await readdir(store.directory, { withFileTypes: true })) {
      const session = await readSessionEntry(store.directory, entry);
      if (session !== undefined) found.push(session.logPath);
    }
    expect(found).toHaveLength(1);
    expect(await readFile(found[0]!, 'utf8')).toBe(file);
  });

  it('另一側寫的前半，這一側接著寫完，整個檔相同', async () => {
    const { header, batches, file } = vectors.write;
    const lines = file.split(/(?<=\n)/);
    const prefix = lines.slice(0, 1 + batches[0]!.length).join('');
    const store = createJsonlSessionStore({ rootDir: root });
    const paths = sessionPathsIn(store.directory, header.id);
    await mkdir(paths.sessionDirectory, { recursive: true });
    await writeFile(paths.log, prefix);
    await writeFile(paths.tombstone, lines[0]!);

    const resumed = await store.resume(header.id);
    expect(resumed.events).toEqual(batches[0]);
    for (const batch of batches.slice(1)) await resumed.stored.append(batch);
    await resumed.stored.close();

    expect(await readFile(paths.log, 'utf8')).toBe(file);
  });
});
