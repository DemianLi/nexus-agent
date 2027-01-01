/**
 * 基座與 core 發的 `messages`、`tools`、`lifecycle`、中斷酬載，組成 `@nexus/wire` 宣告的形狀
 * （`channel-schema.ts`，[#3336](https://github.com/DemianLi/nexus-agent/issues/3336)）。
 *
 * 進來的是 `RawProtocolEvent` 的 `data`（`unknown`）：`langgraph` 那條是基座 `convert.js` 的輸出，`native` 那條是 core 的
 * `ChatModelStreamEvent` 直送。**只留讀方讀的欄位**，宣告外的一律不上線；讀方不讀的事件種類（`content-block-start`、`usage`、
 * `tool-output-delta`……）回 `undefined`，由呼叫端不送。形狀對不上宣告的同樣回 `undefined`：讀方對它本來就是不動。
 *
 * @module
 */

import type {
  InterruptPayload,
  LifecycleData,
  MessagesData,
  ToolsData,
  WireJson,
} from '@nexus/wire';
import { readUnknownOutcomePayload } from '@nexus/wire';

export type AiMessageStart = Extract<MessagesData, { event: 'message-start'; role: 'ai' }>;
export type MessageFinish = Extract<MessagesData, { event: 'message-finish'; run_id: string }>;
export type ToolFinished = Extract<ToolsData, { event: 'tool-finished' }>;

type Fields = Readonly<Record<string, unknown>>;

function fieldsOf(value: unknown): Fields | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : undefined;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * JSON 格（核准與宿主頁工具的參數、反問的原參數）**原值交出去，只宣告型別**：它們是不透明的酬載，線上送的是它
 * `JSON.stringify` 的結果。序列化歸下行那一層：巢狀太深的由 `boundFrame` 換成佔位，序列化不了的由 pump 收掉那幾條線、記一行
 * （`thread-pump-bounds.test.ts`）。這裡先轉一次的話，深的那顆在遞迴會爆的平台上整格變成 `null`，截斷就做不到了。
 */
export function wireJsonOf(value: unknown): WireJson {
  // 沒給的格子是 `null`：`undefined` 經 `JSON.stringify` 整格消失，線上就少了宣告要的那一格。
  return value === undefined ? null : (value as WireJson);
}

function inputTextOf(input: unknown): string {
  if (typeof input === 'string') return input;
  try {
    return JSON.stringify(input) ?? '';
  } catch {
    return '';
  }
}

/**
 * `messages` 那一顆。一則訊息的 key 取 `run_id`，沒有就取 `id`，同讀方。
 *
 * - `message-start`：只收回覆（人話不從即時這條上線），帶 `role: 'ai'`；`id`（日誌的訊息 id，評分用）有就帶。
 * - `content-block-delta`：只收正文與推理。
 * - `message-finish`：`digest` 形狀對才帶。
 * - `error`：沒講原因的補上讀方的那一句預設。
 */
export function messagesDataOf(data: unknown): MessagesData | undefined {
  const shaped = fieldsOf(data);
  if (shaped === undefined) return undefined;
  const runId = stringOf(shaped['run_id']) ?? stringOf(shaped['id']);
  if (runId === undefined) return undefined;
  switch (shaped['event']) {
    case 'message-start': {
      if (shaped['role'] === 'human') return undefined;
      const id = stringOf(shaped['id']);
      return { event: 'message-start', role: 'ai', run_id: runId, ...(id !== undefined && { id }) };
    }
    case 'content-block-delta': {
      const delta = fieldsOf(shaped['delta']);
      if (delta?.['type'] === 'text-delta') {
        const text = stringOf(delta['text']) ?? '';
        return { event: 'content-block-delta', run_id: runId, delta: { type: 'text-delta', text } };
      }
      if (delta?.['type'] === 'reasoning-delta') {
        const reasoning = stringOf(delta['reasoning']) ?? '';
        return {
          event: 'content-block-delta',
          run_id: runId,
          delta: { type: 'reasoning-delta', reasoning },
        };
      }
      return undefined;
    }
    case 'message-finish': {
      const digest = fieldsOf(shaped['digest']);
      const text = stringOf(digest?.['text']);
      const reasoning = stringOf(digest?.['reasoning']);
      return {
        event: 'message-finish',
        run_id: runId,
        ...(text !== undefined && reasoning !== undefined && { digest: { text, reasoning } }),
      };
    }
    case 'error':
      return {
        event: 'error',
        run_id: runId,
        message: stringOf(shaped['message']) ?? '未指名的錯誤',
      };
    default:
      return undefined;
  }
}

