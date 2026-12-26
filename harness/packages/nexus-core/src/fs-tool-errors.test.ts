/**
 * 檔案工具失敗標成錯誤的那一層自己的邏輯——把監聽者掛進 `tools/execute`，直接餵一個假 `handler`，`handler` 照基座
 * 檔案工具的樣子叫包過的 backend、把結果包成狀態成功的 ToolMessage。「fold 有沒有把它打底進去、
 * 排在哪」在 `fold.test.ts`；「掛進真的 agent、真的 fence 之後」在 `harness/apps/harness/src/fs-tool-errors.test.ts`。
 */

import { ToolMessage } from '@langchain/core/messages';
import { describe, expect, it } from 'vitest';
import { EventBus } from './events.js';
import { wrapperOf } from './hooks.fixture.js';
import {
  currentToolCallSignal,
  fsToolErrorsListener,
  FS_SANDBOX_DENIED,
  noteSandboxDenial,
  noteSearchError,
  noteSearchSkipped,
  recordBackendOutcomes,
  SEARCH_INVALID_PATTERN,
} from './fs-tool-errors.js';
import { markToolError, toolErrorOf } from './tool-events.js';
import { createToolExecuteMiddleware } from './tool-pipeline.js';
import type { PipelineResult } from './tool-pipeline.js';

/** 正式組裝裡它住的位置：`tools/execute` 的內層。 */
function createFsToolErrorsMiddleware(): unknown {
  return createToolExecuteMiddleware(undefined, { inner: [fsToolErrorsListener] });
}

function requestFor(name: string, id = 'call-1'): unknown {
  return { toolCall: { name, args: {}, id }, state: {}, runtime: {} };
}

/** 基座把工具回的東西包成的那則訊息——**狀態成功**，就算內容是錯誤。 */
function asToolMessage(content: ToolMessage['content'], name: string, id = 'call-1'): ToolMessage {
  return new ToolMessage({ content, tool_call_id: id, name });
}

/**
 * 一個假 backend。`#files` 是私有欄位：包過之後方法要以原物件為 `this` 才讀得到它。
 * `/deny/` 底下的變更照 fence 的樣子回報拒絕，`/broken` 照基座的樣子回一個一般錯誤。
 */
class FakeBackend {
  readonly routePrefixes = ['/memories/'];
  #files = new Map<string, string>();

  async write(path: string, content: string): Promise<{ path?: string; error?: string }> {
    if (path.startsWith('/deny/')) {
      noteSandboxDenial();
      return { error: `[containment] 拒絕 write "${path}"` };
    }
    if (path === '/broken') return { error: `Failed to write to ${path}` };
    this.#files.set(path, content);
    return { path };
  }

  async read(path: string): Promise<{ content?: string; error?: string }> {
    const content = this.#files.get(path);
    return content === undefined ? { error: `File '${path}' not found` } : { content };
  }

  async ls(path: string): Promise<{ files?: string[]; error?: string }> {
    return path === '/a-file' ? { error: 'not a directory' } : { files: [] };
  }

  async delete(path: string): Promise<{ path?: string; error?: string }> {
    if (path.startsWith('/deny/')) {
      noteSandboxDenial();
      return { error: `[containment] 拒絕 delete "${path}"` };
    }
    return { path };
  }

  size(): number {
    return this.#files.size;
  }
}

