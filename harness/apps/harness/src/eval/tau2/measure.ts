/**
 * 系統提示詞與工具 schema 的大小。位元組離線量；token 由端點的 `usage.prompt_tokens` 逐段累加相減（4 個請求）。
 * 工具分兩塊：內建的歸 #3515 的預算，領域 MCP 的不歸。
 */
import { convertToOpenAITool } from '@langchain/core/utils/function_calling';
import { tagModelRoute } from '@nexus/core';

import { ScriptedChatModel } from '../../scripted-model.js';
import { toAgentInvocation } from '../../messages.js';
import { openBenchmarkAgent } from '../assembly.js';
import {
  loadTau2Plugins,
  MCP_SERVER_NAME,
  POLICY_SKILL_FILE,
  policySkillText,
} from './composition.js';
import type { DomainDescription } from './protocol.js';
import { startToolServer, ToolGate } from './tool-server.js';

export interface Tau2Composition {
  readonly systemText: string;
  readonly builtinTools: readonly unknown[];
  readonly mcpTools: readonly unknown[];
}

const nameOf = (tool: unknown): string =>
  (tool as { function?: { name?: string } }).function?.name ?? '';

/** 出貨組裝加 τ² 的 patch 實際送出的第一次請求：系統提示詞與工具。不打任何端點。 */
export async function composeTau2(
  domain: DomainDescription,
  modelId?: string,
): Promise<Tau2Composition> {
  const model = new ScriptedChatModel({ turns: [{ content: '好。' }] });
  const tagged = modelId === undefined ? model : tagModelRoute(model, { model: modelId });
  const gate = new ToolGate();
  const server = await startToolServer(domain.tools, () => gate);
  try {
    const opened = await openBenchmarkAgent({
      model: tagged,
      plugins: await loadTau2Plugins(server.url),
      sharedFiles: { [POLICY_SKILL_FILE]: policySkillText(domain.policy) },
    });
    try {
      await opened.agent.invoke(toAgentInvocation('你好'), {
        configurable: { thread_id: 'tau2-compose' },
      });
    } finally {
      await opened.dispose();
    }
  } finally {
    await server.close();
  }
  const systemText = (tagged.prompts[0] ?? [])
    .filter((message) => message.getType() === 'system')
    .map((message) => message.text)
    .join('\n\n');
  const wires = tagged.boundTools.map((tool) =>
    typeof tool === 'object' && tool !== null && 'function' in tool
      ? tool
      : convertToOpenAITool(tool as never),
  );
  const isMcp = (tool: unknown): boolean => nameOf(tool).startsWith(`mcp__${MCP_SERVER_NAME}__`);
  return {
    systemText,
    builtinTools: wires.filter((tool) => !isMcp(tool)),
    mcpTools: wires.filter(isMcp),
  };
}

export interface Sizes {
  readonly system: number;
  readonly builtinTools: number;
  readonly mcpTools: number;
}

const bytes = (value: unknown): number =>
  Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');

export function compositionBytes(composition: Tau2Composition): Sizes {
  return {
    system: bytes(composition.systemText),
    builtinTools: bytes(composition.builtinTools),
    mcpTools: bytes(composition.mcpTools),
  };
}

export const TOKEN_PROBE_REQUESTS = 4;

export async function measureTokens(
  composition: Tau2Composition,
  target: { readonly baseUrl: string; readonly apiKey: string; readonly model: string },
  fetchImpl: typeof fetch = fetch,
): Promise<Sizes> {
  const user = { role: 'user', content: 'hi' };
  const system = { role: 'system', content: composition.systemText };
  const promptTokens = async (messages: unknown[], tools?: readonly unknown[]) => {
    const response = await fetchImpl(`${target.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${target.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: target.model,
        messages,
        max_tokens: 1,
        ...(tools === undefined ? {} : { tools }),
      }),
    });
    if (!response.ok) throw new Error(`量 token 失敗：HTTP ${response.status}`);
    const body = (await response.json()) as { usage?: { prompt_tokens?: number } };
    const count = body.usage?.prompt_tokens;
    if (count === undefined) throw new Error('量 token 失敗：回應沒有 usage.prompt_tokens');
    return count;
  };
  const alone = await promptTokens([user]);
  const withSystem = await promptTokens([system, user]);
  const withBuiltin = await promptTokens([system, user], composition.builtinTools);
  const withAll = await promptTokens(
    [system, user],
    [...composition.builtinTools, ...composition.mcpTools],
  );
  return {
    system: withSystem - alone,
    builtinTools: withBuiltin - withSystem,
    mcpTools: withAll - withBuiltin,
  };
}
