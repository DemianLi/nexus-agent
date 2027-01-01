/** 哪裡起哪一支 serve 入口，與產物收哪些檔。 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { EMBED_SERVE_ENTRY } from './eval/embed-serve.js';
import { MEASURED_SERVE_ENTRY } from './measure/ws-deflate.js';
import { spawnServe, stopServe } from './spawn-serve.js';

describe('serve 的入口', () => {
  it('eval 與量測起行程內的測試入口', () => {
    expect(EMBED_SERVE_ENTRY).toMatch(/[/\\]src[/\\]serve-in-process\.ts$/u);
    expect(MEASURED_SERVE_ENTRY).toMatch(/[/\\]lib[/\\]serve-in-process\.js$/u);
  });

  it('產物的 files 排除測試入口', () => {
    const { files } = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { files: string[] };
    expect(files).toContain('!lib/serve-in-process.js');
  });

  it('測試入口帶 --help：印用法、以 0 結束', async () => {
    const child = spawnServe(
      [
        '--import',
        'tsx',
        fileURLToPath(new URL('./serve-in-process.ts', import.meta.url)),
        '--help',
      ],
      { cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...process.env } },
    );
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    const timer = setTimeout(() => void stopServe(child), 30_000);
    const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
    clearTimeout(timer);
    expect(output).toContain('用法：');
    expect(code).toBe(0);
  }, 45_000);
});