describe('檔案工具的失敗標成錯誤', () => {
  const wrap = wrapperOf(createFsToolErrorsMiddleware());

  it('主要方法回錯：換成錯誤，模型看到的字補上 `Error: `、不帶碼', async () => {
    const backend = recordBackendOutcomes(new FakeBackend());
    const result = (await wrap(requestFor('write_file'), async () => {
      const out = await backend.write('/broken', 'x');
      return asToolMessage(out.error ?? 'ok', 'write_file');
    })) as ToolMessage;
    expect(result.status).toBe('error');
    expect(result.content).toBe('Error: Failed to write to /broken');
    expect(result.tool_call_id).toBe('call-1');
    expect(result.name).toBe('write_file');
    expect(toolErrorOf(result)).toBeUndefined();
  });

  it('fence 擋下：帶 `FS_SANDBOX_DENIED`', async () => {
    const backend = recordBackendOutcomes(new FakeBackend());
    const result = (await wrap(requestFor('write_file'), async () => {
      const out = await backend.write('/deny/x', 'x');
      return asToolMessage(out.error ?? 'ok', 'write_file');
    })) as ToolMessage;
    expect(result.status).toBe('error');
    expect(result.content).toBe('Error: [containment] 拒絕 write "/deny/x"');
    expect(toolErrorOf(result)).toEqual({ name: 'FsError', code: FS_SANDBOX_DENIED });
  });

  it('`read_file` 那種文字塊的內容原樣保留', async () => {
    const backend = recordBackendOutcomes(new FakeBackend());
    const blocks = [{ type: 'text' as const, text: "Error: File '/nope' not found" }];
    const result = (await wrap(requestFor('read_file'), async () => {
      await backend.read('/nope');
      return asToolMessage(blocks, 'read_file');
    })) as ToolMessage;
    expect(result.status).toBe('error');
    expect(result.content).toEqual(blocks);
  });

  it('同名工具回文字塊陣列、開頭不是 `Error`：補上前綴，併成一個文字塊（非文字塊不留）', async () => {
    // 基座的 `read_file` 失敗都以 `Error: ` 開頭，碰不到這一格；換掉同名工具、回陣列的才會。
    const backend = recordBackendOutcomes(new FakeBackend());
    const blocks = [
      { type: 'text' as const, text: "File '/nope' not found" },
      { type: 'image', mimeType: 'image/png', data: 'AA==' },
    ];
    const result = (await wrap(requestFor('read_file'), async () => {
      await backend.read('/nope');
      return asToolMessage(blocks, 'read_file');
    })) as ToolMessage;
    expect(result.status).toBe('error');
    expect(result.content).toEqual([{ type: 'text', text: "Error: File '/nope' not found" }]);
  });

  it('基座自己寫成錯誤的字不補前綴：`ls` 的 `Error listing files: …` 不會變成 `Error: Error …`', async () => {
    const backend = recordBackendOutcomes(new FakeBackend());
    const result = (await wrap(requestFor('ls'), async () => {
      const out = await backend.ls('/a-file');
      return asToolMessage(`Error listing files: ${out.error ?? ''}`, 'ls');
    })) as ToolMessage;
    expect(result.status).toBe('error');
    expect(result.content).toBe('Error listing files: not a directory');
  });

  it('成功的原樣放行——連「一個都沒找到」那種成功也是', async () => {
    const backend = recordBackendOutcomes(new FakeBackend());
    const written = asToolMessage("Successfully wrote to '/a'", 'write_file');
    expect(
      await wrap(requestFor('write_file'), async () => {
        await backend.write('/a', 'x');
        return written;
      }),
    ).toBe(written);
    const empty = asToolMessage('No files found in /', 'ls');
    expect(
      await wrap(requestFor('ls'), async () => {
        await backend.ls('/');
        return empty;
      }),
    ).toBe(empty);
  });

  it('**只看主要那個方法**：`delete` 先 `ls` 探一下回的錯是它的判斷依據，不是失敗', async () => {
    const backend = recordBackendOutcomes(new FakeBackend());
    const deleted = asToolMessage('Deleted /a-file', 'delete');
    const result = await wrap(requestFor('delete'), async () => {
      await backend.ls('/a-file');
      await backend.delete('/a-file');
      return deleted;
    });
    expect(result).toBe(deleted);
  });

  it('已經是錯誤的：沒有碼要補就原樣交出，fence 擋的換一則帶碼、補上前綴的', async () => {
    const backend = recordBackendOutcomes(new FakeBackend());
    const baseError = new ToolMessage({
      content: 'Error deleting',
      tool_call_id: 'call-1',
      name: 'delete',
      status: 'error',
    });
    // 一般失敗（這裡用一個假的 backend 錯誤撐起「主要方法失敗」）。
    const failing = recordBackendOutcomes({
      delete: async () => ({ error: 'Error deleting' }),
    });
    expect(
      await wrap(requestFor('delete'), async () => {
        await failing.delete();
        return baseError;
      }),
    ).toBe(baseError);

    const denied = (await wrap(requestFor('delete'), async () => {
      const out = await backend.delete('/deny/x');
      return new ToolMessage({
        content: out.error ?? '',
        tool_call_id: 'call-1',
        name: 'delete',
        status: 'error',
      });
    })) as ToolMessage;
    expect(denied.status).toBe('error');
    expect(denied.content).toBe('Error: [containment] 拒絕 delete "/deny/x"');
    expect(toolErrorOf(denied)?.code).toBe(FS_SANDBOX_DENIED);
  });

  it('平行的兩次呼叫各記各的：一顆失敗不會把另一顆標成錯誤', async () => {
    const backend = recordBackendOutcomes(new FakeBackend());
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const failing = wrap(requestFor('write_file', 'call-f'), async () => {
      const out = await backend.write('/deny/x', 'x');
      await gate;
      return asToolMessage(out.error ?? 'ok', 'write_file', 'call-f');
    });
    const succeeding = wrap(requestFor('write_file', 'call-s'), async () => {
      await gate;
      await backend.write('/fine', 'x');
      return asToolMessage("Successfully wrote to '/fine'", 'write_file', 'call-s');
    });
    release();
    const [bad, good] = (await Promise.all([failing, succeeding])) as ToolMessage[];
    expect(bad?.status).toBe('error');
    expect(toolErrorOf(bad)?.code).toBe(FS_SANDBOX_DENIED);
    expect(good?.status).not.toBe('error');
    expect(toolErrorOf(good)).toBeUndefined();
  });

  it('不是檔案工具、而且回成功的呼叫不動——就算它在底下碰了 backend、fence 也喊了拒絕', async () => {
    const backend = recordBackendOutcomes(new FakeBackend());
    const message = asToolMessage('done', 'task');
    expect(
      await wrap(requestFor('task'), async () => {
        await backend.write('/deny/x', 'x');
        return message;
      }),
    ).toBe(message);
    expect(toolErrorOf(message)).toBeUndefined();
  });
});

