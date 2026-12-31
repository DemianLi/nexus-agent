/**
 * per-thread 整合測試：部署方自己寫的舊插件（`fixtures/frozen-plugin/`）在現在的底座上，經真的監督行程、組合行程與對話行程還能用；
 * 要的宿主服務版本對不上時，對話與日誌是什麼樣子。怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 *
 * 插件複製到 repo 外的暫存目錄才掛：它要是 import 了 repo 的東西，在那裡解析不到。
 */

import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ToolEntry } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { COMPOSITION, replies, SUPERVISOR, turn, usePerThread } from './per-thread.fixture.js';
import type { Running } from './per-thread.fixture.js';
import type { ScriptedTurn } from './scripted-model.js';

const { start, clientOf, temps } = usePerThread();

const FROZEN = fileURLToPath(
  new URL('./fixtures/frozen-plugin/acme-notes-0.1.0.mjs', import.meta.url),
);

const note = (line: string): ScriptedTurn => ({
  content: '',
  toolCalls: [{ name: 'acme_note', args: { path: '/notes.txt', line } }],
});

/** 起一台組合模式、帶工作區的 serve，清單多一列 `source` 這份插件。 */
async function startWith(source: string, turns: readonly ScriptedTurn[]): Promise<Running> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'nexus-per-thread-frozen-')));
  temps.trackTemp(dir);
  const workspace = join(dir, 'workspace');
  await mkdir(workspace);
  const module = join(dir, 'acme-notes.mjs');
  await writeFile(module, source, { mode: 0o600 });
  const rows = [
    '- insert:',
    '    - id: acme-notes',
    `      name: '${module}'`,
    '      config:',
    "        signature: '（王小姐）'",
    '',
  ].join('\n');
  return start(turns, rows, undefined, [], {
    dir,
    composition: true,
    serveArgs: ['--workspace', workspace],
  });
}

describe.skipIf(SUPERVISOR === undefined || COMPOSITION === undefined)(
  'per-thread：部署方的舊插件（#4697）',
  () => {
    it('凍結的舊插件還能用：設定進得去，工具寫得進這條 thread 的工作區，結果觀察者與命令都叫得到', async () => {
      const running = await startWith(await readFile(FROZEN, 'utf8'), [
        note('第一行'),
        note('第二行'),
        { content: '記好了。' },
      ]);
      const client = await clientOf(await running.loginUrl(1));

      const state = await turn(client, 'thread-frozen', '記兩行');
      expect(replies(state)).toContain('記好了。');
      const calls = state.entries.filter((entry): entry is ToolEntry => entry.kind === 'tool');
      expect(calls.map(({ name, status }) => ({ name, status }))).toEqual([
        { name: 'acme_note', status: 'done' },
        { name: 'acme_note', status: 'done' },
      ]);
      const [first, second] = calls.map(
        ({ text }) => JSON.parse(text ?? '') as Record<string, unknown>,
      );
      const root = String(second?.['workspaceRoot']);
      expect(root.startsWith(join(running.home, 'thread-roots'))).toBe(true);
      const same = {
        threadId: 'thread-frozen',
        sessionId: 'thread-frozen',
        hasContainment: true,
        hasWorkspace: true,
        workspaceRoot: root,
        sameRootForThread: root,
      };
      const written = '第一行（王小姐）\n第二行（王小姐）\n';
      expect(first).toEqual({ ...same, callId: 'call_1_0', text: '第一行（王小姐）\n' });
      expect(second).toEqual({ ...same, callId: 'call_2_0', text: written });
      expect(await readFile(join(root, 'notes.txt'), 'utf8')).toBe(written);

      expect(await client.slashRun('thread-frozen', '/acme-notes 最近')).toMatchObject({
        kind: 'success',
        text: 'thread-frozen 最近：call_2_0 第二行 成功',
      });
      expect(running.log()).toContain('acme-notes 掛上，署名「（王小姐）」');
    }, 180_000);

    /** 記錄現況：啟動只警告，之後的每一條新對話都開不起來，不是只少那一列。 */
    it('要的宿主服務版本不合：serve 起得來，新對話開不了；日誌指名那一列、那個服務與兩邊的版本', async () => {
      const source = await readFile(FROZEN, 'utf8');
      const tooOld = source.replace("token: 'fs', range: '^2.0.0'", "token: 'fs', range: '^1.0.0'");
      expect(tooOld).not.toBe(source);
      const running = await startWith(tooOld, [{ content: '不該答得出來。' }]);
      const client = await clientOf(await running.loginUrl(1));

      const warned = running
        .log()
        .split('\n')
        .find((line) => line.includes('  acme-notes（'));
      expect(warned).toMatch(/服務 fs 是 \^1\.0\.0，fs 提供的是 \d+\.\d+\.\d+/u);

      for (const thread of ['thread-old-1', 'thread-old-2']) {
        await expect(turn(client, thread, '你好')).rejects.toMatchObject({
          name: 'WireRejectedError',
          code: 'unknown_error',
          serverMessage: '這條 thread 建不起來，原因記在 serve 的日誌。',
        });
        await expect
          .poll(() => running.log().split(`[thread] "${thread}" 建不起來`)[1])
          .toContain('沒有穩定成 ACTIVE：acme-notes');
      }
      // 對話開不了的那一段只指名列；服務與版本在組合行程自己的那一行。
      expect(running.log()).toMatch(
        /ContractMismatch \{[^\n]*name: "acme-notes", service: "fs", range: "\^1\.0\.0"/u,
      );
    }, 180_000);
  },
);
