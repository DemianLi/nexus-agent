/**
 * 試組掉在 `requires` 的列，紀錄有新的被接受改動時重試一次：量 `createThreadPluginList` 的記憶本身，不經 serve。
 * 端到端的版本在 `serve-requires-retry.test.ts`。
 *
 * 量具：啟動那一份用真的 `loadDefaultPlugins`（空的家目錄），把其中一列（`todo`）說成「試組掉了」，掉在哪一步由各條測試自己給。
 * 「被重試」的觀察量是 `read()` 交出的那一列有沒有被標成停用——標了就是記憶說「已知掉了、這一條不組裝」。
 */

import { chmodSync } from 'node:fs';

import type { PluginEntry } from '@nexus/core';
import { describe, expect, it } from 'vitest';

import { HARNESS_HOME_ENV } from './harness-home.js';
import { changePlugin } from './plugin-change.js';
import { loadDefaultPlugins } from './plugin-config.js';
import type { LoadedPluginConfig } from './plugin-config.js';
import { appendRaw, seedHomePatch } from './plugin-journal.fixture.js';
import type { PluginSnapshot } from './plugin-snapshot.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import { createThreadPluginList } from './thread-plugin-list.js';
import type { ThreadPluginList } from './thread-plugin-list.js';

const { tempDir } = useTempDirs();
type Stage = 'module' | 'config' | 'apply' | 'requires';

/** `stage` 是 `undefined`：不交代試組掉在哪一步。 */
async function reader(
  stage: Stage | undefined,
  fatal?: true,
  reread: (loaded: LoadedPluginConfig) => LoadedPluginConfig = (loaded) => loaded,
) {
  const dir = tempDir('nexus-requires-retry-unit-');
  chmodSync(dir, 0o700);
  const env = { [HARNESS_HOME_ENV]: dir };
  const startup = await loadDefaultPlugins({ serve: true, env, warn: () => {} });
  const tripped = [...startup.plugins].find((entry) => startup.rows.get(entry)?.id === 'todo');
  if (tripped === undefined) throw new Error('啟動那一份沒有 todo 這一列');
  const published: PluginSnapshot[] = [];
  const reading = createThreadPluginList({
    load: async (warn) => reread(await loadDefaultPlugins({ serve: true, env, warn })),
    startup,
    trialDropped: [tripped],
    ...(stage !== undefined && {
      trialDrops: [{ id: 'todo', stage, message: '試組掉了', ...(fatal && { fatal }) }],
    }),
    audit: { live: false },
    startupRead: [],
    log: () => {},
    publishSnapshot: (snapshot) => void published.push(snapshot),
  });
  /** 最近寫出去的快照說 `todo` 怎樣。 */
  const saved = () => published.at(-1)?.rows.find(({ id }) => id === 'todo')?.saved.state;
  return { reading, startup, env, dir, saved };
}

/** 這一份清單上 `todo` 那一列有沒有被標成「已知掉了、不組裝」。 */
function todoOff(list: ThreadPluginList): boolean {
  const entry = list.plugins.find((candidate) => list.loaded.rows.get(candidate)?.id === 'todo');
  if (entry === undefined) throw new Error('清單上沒有 todo');
  return entry.disabled === true;
}

function todoEntry(list: ThreadPluginList): PluginEntry {
  const entry = list.plugins.find((candidate) => list.loaded.rows.get(candidate)?.id === 'todo');
  if (entry === undefined) throw new Error('清單上沒有 todo');
  return entry;
}

/** 紀錄裡多一筆不相干、被接受的改動：對 `skills` 交替停用與啟用，每一次都是真的改動。 */
const skillsOff = new Map<string, boolean>();
async function accepted(env: NodeJS.ProcessEnv): Promise<number> {
  const key = env[HARNESS_HOME_ENV] ?? '';
  const off = skillsOff.get(key) === true;
  const seq = (await changePlugin({ op: off ? 'enable' : 'disable', id: 'skills' }, { env })).record
    ?.seq;
  if (seq === undefined) throw new Error('沒有寫進紀錄');
  skillsOff.set(key, !off);
  return seq;
}