/**
 * #316：plugin 工具（`submit_record`）走的是**沒包過**的同一個 fence，自己組錯誤訊息。碼補在它那則
 * 上，文字、狀態、實例都不換——那是工具自己的。
 */
describe('fence 擋下非檔案工具：只補碼', () => {
  const wrap = wrapperOf(createFsToolErrorsMiddleware());
  const plain = new FakeBackend();

  function refusal(content: string): ToolMessage {
    return new ToolMessage({
      content,
      tool_call_id: 'call-1',
      name: 'submit_record',
      status: 'error',
    });
  }

  it('工具回了錯誤、fence 喊過拒絕：補上 `FS_SANDBOX_DENIED`，字與狀態不動', async () => {
    const message = refusal('Error: 寫不進 "/deny/x"：[containment] 拒絕 write "/deny/x"');
    const result = (await wrap(requestFor('submit_record'), async () => {
      await plain.write('/deny/x', 'x');
      return message;
    })) as ToolMessage;
    expect(result.content).toBe('Error: 寫不進 "/deny/x"：[containment] 拒絕 write "/deny/x"');
    expect(result.status).toBe('error');
    expect(result.tool_call_id).toBe(message.tool_call_id);
    expect(toolErrorOf(result)).toEqual({ name: 'FsError', code: FS_SANDBOX_DENIED });
  });

  it('內容是文字塊陣列：補碼之後仍是同樣的陣列', async () => {
    const blocks = [{ type: 'text', text: 'Error: 寫不進 "/deny/y"' }];
    const message = new ToolMessage({
      content: blocks,
      tool_call_id: 'call-1',
      name: 'submit_record',
      status: 'error',
    });
    const result = (await wrap(requestFor('submit_record'), async () => {
      await plain.write('/deny/y', 'x');
      return message;
    })) as ToolMessage;
    expect(result.content).toEqual(blocks);
    expect(toolErrorOf(result)).toEqual({ name: 'FsError', code: FS_SANDBOX_DENIED });
  });

  it('對照：同一顆工具的一般失敗（fence 沒喊）不帶碼', async () => {
    const message = refusal('Error: 寫不進 "/broken"：Failed to write to /broken');
    await wrap(requestFor('submit_record'), async () => {
      await plain.write('/broken', 'x');
      return message;
    });
    expect(toolErrorOf(message)).toBeUndefined();
  });

  it('已經有碼的不蓋掉', async () => {
    const message = markToolError(refusal('Error: 另一種失敗'), { name: 'X', code: 'OTHER' });
    await wrap(requestFor('submit_record'), async () => {
      await plain.write('/deny/x', 'x');
      return message;
    });
    expect(toolErrorOf(message)).toEqual({ name: 'X', code: 'OTHER' });
  });

  it('上一次的拒絕不會漏到下一次：每一顆呼叫各一份記錄', async () => {
    await wrap(requestFor('submit_record', 'call-a'), async () => {
      await plain.write('/deny/x', 'x');
      return refusal('Error: 第一次');
    });
    const second = refusal('Error: 第二次');
    await wrap(requestFor('submit_record', 'call-b'), async () => second);
    expect(toolErrorOf(second)).toBeUndefined();
  });
});

