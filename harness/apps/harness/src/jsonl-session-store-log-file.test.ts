/** `readSessionLogFile`：會話日誌下載拿的那一份（#3946）。 */

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

import { SESSION_LOG_FORMAT_VERSION } from '@nexus/core';
import { describe, expect, it } from 'vitest';

import { readSessionLogFile } from './jsonl-session-store.js';
import { writeGenerationFile } from './session-files.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const { tempDir } = useTempDirs();

describe('readSessionLogFile', () => {
  it('回目前那個世代的檔：位元組跟磁碟上相同，檔名帶版號', async () => {
    const directory = tempDir('nexus-log-file-');
    await writeGenerationFile(directory, 't1', SESSION_LOG_FORMAT_VERSION - 1, '{"old":1}\n');
    const current = await writeGenerationFile(
      directory,
      't1',
      SESSION_LOG_FORMAT_VERSION,
      '{"type":"turn/start","seq":0}\n{"type":"user/message","seq":1,"data":"中文"}\n',
    );
    const file = await readSessionLogFile(directory, 't1');
    expect(file?.fileName).toBe(basename(current));
    expect(file?.fileName).toBe(`session.v${SESSION_LOG_FORMAT_VERSION}.jsonl`);
    expect(Buffer.from(file?.bytes ?? []).equals(readFileSync(current))).toBe(true);
  });

  it('沒有這一份：undefined', async () => {
    expect(await readSessionLogFile(tempDir('nexus-log-file-'), 'nope')).toBeUndefined();
  });
});