describe('掉在 requires 的列：鍵帶「最新被接受的 seq」', () => {
  it('沒有新的被接受改動就一直算掉了；有了就放行重試一次，又掉就用新的 seq 記住', async () => {
    const { reading, env } = await reader('requires');
    const first = await reading.read();
    expect(todoOff(first)).toBe(true);
    expect(todoOff(await reading.read())).toBe(true);

    const seq = await accepted(env);
    const second = await reading.read();
    expect(second.loaded.acceptedSeq).toBe(seq);
    // 紀錄有新的被接受改動：這一條放行重試。
    expect(todoOff(second)).toBe(false);
    // 這一條正要再試它，對照快照不先說它掉了。
    const row = reading.snapshot(second).rows.find(({ id }) => id === 'todo');
    expect(row?.saved).toMatchObject({ state: 'mounted' });
    // 重試又掉在 requires：用這一條讀到的 seq 記住。
    reading.noteDropped(second, [
      {
        entry: todoEntry(second),
        drop: { stage: 'requires', message: '又掉', origin: { id: 'todo' } },
      },
    ]);
    expect(todoOff(await reading.read())).toBe(true);
    expect(todoOff(await reading.read())).toBe(true);

    // 又有新的被接受改動：再放行一次。
    await accepted(env);
    expect(todoOff(await reading.read())).toBe(false);
  });

  it('重試掛上了：之後不再被標成停用', async () => {
    const { reading, env } = await reader('requires');
    expect(todoOff(await reading.read())).toBe(true);
    await accepted(env);
    const retried = await reading.read();
    expect(todoOff(retried)).toBe(false);
    // 這一條組裝沒有掉它：記憶不用動。
    reading.noteDropped(retried, []);
    expect(todoOff(await reading.read())).toBe(false);
  });

  it.each<Stage>(['module', 'config', 'apply'])(
    '掉在 %s 的列：紀錄有新的被接受改動也不重試（#1405 Q2 不變）',
    async (stage) => {
      const { reading, env } = await reader(stage);
      expect(todoOff(await reading.read())).toBe(true);
      await accepted(env);
      expect(todoOff(await reading.read())).toBe(true);
      await accepted(env);
      expect(todoOff(await reading.read())).toBe(true);
    },
  );

  it('重試時改掉在別的階段：之後只看宣告，不再因為紀錄的改動重試', async () => {
    const { reading, env } = await reader('requires');
    expect(todoOff(await reading.read())).toBe(true);
    await accepted(env);
    const retried = await reading.read();
    expect(todoOff(retried)).toBe(false);
    reading.noteDropped(retried, [
      {
        entry: todoEntry(retried),
        drop: { stage: 'apply', message: '這次壞在 apply', origin: { id: 'todo' } },
      },
    ]);
    expect(todoOff(await reading.read())).toBe(true);
    await accepted(env);
    expect(todoOff(await reading.read())).toBe(true);
  });
});

it('啟動試組掉了、擋得住工具的列：每條都再組裝它，沒有組裝結果之前對照快照先說它掉了', async () => {
  const { reading } = await reader('apply', true);
  const list = await reading.read();
  expect(todoOff(list)).toBe(false);
  const row = reading.snapshot(list).rows.find(({ id }) => id === 'todo');
  expect(row?.saved).toEqual({ state: 'dropped', dropStage: 'apply' });
});

it('啟動試組掉了、不擋工具的列：之後不再試它，對照快照說它掉了', async () => {
  const { reading, saved } = await reader('apply');
  expect(todoOff(await reading.read())).toBe(true);
  expect(saved()).toBe('dropped');
});

it('沒交代試組掉在哪一步：當成不擋工具，之後不再試它', async () => {
  const { reading, saved } = await reader(undefined);
  expect(todoOff(await reading.read())).toBe(true);
  expect(saved()).toBe('dropped');
});

it('清單上有認不出是哪一列的條目：快照照寫，其餘的列不受影響', async () => {
  const { reading, saved } = await reader('apply', undefined, (loaded) => {
    const [unnamed] = [...loaded.plugins].filter(
      (entry) => loaded.rows.get(entry)?.id === 'skills',
    );
    return { ...loaded, rows: new Map([...loaded.rows].filter(([entry]) => entry !== unnamed)) };
  });
  await reading.read();
  expect(saved()).toBe('dropped');
});

