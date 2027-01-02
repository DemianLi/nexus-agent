/**
 * 父行程（`eval:tau2`）與 τ² 那一側（`driver.py`）之間的協定：stdio 上一行一個 JSON。
 *
 * 嚴格輪流：`run` 之後，對方每送一則 `user` 或 `tool_result`，我們回一則 `tool_call` 或 `reply`；
 * 對方隨時可以改送 `end`（使用者結束、步數上限、判分完成）或 `error`。
 */
import { z } from 'zod';

const toolSchema = z.object({
  name: z.string(),
  description: z.string(),
  parameters: z.record(z.string(), z.unknown()),
  type: z.enum(['read', 'write', 'think', 'generic']),
});

const messageSchema = z.object({
  role: z.string(),
  content: z.string().nullable(),
  toolCalls: z.array(z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()) })),
  error: z.boolean(),
});

export const driverMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('domain'),
    tools: z.array(toolSchema),
    policy: z.string(),
    splits: z.record(z.string(), z.array(z.string())),
  }),
  z.object({ type: z.literal('user'), content: z.string() }),
  z.object({
    type: z.literal('tool_result'),
    id: z.string(),
    content: z.string(),
    error: z.boolean(),
  }),
  z.object({
    type: z.literal('end'),
    taskId: z.string(),
    terminationReason: z.string(),
    reward: z.number(),
    dbMatch: z.boolean().nullable(),
    messages: z.array(messageSchema),
  }),
  z.object({ type: z.literal('error'), message: z.string() }),
]);

export type DriverMessage = z.infer<typeof driverMessageSchema>;
export type DomainDescription = Extract<DriverMessage, { type: 'domain' }>;
export type DriverEnd = Extract<DriverMessage, { type: 'end' }>;
export type DriverTool = DomainDescription['tools'][number];
export type TrajectoryMessage = DriverEnd['messages'][number];

export interface UserSpec {
  readonly model: string;
  readonly apiBase: string;
  readonly temperature?: number;
}

/** 每個要建 τ² 環境的指令都帶的那兩項。 */
export interface DomainArgs {
  readonly domain: string;
  readonly envKwargs: Readonly<Record<string, string>>;
}

export type DriverCommand =
  | ({ readonly cmd: 'describe' } & DomainArgs)
  | (DomainArgs & {
      readonly cmd: 'run';
      readonly taskId: string;
      readonly seed: number;
      readonly maxSteps: number;
      readonly user: UserSpec;
    })
  | { readonly cmd: 'tool_call'; readonly name: string; readonly arguments: unknown }
  | { readonly cmd: 'reply'; readonly content: string }
  | { readonly cmd: 'abort' };

export interface Tau2Driver {
  send(command: DriverCommand): void;
  /** 下一則訊息；對方結束了就拋。 */
  next(): Promise<DriverMessage>;
  close(): Promise<void>;
}
