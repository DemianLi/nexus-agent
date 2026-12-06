import { createNexusAgent } from '../agent-factory.js';
import { emptyCommandPoint, loopbackRequest } from '../fixtures.js';
import { PrunedMemorySaver } from '../pruned-memory-saver.js';
import { ScriptedChatModel } from '../scripted-model.js';
import { composeAttachSessions } from '../session-attach.js';
import type { createWireHandler, ThreadAgent } from '../wire-handler.js';
import type { ThreadProfile } from './profile.js';
import type { EmbedThreadOwner } from './thread-owner.js';

export async function scriptedThreadAgent(options: {
  readonly profile: ThreadProfile | undefined;
  readonly owner?: EmbedThreadOwner | undefined;
  readonly replies?: number;
}): Promise<ThreadAgent> {
  const { profile, owner, replies = 1 } = options;
  const built = await createNexusAgent({
    model: new ScriptedChatModel({
      turns: Array.from({ length: replies }, () => ({ content: '好' })),
    }),
    checkpointer: new PrunedMemorySaver(),
    plugins: [],
  });
  return {
    agent: built.agent,
    commands: emptyCommandPoint(),
    attachSessions: composeAttachSessions(built),
    dispose: built.dispose,
    ...(profile === undefined ? {} : { profile }),
    ...(owner === undefined ? {} : { owner }),
  };
}

export async function readHistory(
  handler: ReturnType<typeof createWireHandler>,
  url: string,
  headers: Record<string, string> = {},
): Promise<{ readonly type: string; readonly error?: string }> {
  const response = await handler.handle(
    loopbackRequest(url, {
      method: 'GET',
      headers: { 'content-type': 'application/json', ...headers },
    }),
  );
  return (await response.json()) as { readonly type: string; readonly error?: string };
}
