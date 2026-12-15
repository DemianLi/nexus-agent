/**
 * **`diagram` 在真的圖、真的 pump 與歷史路由上跑一次**（#3302）：端到端驗收。
 *
 * 1. 圖放在工具結果的 `artifact`，**模型收到的結果文字裡沒有 SVG**（32K 上限）。
 * 2. **即時與重新整理的 `tool-finished` 帶同一份 `figure`**，折出來的 `ToolEntry.figure` 相同。
 * 3. 畫不出來（資料不對）是失敗的卡，不帶圖，拒絕訊息帶這一類期望的形狀。
 * 4. 超過上限的圖不帶 `svg`、帶 `withheld`。
 *
 * 走產品組裝（`createCliAgent`＋出貨清單），模型是腳本，零憑證、零外部連線。
 */

import { DIAGRAM_TOOL_NAME as PLUGIN_DIAGRAM_TOOL_NAME } from '@nexus/plugin-diagram';
import type { SessionRegistry } from '@nexus/core';
import type { Event, ToolEntry } from '@nexus/wire';
import { DIAGRAM_TOOL_NAME, FIGURE_MAX_BYTES, emptyConversation, reduceAll } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { createCliAgent } from './assembly-root.js';
import {
  TEST_BROWSER_AUTH,
  shippedPlugins,
  withScriptedModel,
  wireClientOver,
} from './fixtures.js';
import type { ScriptedTurn } from './scripted-model.js';
import { toolResultFigure } from './tool-result-text.js';
import { createWireHandler } from './wire-handler.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();
const shipped = await shippedPlugins();
const BASE_URL = 'http://diagram.test';
const THREAD_ID = 'diagram';

const FLOW = {
  nodes: [
    { id: 'a', label: '開始', shape: 'terminal' },
    { id: 'b', label: '審核', shape: 'decision' },
    { id: 'c', label: '結束', shape: 'terminal' },
  ],
  edges: [
    { from: 'a', to: 'b' },
    { from: 'b', to: 'c', label: '通過' },
  ],
};

interface Outcome {
  readonly live: readonly Event[];
  readonly history: readonly Event[];
  readonly sessions: SessionRegistry;
}

async function run(turns: readonly ScriptedTurn[]): Promise<Outcome> {
  const root = temps.tempDir('nexus-diagram-e2e-');
  const built = await createCliAgent(
    { live: false, workspace: root },
    withScriptedModel([...shipped], turns),
    root,
  );
  let sessions: SessionRegistry | undefined;
  const handler = createWireHandler({
    auth: TEST_BROWSER_AUTH,
    createAgent: async () => ({
      agent: built.agent,
      commands: built.commands,
      dispose: built.dispose,
      attachSessions: (registry, backgroundPort) => {
        sessions = registry;
        return built.attachSessions(registry, backgroundPort);
      },
    }),
  });
  const client = wireClientOver(handler, BASE_URL);
  const live: Event[] = [];
  try {
    const events = await client.openEvents(THREAD_ID);
    await client.runStart(THREAD_ID, '畫一張流程圖。');
    for (;;) {
      const next = await events.next();
      if (next.done === true) break;
      live.push(next.value);
      const data = next.value.params.data as { event?: string; graph_name?: string };
      if (next.value.method === 'lifecycle' && data.graph_name === 'root') {
        if (data.event === 'completed' || data.event === 'failed') break;
      }
    }
    await new Promise((resolve) => setImmediate(resolve));
    const page = await client.threadHistory(THREAD_ID);
    if (page.kind !== 'ok') throw new Error(`歷史拿不到：${page.message}`);
    await events.return?.(undefined);
    if (sessions === undefined) throw new Error('attachSession 沒被叫到');
    return { live, history: page.result.events, sessions };
  } finally {
    await handler.close();
  }
}

function diagramCard(frames: readonly Event[]): ToolEntry {
  const state = reduceAll(emptyConversation(), frames);
  const card = state.entries.find(
    (entry): entry is ToolEntry => entry.kind === 'tool' && entry.name === DIAGRAM_TOOL_NAME,
  );
  if (card === undefined) throw new Error('沒有 diagram 那張卡');
  return card;
}