describe('包過的 backend', () => {
  it('轉交的是同一個實例：私有欄位讀得到、非方法的屬性照讀、不在任何呼叫裡也照常運作', async () => {
    const inner = new FakeBackend();
    const backend = recordBackendOutcomes(inner);
    await backend.write('/a', 'x');
    expect(inner.size()).toBe(1);
    expect(backend.size()).toBe(1);
    expect(backend.routePrefixes).toEqual(['/memories/']);
    expect(backend).toBeInstanceOf(FakeBackend);
    // 不在任何一次工具呼叫裡：fence 喊拒絕也不拋。
    expect(await backend.write('/deny/x', 'x')).toEqual({
      error: '[containment] 拒絕 write "/deny/x"',
    });
  });
});

describe('搜尋失敗的碼與這一次呼叫的取消訊號（#1532）', () => {
  const wrap = wrapperOf(createFsToolErrorsMiddleware());

  /** 一個會把 grep 的失敗回成 `{ error }` 的假 backend，回之前先記下搜尋碼。 */
  const failingGrep = {
    async grep(): Promise<{ error: string }> {
      noteSearchError(SEARCH_INVALID_PATTERN);
      return { error: 'grep pattern rejected by ripgrep: bad glob' };
    },
  };

  it('grep 回錯並記了搜尋碼：錯誤帶 SearchError 與碼，模型看到的字補上 `Error: `', async () => {
    const backend = recordBackendOutcomes(failingGrep);
    const result = (await wrap(requestFor('grep'), async () => {
      const out = await backend.grep();
      return asToolMessage(out.error, 'grep');
    })) as ToolMessage;
    expect(result.status).toBe('error');
    expect(result.content).toBe('Error: grep pattern rejected by ripgrep: bad glob');
    expect(toolErrorOf(result)).toEqual({ name: 'SearchError', code: SEARCH_INVALID_PATTERN });
  });

  it('沒有記搜尋碼的 grep 錯誤：仍是錯誤，不帶碼', async () => {
    const backend = recordBackendOutcomes({
      async grep(): Promise<{ error: string }> {
        return { error: 'something else' };
      },
    });
    const result = (await wrap(requestFor('grep'), async () => {
      const out = await backend.grep();
      return asToolMessage(out.error, 'grep');
    })) as ToolMessage;
    expect(result.status).toBe('error');
    expect(toolErrorOf(result)).toBeUndefined();
  });

  it('不在工具呼叫裡時 noteSearchError 什麼都不做', () => {
    expect(() => noteSearchError(SEARCH_INVALID_PATTERN)).not.toThrow();
  });

  it('currentToolCallSignal：工具呼叫裡是 request.runtime.signal，沒有訊號與在外面都是 undefined', async () => {
    const controller = new AbortController();
    let inside: AbortSignal | undefined;
    await wrap(
      {
        toolCall: { name: 'grep', args: {}, id: 'c' },
        state: {},
        runtime: { signal: controller.signal },
      },
      async () => {
        inside = currentToolCallSignal();
        return asToolMessage('ok', 'grep');
      },
    );
    expect(inside).toBe(controller.signal);

    let without: AbortSignal | undefined = controller.signal;
    await wrap(requestFor('grep'), async () => {
      without = currentToolCallSignal();
      return asToolMessage('ok', 'grep');
    });
    expect(without).toBeUndefined();
    expect(currentToolCallSignal()).toBeUndefined();
  });
});