/**
 * `tools` 那一顆（已經過 `classifyToolData` 分類）。
 *
 * `tool-started` 的 `input` 是參數的 JSON 字串；基座給的不是字串時照 `JSON.stringify` 換。`tool-finished` 只留分類補的
 * `failed` 與 `message`，`meta`、`figure`、`code` 由 pump 套日誌的判定時給。
 */
export function toolsDataOf(data: unknown): ToolsData | undefined {
  const shaped = fieldsOf(data);
  const toolCallId = stringOf(shaped?.['tool_call_id']);
  if (shaped === undefined || toolCallId === undefined) return undefined;
  switch (shaped['event']) {
    case 'tool-started': {
      const toolName = stringOf(shaped['tool_name']);
      if (toolName === undefined) return undefined;
      return {
        event: 'tool-started',
        tool_call_id: toolCallId,
        tool_name: toolName,
        input: inputTextOf(shaped['input']),
      };
    }
    case 'tool-suspended':
      return { event: 'tool-suspended', tool_call_id: toolCallId };
    case 'tool-finished': {
      const message = stringOf(shaped['message']);
      return {
        event: 'tool-finished',
        tool_call_id: toolCallId,
        ...(shaped['failed'] === true && { failed: true }),
        ...(message !== undefined && { message }),
      };
    }
    case 'tool-error': {
      const code = stringOf(shaped['code']);
      return {
        event: 'tool-error',
        tool_call_id: toolCallId,
        message: stringOf(shaped['message']) ?? '未指名的錯誤',
        ...(code !== undefined && { code }),
      };
    }
    default:
      return undefined;
  }
}

/**
 * `lifecycle` 那一顆。`failed` 留錯誤字串與碼；`maxTokens`、`blocked`、`aborted` 由 pump 自己組，不從這裡來。
 */
export function lifecycleDataOf(data: unknown): LifecycleData | undefined {
  const shaped = fieldsOf(data);
  const graphName = stringOf(shaped?.['graph_name']);
  if (shaped === undefined || graphName === undefined) return undefined;
  switch (shaped['event']) {
    case 'started':
    case 'running':
    case 'completed':
      return { event: shaped['event'], graph_name: graphName };
    case 'failed': {
      const error = stringOf(shaped['error']);
      const code = stringOf(shaped['code']);
      return {
        event: 'failed',
        graph_name: graphName,
        ...(error !== undefined && { error }),
        ...(code !== undefined && { code }),
      };
    }
    default:
      return undefined;
  }
}

function listOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function actionRequestsOf(value: unknown) {
  return listOf(value).flatMap((item) => {
    const shaped = fieldsOf(item);
    const name = stringOf(shaped?.['name']);
    if (shaped === undefined || name === undefined) return [];
    const description = stringOf(shaped['description']);
    const args = shaped['args'];
    return [
      {
        name,
        ...(args !== undefined && { args: wireJsonOf(args) }),
        ...(description !== undefined && { description }),
      },
    ];
  });
}

function reviewConfigsOf(value: unknown) {
  return listOf(value).flatMap((item) => {
    const shaped = fieldsOf(item);
    const actionName = stringOf(shaped?.['actionName']);
    if (shaped === undefined || actionName === undefined) return [];
    return [
      {
        actionName,
        allowedDecisions: listOf(shaped['allowedDecisions']).flatMap((decision) =>
          typeof decision === 'string' ? [decision] : [],
        ),
      },
    ];
  });
}

