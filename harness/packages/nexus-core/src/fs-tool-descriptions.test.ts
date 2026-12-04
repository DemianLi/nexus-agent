/**
 * 檔案工具描述的換法（[#1563](https://github.com/DemianLi/nexus-agent/issues/1563)、[#3515](https://github.com/DemianLi/nexus-agent/issues/3515)）。
 * 掛進整個 agent、模型實際收到什麼，在 `harness/apps/harness/src/observation.test.ts`、`read-limits-openai.test.ts` 與 `assembly-parity.test.ts`。
 */

import { createFilesystemMiddleware } from 'deepagents';
import { describe, expect, it, vi } from 'vitest';

import { BASE_DESCRIPTION_HEADS, filesystemToolDescriptions } from './fs-tool-descriptions.js';

/** 基座自己建出來的工具描述（沒有 `customToolDescriptions`）。 */
function baseDescription(name: string): string {
  const { tools } = createFilesystemMiddleware({ backend: {} as never });
  const found = (tools ?? []).find((each) => each.name === name);
  if (found === undefined) throw new Error(`基座沒有 ${name}`);
  return String(found.description);
}

const all = () => filesystemToolDescriptions({ readContinuation: true, searchDescriptions: true });

describe('filesystemToolDescriptions', () => {
  it('升版絆索：基座各工具描述的第一句還是我們對照的那一句', () => {
    for (const [name, head] of Object.entries(BASE_DESCRIPTION_HEADS)) {
      expect(baseDescription(name).startsWith(head), name).toBe(true);
    }
  });

  it('read_file、grep、glob 只在對應的 middleware 在場時換（描述不能比行為先講）', () => {
    const off = filesystemToolDescriptions({ readContinuation: false, searchDescriptions: false });
    expect(Object.keys(off).sort()).toEqual(['delete', 'edit_file', 'ls', 'write_file']);
    const read = filesystemToolDescriptions({ readContinuation: true, searchDescriptions: false });
    expect(read).toHaveProperty('read_file');
    expect(read).not.toHaveProperty('grep');
    const search = filesystemToolDescriptions({
      readContinuation: false,
      searchDescriptions: true,
    });
    expect(search).toHaveProperty('grep');
    expect(search).toHaveProperty('glob');
    expect(search).not.toHaveProperty('read_file');
  });

  it('每一支都比基座短', () => {
    for (const [name, text] of Object.entries(all())) {
      expect(text.length, name).toBeLessThan(baseDescription(name).length + 80);
    }
  });

  it('相似工具互相指明分工', () => {
    const d = all();
    expect(d.ls).toContain('glob');
    expect(d.ls).toContain('grep');
    expect(d.glob).toContain('grep');
    expect(d.grep).toContain('glob');
    expect(d.grep).toContain('read_file');
    expect(d.read_file).toContain('grep');
    expect(d.write_file).toContain('edit_file');
    // 覆寫沒讀過的既有檔會被拒，描述不能說不必先讀（#3505）。
    expect(d.write_file).not.toMatch(/read the file first/iu);
  });

  it('行號照實際輸出寫 tab，禁止範圍涵蓋 write_file 與 edit_file（#2286）', () => {
    const read = all().read_file ?? '';
    expect(read).toContain('a tab');
    expect(read).toContain('`write_file`');
    expect(read).toContain('`edit_file`');
    expect(read).not.toContain('two spaces');
  });

  it('行數上限來自 tool-fs 設定（#1605）', () => {
    expect(all().read_file).toContain('up to 2000 lines');
    expect(
      filesystemToolDescriptions(
        { readContinuation: true, searchDescriptions: false },
        { readLimit: 500 },
      ).read_file,
    ).toContain('up to 500 lines');
  });

  it('grep 講正規式與 conversation_history 的例外，不留基座的字面說法（#1605、#3014）', () => {
    const grep = all().grep ?? '';
    expect(grep).toContain('ripgrep regular expression');
    expect(grep).toContain('/conversation_history/');
    expect(grep).not.toMatch(/LITERAL|NOT regex|large_tool_results/);
  });

  it('基座第一句改了就拋', async () => {
    vi.resetModules();
    vi.doMock('deepagents', async (original) => ({
      ...(await original<typeof import('deepagents')>()),
      createFilesystemMiddleware: () => ({ tools: [{ name: 'ls', description: '改過的' }] }),
    }));
    try {
      const fresh = await import('./fs-tool-descriptions.js');
      expect(() =>
        fresh.filesystemToolDescriptions({ readContinuation: false, searchDescriptions: false }),
      ).toThrow('ls 工具描述不是預期的樣子');
    } finally {
      vi.doUnmock('deepagents');
      vi.resetModules();
    }
  });

  it('真的交給 createFilesystemMiddleware，建出來的工具就是換過的描述', () => {
    const customToolDescriptions = all();
    const { tools } = createFilesystemMiddleware({ backend: {} as never, customToolDescriptions });
    const byName = Object.fromEntries(
      (tools ?? []).map((each) => [each.name, String(each.description)]),
    );
    for (const [name, text] of Object.entries(customToolDescriptions)) {
      expect(byName[name], name).toBe(text);
    }
  });
});