describe('搜尋成功但有路徑讀不到：把「略過幾條」接在結果後面（#1704）', () => {
  const wrap = wrapperOf(createFsToolErrorsMiddleware());
  const sentence = (n: number, was = 'paths were'): string =>
    `${String(n)} ${was} unreadable (permission denied) and skipped; results cover only the readable files`;

  /** 一次工具呼叫：backend 先記幾次（每一次是一個 backend 呼叫略過的條數），基座排好 `content` 交回來。 */
  const call = async (
    tool: string,
    content: ToolMessage['content'],
    noted: readonly number[] = [2],
  ): Promise<ToolMessage> =>
    (await wrap(requestFor(tool), async () => {
      for (const count of noted) noteSearchSkipped(count);
      return asToolMessage(content, tool);
    })) as ToolMessage;

  it('grep 與 glob 的成功結果：空一行、包括號接在最後，其餘每一格不動', async () => {
    for (const tool of ['grep', 'glob']) {
      const result = await call(tool, 'Found 1 match\n\n/a.log:\n  1: needle');
      expect(result.content).toBe(`Found 1 match\n\n/a.log:\n  1: needle\n\n(${sentence(2)})`);
      expect(result.tool_call_id).toBe('call-1');
      expect(result.name).toBe(tool);
    }
  });

  it('單數：1 條是 `1 path was`', async () => {
    expect((await call('grep', 'x', [1])).content).toBe(`x\n\n(${sentence(1, 'path was')})`);
  });

  it('一次工具呼叫裡記多次（CompositeBackend 依序搜預設與每條 route）：數字累加，後面的不蓋掉前面的', async () => {
    expect((await call('grep', 'x', [2, 1, 3])).content).toBe(`x\n\n(${sentence(6)})`);
  });

  it('文字塊陣列：仍是陣列，那句併進同一個文字塊', async () => {
    const result = await call('grep', [{ type: 'text', text: 'Found 1 match' }]);
    expect(result.content).toEqual([{ type: 'text', text: `Found 1 match\n\n(${sentence(2)})` }]);
  });

  it('反例：沒有記過就什麼都不接', async () => {
    expect((await call('grep', 'No matches found', [])).content).toBe('No matches found');
  });

  it('反例：記了 0、負數、小數：當沒記（0 條略過不該出現一句「0 paths」）', async () => {
    expect((await call('grep', 'x', [0, -1, 1.5, Number.NaN])).content).toBe('x');
  });

  it('反例：不是 grep／glob（read_file、ls）記了也不接——這句話只屬於搜尋', async () => {
    for (const tool of ['read_file', 'ls']) {
      expect((await call(tool, 'x')).content).toBe('x');
    }
  });

  it('反例：不是文字的內容（圖片塊）原樣交出，不猜', async () => {
    const content = [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }];
    expect((await call('grep', content)).content).toEqual(content);
  });

  it('反例：backend 沒回錯、但工具訊息本身已是錯誤狀態（例如工具逾時）：不接', async () => {
    const result = (await wrap(requestFor('grep'), async () => {
      noteSearchSkipped(2);
      return new ToolMessage({
        content: 'Error: timed out',
        tool_call_id: 'call-1',
        name: 'grep',
        status: 'error',
      });
    })) as ToolMessage;
    expect(result.content).toBe('Error: timed out');
  });

  it('反例：已經是錯誤的結果不接（錯誤自己會說明，不需要「結果不完整」）', async () => {
    const backend = recordBackendOutcomes({
      async grep(): Promise<{ error: string }> {
        noteSearchError(SEARCH_INVALID_PATTERN);
        noteSearchSkipped(2);
        return { error: 'grep pattern rejected by ripgrep: x' };
      },
    });
    const result = (await wrap(requestFor('grep'), async () => {
      const out = await backend.grep();
      return asToolMessage(out.error, 'grep');
    })) as ToolMessage;
    expect(result.status).toBe('error');
    expect(String(result.content)).not.toContain('unreadable');
  });

  it('兩次平行的呼叫各記各的：一顆的數字不會接到另一顆的結果上', async () => {
    const [withNotice, without] = await Promise.all([call('grep', 'a'), call('grep', 'b', [])]);
    expect(withNotice.content).toContain(sentence(2));
    expect(without.content).toBe('b');
  });

  it('不在工具呼叫裡時 noteSearchSkipped 什麼都不做', () => {
    expect(() => noteSearchSkipped(2)).not.toThrow();
  });
});

