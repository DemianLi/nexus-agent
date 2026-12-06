import { INBOX } from './inbox.js';
import type { Event } from './protocol.js';

export const ROOT = ['model_request:1'];

let seq = 0;
export function frame(method: string, namespace: readonly string[], data: unknown): Event {
  const current = seq++;
  return {
    type: 'event',
    seq: current,
    event_id: `t:${current}`,
    method,
    params: { namespace, timestamp: 0, data },
  } as Event;
}

export const dataFrame = (
  method: string,
  data: unknown,
  namespace: readonly string[] = [],
): Event => frame(method, namespace, data);

export const running = () => frame('lifecycle', [], { event: 'running', graph_name: 'root' });
export const completed = () => frame('lifecycle', [], { event: 'completed', graph_name: 'root' });

export const said = (text: string): Event =>
  frame('custom', [], { name: INBOX, payload: { items: [], claimed: { id: `q-${seq}`, text } } });

export function reply(
  id: string,
  text: string,
  namespace: readonly string[] = ROOT,
  finish = true,
): Event[] {
  return [
    frame('messages', namespace, { event: 'message-start', id: `run-${id}`, run_id: id }),
    frame('messages', namespace, {
      event: 'content-block-delta',
      index: 0,
      delta: { type: 'text-delta', text },
      run_id: id,
    }),
    ...(finish
      ? [frame('messages', namespace, { event: 'message-finish', reason: 'stop', run_id: id })]
      : []),
  ];
}
