import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import type { BaseMessage } from '@langchain/core/messages';
import { currentInjectionSources, extractRequest, tagModelRoute } from '@nexus/core';
import type { InjectionSourceReport, PluginEntry } from '@nexus/core';

import { toCompletionsTool } from '../../base-chat-openai.js';
import { ScriptedChatModel } from '../../scripted-model.js';
import { BENCHMARK } from '../dataset.js';
import { runBenchmarkCase } from '../runner.js';

export function bytesOf(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

export interface SystemRow {
  readonly head: string;
  /** 注入源的 id；對不上任何一個源的是 `undefined`（基底句）。 */
  readonly source?: string;
  readonly bytes: number;
  /** 分隔列：多則系統訊息之間的 `\n\n`。 */
  readonly separator?: true;
}

export interface ToolRow {
  readonly name: string;
  readonly bytes: number;
}

/** 第一次模型呼叫量到的東西（原始量測，未對帳）。 */
export interface CompositionProbeResult {
  readonly systemText: string;
  readonly rows: readonly SystemRow[];
  readonly sources: readonly InjectionSourceReport[];
  readonly tools: readonly ToolRow[];
  /** 整個工具陣列一次序列化的位元組數。 */
  readonly toolsArrayBytes: number;
}

export interface Composition extends CompositionProbeResult {
  readonly systemBytes: number;
  readonly toolBytes: number;
  readonly totalBytes: number;
}

function blocksOf(message: BaseMessage): string[] {
  const { content } = message;
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    const text = (block as { type?: unknown; text?: unknown }).text;
    return typeof text === 'string' ? [text] : [];
  });
}

function attribute(
  blocks: readonly string[],
  sources: readonly InjectionSourceReport[],
): { rows: SystemRow[]; unmatched: InjectionSourceReport[] } {
  const free = [...sources];
  const rows = blocks.map((text): SystemRow => {
    const bytes = bytesOf(text);
    const at = free.findIndex((source) => source.bytes === bytes || source.bytes + 2 === bytes);
    const head = text.replace(/\s+/g, ' ').trim().slice(0, 24);
    if (at < 0) return { head, bytes };
    const [source] = free.splice(at, 1);
    return { head, bytes, source: source!.id };
  });
  return { rows, unmatched: free };
}

/**
 * 工具換成線上形狀：走跟真模型轉接層同一支 `toCompletionsTool`（含送出前的 schema 瘦身，#3515），量的才是真的送出去的那份。
 * 早先這裡只做 `convertToOpenAITool`，量到的比送出去的多（瘦身前的 `$schema`、`additionalProperties`）。
 */
function wireTool(tool: unknown): unknown {
  return toCompletionsTool(tool, {});
}

function nameOf(wire: unknown): string {
  const inner = (wire as { function?: { name?: unknown } }).function;
  return typeof inner?.name === 'string' ? inner.name : '<anonymous>';
}

/**
 * 掛在一輪上、記下第一次模型呼叫的請求組成。只量，不改請求。
 *
 * @param toolsOf - 請求選項裡沒有工具時的備援（假模型身上綁的那份）。
 */
export class CompositionProbe extends BaseCallbackHandler {
  name = 'eval-composition-probe';

  /** 第一次模型呼叫的量測；還沒呼叫過是 `undefined`。 */
  first: CompositionProbeResult | undefined;
  unmatchedSources: readonly InjectionSourceReport[] = [];

  constructor(private readonly toolsOf?: () => readonly unknown[]) {
    super();
    this.awaitHandlers = true;
  }

  override handleChatModelStart(
    _llm: unknown,
    messages: BaseMessage[][],
    _runId: string,
    _parentRunId?: string,
    extraParams?: Record<string, unknown>,
  ): void {
    if (this.first !== undefined) return;
    const batch = messages[0] ?? [];
    const systems = batch.filter((message) => message.getType() === 'system');
    const sources = currentInjectionSources() ?? [];
    const blockLists = systems.map(blocksOf);
    const { rows: blockRows, unmatched } = attribute(blockLists.flat(), sources);
    const rows: SystemRow[] = [];
    let cursor = 0;
    blockLists.forEach((blocks, at) => {
      if (at > 0) rows.push({ head: '\\n\\n', bytes: 2, separator: true });
      for (let i = 0; i < blocks.length; i += 1) rows.push(blockRows[cursor++]!);
    });
    this.unmatchedSources = unmatched;

    const invocation = extraParams?.['invocation_params'] as { tools?: unknown } | undefined;
    const options = extraParams?.['options'] as { tools?: unknown } | undefined;
    const rawTools =
      (Array.isArray(invocation?.tools) ? invocation.tools : undefined) ??
      (Array.isArray(options?.tools) ? options.tools : undefined) ??
      this.toolsOf?.() ??
      [];
    const wires = rawTools.map(wireTool);
    this.first = {
      systemText: extractRequest(messages, {}, {}).system,
      rows,
      sources,
      tools: wires.map((wire) => ({ name: nameOf(wire), bytes: bytesOf(JSON.stringify(wire)) })),
      toolsArrayBytes: bytesOf(JSON.stringify(wires)),
    };
  }
}

