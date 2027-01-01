/**
 * 有預設值的參數：出貨組成送給模型的 schema 不把它列必填，模型省略時照預設值執行。
 * 轉換本身的每一種寫法在 `base-chat-openai.test.ts`。
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HumanMessage, ToolMessage } from '@langchain/core/messages';
import { describe, expect, it } from 'vitest';

import { createCliAgent } from './assembly-root.js';
import { FIXED_PROFILES, measureFixed } from './context-budget.fixture.js';
import { shippedServePlugins, useCleanup, withScriptedModel } from './fixtures.js';

interface Wire {
  readonly function: { readonly name: string; readonly parameters: unknown };
}

/** 整份 schema 裡，有 `default` 卻列在 `required` 的屬性，與安全整數的上下限。 */
function noise(schema: unknown, path: string): string[] {
  if (typeof schema !== 'object' || schema === null) return [];
  const node = schema as Record<string, unknown>;
  const properties = (node['properties'] ?? {}) as Record<string, object>;
  const required = Array.isArray(node['required']) ? (node['required'] as string[]) : [];
  return [
    ...required
      .filter((name) => properties[name] !== undefined && 'default' in properties[name])
      .map((name) => `${path}.${name}`),
    ...['minimum', 'maximum']
      .filter((key) => Math.abs(node[key] as number) === Number.MAX_SAFE_INTEGER)
      .map((key) => `${path}.${key}`),
    ...Object.entries(node).flatMap(([key, value]) => noise(value, `${path}.${key}`)),
  ];
}

const cleanup = useCleanup();

describe('有預設值的工具參數', () => {
  it.each(FIXED_PROFILES)(
    '%s：內建工具沒有「有預設值又必填」的參數',
    async (_label, invocation) => {
      const wires = (await measureFixed(invocation)).wires as readonly Wire[];
      expect(wires.flatMap(({ function: fn }) => noise(fn.parameters, fn.name))).toEqual([]);
      const required = Object.fromEntries(
        wires.map(({ function: fn }) => [
          fn.name,
          (fn.parameters as { required?: string[] }).required,
        ]),
      );
      expect(required['ls']).toBeUndefined();
      expect(required['grep']).toEqual(['pattern']);
      expect(required['read_file']).toEqual(['file_path']);
      expect(required['edit_file']).toEqual(['file_path', 'old_string', 'new_string']);
    },
    60_000,
  );

  it('四支工具省略有預設值的參數照預設值執行；照舊明確帶 null 也收', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nexus-tool-defaults-'));
    cleanup.defer(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'a.txt'), 'first needle\nsecond needle\n');
    const calls = [
      { name: 'ls', args: {} },
      { name: 'grep', args: { pattern: 'needle' } },
      { name: 'grep', args: { pattern: 'needle', glob: null, max_count: null } },
      { name: 'read_file', args: { file_path: '/a.txt' } },
      { name: 'edit_file', args: { file_path: '/a.txt', old_string: 'first', new_string: '1st' } },
    ];
    const built = await createCliAgent(
      {
        live: false,
        agentLoop: 'native',
        workspace: root,
        sandbox: 'workspace-write',
        historySource: 'state',
      },
      withScriptedModel(await shippedServePlugins(), [
        ...calls.map((call) => ({ content: '', toolCalls: [call] })),
        { content: '好。' },
      ]),
      root,
    );
    let results: ToolMessage[];
    try {
      const state = await built.agent.invoke(
        { messages: [new HumanMessage('做')] },
        { configurable: { thread_id: 'tool-defaults' } },
      );
      results = (state.messages as unknown[]).filter((each) => ToolMessage.isInstance(each));
    } finally {
      await built.dispose();
    }
    expect(results.map((each) => [each.name, each.status ?? 'success'])).toEqual(
      calls.map((call) => [call.name, 'success']),
    );
    const [listed, found, foundWithNull, read] = results.map((each) => each.text);
    expect(foundWithNull).toBe(found);
    expect(listed).toContain('/a.txt');
    expect(found).toContain('first needle');
    expect(found).toContain('second needle');
    expect(read).toContain('first needle');
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('1st needle\nsecond needle\n');
  }, 60_000);
});
