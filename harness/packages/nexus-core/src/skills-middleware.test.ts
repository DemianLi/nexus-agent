/**
 * skills 那一段由這一層記下的清單渲染：state 裡已經有清單時（同一條 thread 換了一個組裝），基座沿用它、不重掃，這一層也跟著沿用。
 * 掃描、空清單、只給人叫的技能這幾條走真的檔案系統，在 `harness/apps/harness/src/skills.test.ts`。
 */

import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SystemMessage } from '@langchain/core/messages';
import { FilesystemBackend, StateBackend } from 'deepagents';
import type { FileDownloadResponse } from 'deepagents';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSkillsMiddlewareQuietWhenEmpty } from './skills-middleware.js';

type Hook = (state: unknown, runtime: unknown) => Promise<unknown>;
type Wrap = (request: unknown, handler: (request: unknown) => unknown) => unknown;

describe('state 裡已經有的技能清單', () => {
  it('沿用它渲染，不讀模型請求上的 state', async () => {
    const middleware = createSkillsMiddlewareQuietWhenEmpty({
      backend: () => new StateBackend(),
      sources: ['/skills/'],
    }) as unknown as { beforeAgent: Hook; wrapModelCall: Wrap };
    const inState = [{ name: 'deploy', description: '部署。', path: '/skills/deploy/SKILL.md' }];

    expect(await middleware.beforeAgent({ skillsMetadata: inState }, {})).toBeUndefined();

    let sent: SystemMessage | undefined;
    middleware.wrapModelCall({ systemMessage: new SystemMessage(''), state: {} }, (request) => {
      sent = (request as { systemMessage: SystemMessage }).systemMessage;
    });
    expect(sent?.text).toContain('- **deploy**: 部署。');
  });
});

describe('清單段的上限跟著模型的窗口（#2777）', () => {
  it('窗口小到放不下：條目換成一行指標；查不到窗口的模型只看絕對上限', async () => {
    const middleware = createSkillsMiddlewareQuietWhenEmpty(
      { backend: () => new StateBackend(), sources: ['/skills/'] },
      (model) => (model === 'small' ? 100 : undefined),
    ) as unknown as { beforeAgent: Hook; wrapModelCall: Wrap };
    const inState = [{ name: 'deploy', description: '部署。', path: '/skills/deploy/SKILL.md' }];
    await middleware.beforeAgent({ skillsMetadata: inState }, {});
    const textFor = (model: string) => {
      let sent: SystemMessage | undefined;
      middleware.wrapModelCall({ systemMessage: new SystemMessage(''), model }, (request) => {
        sent = (request as { systemMessage: SystemMessage }).systemMessage;
      });
      return sent!.text;
    };
    // 100 × 4 × 0.05 = 20 位元組。
    expect(textFor('small')).toContain(
      '- (1 more skill not listed: skills section budget 20 bytes.',
    );
    expect(textFor('small')).not.toContain('**deploy**');
    expect(textFor('unknown')).toContain('- **deploy**: 部署。');
  });
});

/** 一次讀 `SKILL.md` 停在這裡，測試決定何時放行、放行時回什麼錯。 */
interface HeldRead {
  readonly release: (error?: FileDownloadResponse['error']) => void;
}

/** 每一次掃描讀 `SKILL.md` 都停住的 backend（工作區只有一份技能，一次掃描讀一次）。 */
class HeldBackend extends FilesystemBackend {
  readonly held: HeldRead[] = [];

  override async downloadFiles(paths: string[]): Promise<FileDownloadResponse[]> {
    const error = await new Promise<FileDownloadResponse['error'] | undefined>((release) => {
      this.held.push({ release });
    });
    if (error !== undefined) return paths.map((path) => ({ path, content: null, error }));
    return super.downloadFiles(paths);
  }
}

describe('同一個中介層上並行的兩次掃描（子代理的兩次 `task`）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function setup() {
    const root = await mkdtemp(join(tmpdir(), 'nexus-skills-parallel-'));
    await mkdir(join(root, 'skills', 'normal'), { recursive: true });
    await writeFile(
      join(root, 'skills', 'normal', 'SKILL.md'),
      '---\nname: normal\ndescription: 平常用。\n---\n\n正文。\n',
    );
    const backend = new HeldBackend({ rootDir: root, virtualMode: true });
    const middleware = createSkillsMiddlewareQuietWhenEmpty({
      backend,
      sources: ['/skills/'],
    }) as unknown as { beforeAgent: Hook; wrapModelCall: Wrap };
    /** 開始一次 invoke 的 `beforeAgent`，停在讀檔那一步才交回。 */
    const start = async () => {
      const before = backend.held.length;
      const done = middleware.beforeAgent({}, {});
      await vi.waitFor(() => expect(backend.held.length).toBe(before + 1));
      return { done, read: backend.held[before]! };
    };
    const prompt = () => {
      let sent: SystemMessage | undefined;
      middleware.wrapModelCall({ systemMessage: new SystemMessage('系統。') }, (request) => {
        sent = (request as { systemMessage: SystemMessage }).systemMessage;
      });
      return sent!.text;
    };
    return { middleware, start, prompt };
  }

  it('A 不完整、B 在 A 收尾前進場：下一次照樣列得出技能', async () => {
    const { start, prompt } = await setup();
    const a = await start();
    let b: ReturnType<typeof start> | undefined;
    // 掃描不完整的那一行 warn 落在 A 掃完、A 的 `beforeAgent` 收尾之前。
    vi.spyOn(console, 'warn').mockImplementation(() => {
      b ??= Promise.resolve().then(start);
    });
    a.read.release('permission_denied');
    await a.done;
    const second = await b!;
    second.read.release('permission_denied');
    await second.done;

    const c = start();
    // 凍住的話 C 不會掃，`start` 等不到讀檔。
    const third = await c;
    third.read.release();
    await third.done;
    expect(prompt()).toContain('**normal**');
  });

  it('A 不完整、B 正在掃：A 的請求一個字都沒多', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { start, prompt } = await setup();
    const a = await start();
    a.read.release('permission_denied');
    await a.done;
    const b = await start();
    expect(prompt()).toBe('系統。');
    b.read.release();
    await b.done;
  });

  it('A 列出技能之後 B 不完整：A 的下一次請求仍有同一段', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { start, prompt } = await setup();
    const a = await start();
    const b = await start();
    a.read.release();
    await a.done;
    const before = prompt();
    expect(before).toContain('**normal**');
    b.read.release('permission_denied');
    await b.done;
    expect(prompt()).toBe(before);
  });
});