/** 對帳：回所有對不上的地方，空陣列是全部對上。 */
export function verifyComposition(
  probe: CompositionProbeResult,
  unmatchedSources: readonly InjectionSourceReport[] = [],
): string[] {
  const problems: string[] = [];
  const rowsTotal = probe.rows.reduce((sum, row) => sum + row.bytes, 0);
  const sent = bytesOf(probe.systemText);
  if (rowsTotal !== sent) {
    problems.push(`系統提示詞各塊加總 ${rowsTotal} B ≠ 實際送出的 ${sent} B`);
  }
  const toolsTotal = probe.tools.reduce((sum, tool) => sum + tool.bytes, 0);
  const structure = probe.tools.length === 0 ? 2 : probe.tools.length - 1 + 2;
  if (toolsTotal + structure !== probe.toolsArrayBytes) {
    problems.push(
      `工具 schema 各支加總 ${toolsTotal} B（加分隔 ${structure} B）≠ 整個工具陣列 ${probe.toolsArrayBytes} B`,
    );
  }
  for (const source of unmatchedSources) {
    problems.push(`注入源 ${source.id}（${source.bytes} B）在送出的請求裡找不到對應的塊`);
  }
  return problems;
}

/** 把量測收成組成表；對不上就拋。 */
export function buildComposition(
  probe: CompositionProbeResult,
  unmatchedSources: readonly InjectionSourceReport[] = [],
): Composition {
  const problems = verifyComposition(probe, unmatchedSources);
  if (problems.length > 0) throw new Error(`組成表對不上：${problems.join('；')}`);
  const systemBytes = bytesOf(probe.systemText);
  return {
    ...probe,
    systemBytes,
    toolBytes: probe.toolsArrayBytes,
    totalBytes: systemBytes + probe.toolsArrayBytes,
  };
}

/**
 * 離線量出貨組裝（serve 零設定）的組成表：用一顆只回一句話的假模型跑一次，不打任何端點。
 *
 * @param plugins - 省略即 serve 的出貨清單。
 * @param modelId - 受測模型 id（系統提示詞的 `{{model}}` 跟著它走）；省略即假模型名。
 */
export async function measureShippedComposition(
  plugins?: readonly PluginEntry[],
  modelId?: string,
): Promise<Composition> {
  const scripted = new ScriptedChatModel({ turns: [{ content: '好。' }] });
  const probe = new CompositionProbe(() => scripted.boundTools);
  const testCase = BENCHMARK[0];
  if (testCase === undefined) throw new Error('題組是空的');
  await runBenchmarkCase(testCase, {
    model:
      modelId === undefined ? scripted : (tagModelRoute(scripted, { model: modelId }) as never),
    ...(plugins === undefined ? {} : { plugins }),
    callbacks: [probe],
  });
  if (probe.first === undefined) throw new Error('組裝點沒有送出任何一次模型呼叫');
  return buildComposition(probe.first, probe.unmatchedSources);
}

function percent(part: number, whole: number): string {
  return whole === 0 ? '—' : `${((part / whole) * 100).toFixed(1)}%`;
}

export function formatComposition(composition: Composition): string {
  const { systemBytes, toolBytes, totalBytes } = composition;
  const lines = [
    `常駐總量 ${totalBytes} B：系統提示詞 ${systemBytes} B（${percent(systemBytes, totalBytes)}），工具 schema ${toolBytes} B（${percent(toolBytes, totalBytes)}）`,
    '',
    `系統提示詞（${composition.rows.length} 塊）`,
  ];
  for (const row of composition.rows) {
    const label = row.separator === true ? '（分隔）' : (row.source ?? '（未標來源）');
    lines.push(
      `  ${String(row.bytes).padStart(6)} B  ${percent(row.bytes, totalBytes).padStart(6)}  ${label}  ${JSON.stringify(row.head)}`,
    );
  }
  lines.push('', `工具 schema（${composition.tools.length} 支）`);
  for (const tool of [...composition.tools].sort((a, b) => b.bytes - a.bytes)) {
    lines.push(
      `  ${String(tool.bytes).padStart(6)} B  ${percent(tool.bytes, totalBytes).padStart(6)}  ${tool.name}`,
    );
  }
  return lines.join('\n');
}