describe('diagram 在真的圖上', () => {
  it('圖在 artifact 裡不進模型；即時與重新整理折出同一份 figure', async () => {
    const outcome = await run([
      {
        content: '畫。',
        toolCalls: [
          { name: DIAGRAM_TOOL_NAME, args: { type: 'flow', title: '申請流程', data: FLOW } },
        ],
      },
      { content: '圖在上面。' },
    ]);
    const live = diagramCard(outcome.live);
    const history = diagramCard(outcome.history);
    expect(live.status).toBe('done');
    expect(live.figure?.title).toBe('申請流程');
    expect(live.figure?.type).toBe('flow');
    expect(live.figure?.svg?.startsWith('<svg ')).toBe(true);
    expect(live.figure?.svg).toContain('申請流程');
    expect(history.figure).toEqual(live.figure);
    expect(live.text).not.toContain('<svg');
    const logged = outcome.sessions.root.events.find(
      (event) => event.type === 'tool/result' && event.data.callId === live.callId,
    );
    expect(logged).toBeDefined();
    expect(
      JSON.stringify(
        (logged as { data: { message?: { data: { content: unknown } } } }).data.message?.data
          .content,
      ),
    ).not.toContain('<svg');
  });

  it('資料不對：失敗的卡、沒有圖，拒絕訊息帶期望的形狀', async () => {
    const outcome = await run([
      {
        content: '畫。',
        toolCalls: [
          {
            name: DIAGRAM_TOOL_NAME,
            args: {
              type: 'bar',
              title: '壞的',
              data: { labels: ['a'], series: [{ name: 'x', values: [1, 2] }] },
            },
          },
        ],
      },
      { content: '好。' },
    ]);
    for (const frames of [outcome.live, outcome.history]) {
      const card = diagramCard(frames);
      expect(card.status).toBe('failed');
      expect(card.figure).toBeUndefined();
      expect(card.error).toContain('labels');
    }
  });
});

describe('畫圖工具的名字', () => {
  it('wire 與插件兩邊一致', () => {
    expect(DIAGRAM_TOOL_NAME).toBe(PLUGIN_DIAGRAM_TOOL_NAME);
  });
});

describe('toolResultFigure', () => {
  const message = (artifact: unknown) =>
    ({ type: 'tool', data: { content: 'ok', artifact } }) as never;

  it('認得 diagram 的 artifact', () => {
    expect(
      toolResultFigure(
        'diagram',
        message({ kind: 'diagram', type: 'bar', title: 't', svg: '<svg/>' }),
      ),
    ).toEqual({ type: 'bar', title: 't', svg: '<svg/>' });
  });

  it('別的工具（例如 MCP）的 artifact 長得像圖也不畫', () => {
    expect(
      toolResultFigure(
        'read_mcp_resource',
        message({ kind: 'diagram', type: 'bar', title: 't', svg: '<svg/>' }),
      ),
    ).toBeUndefined();
    expect(
      toolResultFigure(
        undefined,
        message({ kind: 'diagram', type: 'bar', title: 't', svg: '<svg/>' }),
      ),
    ).toBeUndefined();
  });

  it('超過上限：不帶 svg，帶 withheld', () => {
    const big = `<svg>${'x'.repeat(FIGURE_MAX_BYTES)}</svg>`;
    const figure: { svg?: string; withheld?: string } | undefined = toolResultFigure(
      'diagram',
      message({ kind: 'diagram', type: 'bar', title: 't', svg: big }),
    );
    expect(figure?.svg).toBeUndefined();
    expect(figure?.withheld).toBeTruthy();
  });

  it('不是 diagram 的 artifact 一律沒有圖', () => {
    expect(toolResultFigure('diagram', message({ kind: 'other', svg: '<svg/>' }))).toBeUndefined();
    expect(toolResultFigure('diagram', message(undefined))).toBeUndefined();
    expect(toolResultFigure('diagram', message('<svg/>'))).toBeUndefined();
    expect(toolResultFigure('diagram', undefined)).toBeUndefined();
  });
});
