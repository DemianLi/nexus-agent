/**
 * `read_file` 描述的換法（[#1563](https://github.com/DemianLi/nexus-agent/issues/1563)）：看讀到哪與搜尋說明掛不掛，換基座原文裡指定的片段。
 * 掛進整個 agent、模型實際收到什麼，在 `harness/apps/harness/src/observation.test.ts`、`read-limits-openai.test.ts` 與 `assembly-parity.test.ts`。
 */

import { createFilesystemMiddleware } from 'deepagents';
import { describe, expect, it, vi } from 'vitest';

import { filesystemToolDescriptions } from './fs-tool-descriptions.js';

/** 基座自己建出來的三顆工具的描述（沒有 `customToolDescriptions`）。 */
function baseDescription(name: string): string {
  const { tools } = createFilesystemMiddleware({ backend: {} as never });
  const found = (tools ?? []).find((each) => each.name === name);
  if (found === undefined) throw new Error(`基座沒有 ${name}`);
  return String(found.description);
}

/** 把行號那一句換回基座的原文，剩下的差異才看得出來。 */
function withBaseLinePrefix(read: string): string {
  return read.replace(
    'then a tab, then the source line. The number and the tab are not file content: ' +
      'never include them in `write_file` content or in `edit_file` old_string or new_string.',
    'then two spaces, then the source line. Never include these line-number prefixes when editing.',
  );
}

const READ_FILE_TRIMMED = [
  'Assume any path the user provides is valid',
  'continuation markers',
  'Speculatively batch',
  'An empty file returns a system-reminder warning',
  'Large tool results may be offloaded',
  'multimodal content blocks',
  'Always read a file before editing it.',
];

describe('filesystemToolDescriptions', () => {
  it('讀到哪與搜尋說明都沒掛 → 只換 ls、edit_file、delete、write_file（#3014、#3505）', () => {
    const descriptions = filesystemToolDescriptions({
      readContinuation: false,
      searchDescriptions: false,
    });
    expect(Object.keys(descriptions ?? {}).sort()).toEqual([
      'delete',
      'edit_file',
      'ls',
      'write_file',
    ]);
    expect(descriptions?.ls).not.toContain('ALWAYS');
    expect(descriptions?.edit_file).toContain('You must read the file before editing');
    expect(descriptions?.edit_file).not.toContain('emojis');
    expect(descriptions?.delete).toContain('This cannot be undone');
    expect(descriptions?.delete).not.toContain('one call over deleting each file');
    for (const name of ['ls', 'edit_file', 'delete'] as const) {
      expect(descriptions?.[name]?.length).toBeLessThan(baseDescription(name).length);
    }
  });

  it('write_file 不說「不必先讀」：覆寫沒讀過的既有檔會被拒（#3505）', () => {
    const write =
      filesystemToolDescriptions({ readContinuation: false, searchDescriptions: false })
        .write_file ?? '';
    const base = baseDescription('write_file');
    expect(base).toContain('You do not need to read the file first.');
    expect(write).toBe(base.replace(' You do not need to read the file first.', ''));
  });

  it('讀檔續讀在場 → 只換 read_file 的預設行數（2000）與行號那一句，其餘一字不動', () => {
    const descriptions = filesystemToolDescriptions({
      readContinuation: true,
      searchDescriptions: false,
    });
    expect(Object.keys(descriptions ?? {}).sort()).toEqual([
      'delete',
      'edit_file',
      'ls',
      'read_file',
      'write_file',
    ]);
    const read = descriptions?.read_file ?? '';
    expect(read).toContain('By default, it reads up to 2000 lines');
    expect(read).not.toContain('up to 100 lines');
    const base = baseDescription('read_file');
    for (const fragment of READ_FILE_TRIMMED) {
      expect(base).toContain(fragment);
      expect(read).not.toContain(fragment);
    }
    expect(read).toContain('Use `offset`/`limit` to page through large files');
    expect(read).toContain('For images and PDFs, supply `file_path` only.');
    expect(read.length).toBeLessThan(withBaseLinePrefix(base).length);
  });

  it('講行號的那一句照實際輸出寫 tab，禁止範圍涵蓋 write_file 與 edit_file（#2286）', () => {
    const read =
      filesystemToolDescriptions({ readContinuation: true, searchDescriptions: false })
        ?.read_file ?? '';
    expect(read).toContain('then a tab, then the source line');
    expect(read).toContain('`write_file` content');
    expect(read).toContain('`edit_file` old_string or new_string');
    expect(read).not.toContain('two spaces');
    expect(read).not.toContain('when editing');
  });

  it('基座講行號的那一句改了就拋，不會悄悄兩套說法並存（#2286）', async () => {
    const realBase = Object.fromEntries(
      (createFilesystemMiddleware({ backend: {} as never }).tools ?? []).map((each) => [
        each.name,
        String(each.description),
      ]),
    );
    vi.resetModules();
    vi.doMock('deepagents', async (original) => ({
      ...(await original<typeof import('deepagents')>()),
      createFilesystemMiddleware: () => ({
        tools: [
          { name: 'read_file', description: 'By default, it reads up to 100 lines' },
          ...['ls', 'edit_file', 'delete', 'write_file'].map((name) => ({
            name,
            description: realBase[name] ?? '',
          })),
        ],
      }),
    }));
    try {
      const fresh = await import('./fs-tool-descriptions.js');
      expect(() =>
        fresh.filesystemToolDescriptions({ readContinuation: true, searchDescriptions: false }),
      ).toThrow('找不到「then two spaces');
    } finally {
      vi.doUnmock('deepagents');
      vi.resetModules();
    }
  });

  it('真的交給 createFilesystemMiddleware，建出來的工具就是換過的描述（拿掉 customToolDescriptions 這條就紅）', () => {
    const customToolDescriptions = filesystemToolDescriptions({
      readContinuation: true,
      searchDescriptions: false,
    });
    const { tools } = createFilesystemMiddleware({
      backend: {} as never,
      ...(customToolDescriptions !== undefined && { customToolDescriptions }),
    });
    const byName = Object.fromEntries(
      (tools ?? []).map((each) => [each.name, String(each.description)]),
    );
    expect(byName['read_file']).toBe(customToolDescriptions?.read_file);
    expect(byName['write_file']).toBe(customToolDescriptions?.write_file);
    expect(byName['edit_file']).toBe(customToolDescriptions?.edit_file);
    expect(byName['grep']).toBe(baseDescription('grep'));
  });

  it('行數上限來自 tool-fs 設定：read_file 描述寫那個數字，其餘一字不動', () => {
    const descriptions = filesystemToolDescriptions(
      { readContinuation: true, searchDescriptions: false },
      {
        readLimit: 500,
      },
    );
    const read = descriptions?.read_file ?? '';
    expect(read).toContain('By default, it reads up to 500 lines');
    expect(read).not.toContain('up to 2000 lines');
  });
});