function questionsOf(value: unknown) {
  return listOf(value).flatMap((item) => {
    const shaped = fieldsOf(item);
    const id = stringOf(shaped?.['id']);
    const question = stringOf(shaped?.['question']);
    if (shaped === undefined || id === undefined || question === undefined) return [];
    const header = stringOf(shaped['header']);
    const detail = stringOf(shaped['detail']);
    const multiSelect = shaped['multiSelect'];
    const intent = fieldsOf(shaped['intent']);
    const approve = stringOf(intent?.['approve']);
    const callId = stringOf(intent?.['callId']);
    return [
      {
        id,
        question,
        ...(header !== undefined && { header }),
        ...(detail !== undefined && { detail }),
        ...(shaped['options'] !== undefined && {
          options: listOf(shaped['options']).flatMap((option) => {
            const fields = fieldsOf(option);
            const label = stringOf(fields?.['label']);
            if (fields === undefined || label === undefined) return [];
            const optionDescription = stringOf(fields['description']);
            return [
              { label, ...(optionDescription !== undefined && { description: optionDescription }) },
            ];
          }),
        }),
        ...(typeof multiSelect === 'boolean' && { multiSelect }),
        ...(intent?.['kind'] === 'plan-review' &&
          approve !== undefined && {
            intent: {
              kind: 'plan-review' as const,
              approve,
              ...(callId !== undefined && { callId }),
            },
          }),
      },
    ];
  });
}

/**
 * 一顆中斷的酬載，以 `kind` 判別。核准的 `actionRequests` 不帶 `callId`（讀方不讀，日誌那側另外記）。
 *
 * 認不得的只留 `kind`，沒有 `kind` 也沒有 `actionRequests` 的整個空著：讀方對它明著壞掉，讀的只有這一格。
 */
export function interruptPayloadOf(value: unknown): InterruptPayload {
  const shaped = fieldsOf(value);
  const kind = shaped?.['kind'];
  if (shaped === undefined) return {};
  if (kind === 'approval') {
    return {
      kind,
      actionRequests: actionRequestsOf(shaped['actionRequests']),
      reviewConfigs: reviewConfigsOf(shaped['reviewConfigs']),
    };
  }
  if (kind === undefined && Array.isArray(shaped['actionRequests'])) {
    return {
      actionRequests: actionRequestsOf(shaped['actionRequests']),
      ...(Array.isArray(shaped['reviewConfigs']) && {
        reviewConfigs: reviewConfigsOf(shaped['reviewConfigs']),
      }),
    };
  }
  if (kind === 'question') {
    const origin = fieldsOf(shaped['origin']);
    const server = stringOf(origin?.['server']);
    const tool = stringOf(origin?.['tool']);
    return {
      kind,
      questions: questionsOf(shaped['questions']),
      ...(origin?.['kind'] === 'mcp-elicitation' &&
        server !== undefined &&
        tool !== undefined && {
          origin: {
            kind: 'mcp-elicitation' as const,
            server,
            tool,
            arguments: wireJsonOf(origin['arguments']),
          },
        }),
    };
  }
  if (kind === 'host_tool') {
    const args = fieldsOf(shaped['args']) ?? {};
    return {
      kind,
      name: stringOf(shaped['name']) ?? '',
      args: Object.fromEntries(Object.entries(args).map(([key, arg]) => [key, wireJsonOf(arg)])),
    };
  }
  if (kind === 'unknown_outcome') {
    // 欄位不合就只留 `kind`：讀方對認得的種類缺欄位整框丟掉。不逐格挑，少一筆不明的卡比沒有卡更糟。
    return readUnknownOutcomePayload(shaped) ?? { kind };
  }
  return typeof kind === 'string' ? { kind } : {};
}