describe('擋得住工具的列沒有真的掛上過：對照快照繼續說它掉了', () => {
  it('那一條的清單上它是停用的', async () => {
    let off = true;
    const { reading, saved } = await reader('apply', true, (loaded) => {
      if (!off) return loaded;
      const rows = new Map(loaded.rows);
      const plugins = loaded.plugins.map((entry) => {
        const row = loaded.rows.get(entry);
        if (row?.id !== 'todo') return entry;
        const disabled = { ...entry, disabled: true };
        rows.set(disabled, row);
        return disabled;
      });
      return { ...loaded, plugins, rows };
    });
    reading.noteDropped(await reading.read(), []);
    off = false;
    expect(todoOff(await reading.read())).toBe(false);
    expect(saved()).toBe('dropped');
  });

  it('那一條組裝時它又掉了', async () => {
    const { reading, saved, env } = await reader('requires', true);
    const list = await reading.read();
    reading.noteDropped(list, [
      {
        entry: todoEntry(list),
        drop: { stage: 'requires', message: '又掉', origin: { id: 'todo' } },
      },
    ]);
    await accepted(env);
    expect(todoOff(await reading.read())).toBe(false);
    expect(saved()).toBe('dropped');
  });
});

describe('擋得住工具的列組裝失敗：對照快照講的是哪一份設定', () => {
  const PATCH = '- id: todo\n  config:\n    allowParallelInProgress: false\n';
  const FAILED = [
    { id: 'todo', module: '@nexus/plugin-todo', stage: 'apply', message: 'x' },
  ] as const;

  it('同一份設定這次在讀清單時就掉了：講這一次掉在哪一步，不講試組那一次的', async () => {
    const { reading } = await reader('apply', true, (loaded) => ({
      ...loaded,
      dropped: [
        { id: 'todo', module: '@nexus/plugin-todo', stage: 'requires', message: '等不到 x' },
      ],
    }));
    const list = await reading.read();
    const row = reading.snapshot(list).rows.find(({ id }) => id === 'todo');
    expect(row?.saved).toEqual({ state: 'dropped', dropStage: 'requires' });
  });

  it('拿著舊清單的那一條後來才失敗：快照仍講最近讀到的那一份', async () => {
    const { reading, saved, dir } = await reader('apply', true);
    const slow = await reading.read();
    seedHomePatch(dir, PATCH);
    const latest = await reading.read();
    reading.noteDropped(latest, []);
    await reading.noteAssemblyFailure(slow, FAILED);
    expect(saved()).toBe('mounted');
  });

  it('還沒讀過清單就收到組裝結果：快照講交來的那一份', async () => {
    const other = await reader('apply', true);
    seedHomePatch(other.dir, PATCH);
    const { reading, saved } = await reader('apply', true);
    await reading.noteAssemblyFailure(await other.reading.read(), []);
    expect(saved()).toBe('mounted');
  });

  it('改過設定仍然壞，之後同一份設定好了：拿掉的是那一份的記錄', async () => {
    const { reading, saved, dir } = await reader('apply', true);
    seedHomePatch(dir, PATCH);
    await reading.noteAssemblyFailure(await reading.read(), FAILED);
    expect(saved()).toBe('dropped');
    reading.noteDropped(await reading.read(), []);
    await reading.read();
    expect(saved()).toBe('mounted');
  });
});

describe('acceptedSeq 只算被接受的紀錄', () => {
  async function acceptedSeqOf(env: NodeJS.ProcessEnv): Promise<LoadedPluginConfig['acceptedSeq']> {
    return (await loadDefaultPlugins({ serve: true, env, warn: () => {} })).acceptedSeq;
  }

  it('沒有紀錄檔：null', async () => {
    const { env } = await reader('requires');
    expect(await acceptedSeqOf(env)).toBeNull();
  });

  it('failed、rejected 不改它（不然重試又掉記下的那一筆 failed 會讓下一條再試一次）', async () => {
    const { env, dir } = await reader('requires');
    const seq = await accepted(env);
    expect(await acceptedSeqOf(env)).toBe(seq);

    await appendRaw(dir, { op: 'rejected', requested: 'enable', id: 'nope', reason: '沒有這一列' });
    await appendRaw(dir, {
      op: 'failed',
      id: 'todo',
      triggerSeq: seq,
      stage: 'requires',
      reason: '缺能力',
    });
    expect(await acceptedSeqOf(env)).toBe(seq);

    // 被接受的筆再來一筆，它就往前走。
    const next = await accepted(env);
    expect(next).toBeGreaterThan(seq);
    expect(await acceptedSeqOf(env)).toBe(next);
  });
});