describe('filesystemToolDescriptions：grep 講正規式（#1605）', () => {
  it('grep 的 middleware 不在 → 不換（描述不能比 backend 的行為先講）', () => {
    expect(
      filesystemToolDescriptions({ readContinuation: true, searchDescriptions: false }),
    ).not.toHaveProperty('grep');
  });

  it('在場 → 開頭講字面的那兩段換掉，基座講 /large_tool_results/ 的那一句不留（#3014）', () => {
    const descriptions = filesystemToolDescriptions({
      readContinuation: false,
      searchDescriptions: true,
    });
    expect(Object.keys(descriptions ?? {}).sort()).toEqual([
      'delete',
      'edit_file',
      'glob',
      'grep',
      'ls',
      'write_file',
    ]);
    const grep = descriptions?.grep ?? '';
    expect(grep.startsWith('Search file contents with a ripgrep regular expression.')).toBe(true);
    expect(grep).toContain('/conversation_history/');
    expect(grep).not.toContain('foo|bar');
    expect(grep).not.toContain('LITERAL');
    expect(grep).not.toContain('NOT regex');
    const base = baseDescription('grep');
    expect(base).toContain('/large_tool_results/');
    expect(grep).not.toContain('/large_tool_results/');
    expect(grep.endsWith('Returns matching files or content per `output_mode`.')).toBe(true);
  });

  it('真的交給 createFilesystemMiddleware，建出來的 grep 就是換過的描述；其他工具仍是基座的', () => {
    const customToolDescriptions = filesystemToolDescriptions({
      readContinuation: false,
      searchDescriptions: true,
    });
    const { tools } = createFilesystemMiddleware({
      backend: {} as never,
      ...(customToolDescriptions !== undefined && { customToolDescriptions }),
    });
    const byName = Object.fromEntries(
      (tools ?? []).map((each) => [each.name, String(each.description)]),
    );
    expect(byName['grep']).toBe(customToolDescriptions?.grep);
    expect(byName['glob']).toBe(customToolDescriptions?.glob);
    expect(byName['read_file']).toBe(baseDescription('read_file'));
  });
});

describe('filesystemToolDescriptions：glob 講 rg 的語意（#1605）', () => {
  it('不在 → 不換', () => {
    expect(
      filesystemToolDescriptions({ readContinuation: true, searchDescriptions: false }),
    ).not.toHaveProperty('glob');
  });

  it('在場 → 只換第一句（新的第一句：不含目錄、含隱藏與被 ignore 的檔、照修改時間），基座講 `*`／`**`／`?` 的一段原樣留著', () => {
    const glob =
      filesystemToolDescriptions({ readContinuation: false, searchDescriptions: true })?.glob ?? '';
    expect(
      glob.startsWith(
        'Find files, not directories, whose paths match a glob pattern, including hidden and ignored files.',
      ),
    ).toBe(true);
    expect(glob).toContain('modification-time order');
    const base = baseDescription('glob');
    const tail = base.slice(base.indexOf('\n\n'));
    expect(glob.endsWith(tail)).toBe(true);
    expect(tail).toContain('Supports `*`');
  });
});