describe('改了文字的結果：外側監聽者讀到的 `blocks` 跟 `content` 一致（#2584）', () => {
  /** 本體叫這個 backend（`/broken` 回錯，或記一次略過），回 `content`；外側監聽者照 `reshape` 交回。 */
  async function run(
    scenario: 'failed' | 'skipped',
    content: ToolMessage['content'],
    reshape: (result: PipelineResult) => PipelineResult = (result) => result,
  ): Promise<{ message: ToolMessage; seen: PipelineResult; body: ToolMessage }> {
    const backend = recordBackendOutcomes(new FakeBackend());
    const bus = new EventBus();
    let seen: PipelineResult | undefined;
    bus.on('tools/execute', async (_exec, next) => {
      seen = await next();
      return reshape(seen);
    });
    const wrap = wrapperOf(createToolExecuteMiddleware(bus, { inner: [fsToolErrorsListener] }));
    const name = scenario === 'failed' ? 'write_file' : 'grep';
    const body = new ToolMessage({
      content,
      tool_call_id: 'call-1',
      name,
      id: 'body-id',
      artifact: { kept: true },
      additional_kwargs: { kept: true },
    });
    const message = (await wrap(requestFor(name), async () => {
      if (scenario === 'failed') await backend.write('/broken', 'x');
      else noteSearchSkipped(2);
      return body;
    })) as ToolMessage;
    return { message, seen: seen as PipelineResult, body };
  }

  const NOTICE =
    '\n\n(2 paths were unreadable (permission denied) and skipped; results cover only the readable files)';
  const cases = [
    { scenario: 'failed', expected: 'Error: 壞了' },
    { scenario: 'skipped', expected: `壞了${NOTICE}` },
  ] as const;

  describe.each(cases)('$scenario', ({ scenario, expected }) => {
    it.each([
      { shape: 'text', content: '壞了', landed: expected },
      {
        shape: 'blocks',
        content: [{ type: 'text', text: '壞了' }],
        landed: [{ type: 'text', text: expected }],
      },
    ])(
      '本體是 $shape：`blocks` 是改過的那段文字，落地照本體形狀、其餘欄位沿用',
      async ({ shape, content, landed }) => {
        const { message, seen } = await run(scenario, content);
        expect(seen).toMatchObject({ content: expected, shape });
        expect(seen.blocks).toEqual([{ type: 'text', text: expected }]);
        expect(message.content).toEqual(landed);
        expect(message.id).toBe('body-id');
        expect(message.artifact).toEqual({ kept: true });
        expect(message.additional_kwargs).toEqual({ kept: true });
      },
    );

    it('外側只改別的欄位、或只換 `content`：形狀仍照本體', async () => {
      const content = [{ type: 'text', text: '壞了' }];
      const flagged = await run(scenario, content, (result) => ({ ...result, isError: true }));
      expect(flagged.message.content).toEqual([{ type: 'text', text: expected }]);
      const renamed = await run(scenario, '壞了', (result) => ({ ...result, content: '外側改的' }));
      expect(renamed.message.content).toBe('外側改的');
    });

    it('外側把 `blocks` 複製一份再交回：落成陣列，文字是改過的那段', async () => {
      const { message } = await run(scenario, '壞了', (result) =>
        result.kind === 'message' ? { ...result, blocks: [...result.blocks!] } : result,
      );
      expect(message.content).toEqual([{ type: 'text', text: expected }]);
    });
  });
});
