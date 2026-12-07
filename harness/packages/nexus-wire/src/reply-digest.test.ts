import { describe, expect, it } from 'vitest';

import { emptyConversation, reduceAll, restoreReply } from './conversation.js';
import type { AiEntry } from './conversation.js';
import type { Event } from './protocol.js';
import { replyDigest } from './reply-digest.js';

const frame = (data: Record<string, unknown>): Event =>
  ({
    type: 'event',
    method: 'messages',
    params: { namespace: [], timestamp: 0, data },
  }) as unknown as Event;

const reply = (deltas: readonly string[], finish: Record<string, unknown> = {}): Event[] => [
  frame({ event: 'message-start', role: 'ai', run_id: 'r1', id: 'run-r1' }),
  ...deltas.map((text) =>
    frame({
      event: 'content-block-delta',
      run_id: 'r1',
      index: 0,
      delta: { type: 'text-delta', text },
    }),
  ),
  frame({ event: 'message-finish', run_id: 'r1', ...finish }),
];

const folded = (events: Event[]) => reduceAll(emptyConversation(), events);
const entry = (events: Event[]) => folded(events).entries[0] as AiEntry;

describe('message-finish 的定稿指紋（#3572）', () => {
  const digest = replyDigest('甲乙丙', '');

  it('拼出來的字跟定稿一樣：不標', () => {
    expect(entry(reply(['甲', '乙丙'], { digest })).mismatch).toBeUndefined();
  });

  it.each([
    ['漏字', ['甲', '丙']],
    ['重字', ['甲', '乙丙', '乙丙']],
    ['順序錯', ['乙丙', '甲']],
  ])('%s：標在那一則上，帶兩邊的指紋', (_name, deltas) => {
    expect(entry(reply(deltas, { digest })).mismatch).toEqual({
      expected: digest,
      actual: replyDigest(deltas.join(''), ''),
    });
  });

  it('只有推理對不上也標', () => {
    const wrong = replyDigest('甲乙丙', '想過');
    expect(entry(reply(['甲乙丙'], { digest: wrong })).mismatch?.expected).toEqual(wrong);
  });

  it('沒帶指紋（歷史、舊 server）或形狀不對：不比', () => {
    expect(entry(reply(['甲'])).mismatch).toBeUndefined();
    expect(entry(reply(['甲'], { digest: { text: 1 } })).mismatch).toBeUndefined();
  });

  it('換成歷史那份：同一個訊息 id 的那則換字、拿掉記號，格子的 key 不變', () => {
    const broken = folded(reply(['甲'], { digest }));
    const source = entry(reply(['甲乙丙']));
    const restored = restoreReply(broken, { ...source, id: 'history-7' });
    expect(restored.entries).toHaveLength(1);
    expect(restored.entries[0]).toMatchObject({ id: 'r1', text: '甲乙丙' });
    expect((restored.entries[0] as AiEntry).mismatch).toBeUndefined();
  });

  it('沒標記號的那則不換', () => {
    const fine = folded(reply(['甲乙丙'], { digest }));
    expect(restoreReply(fine, { ...entry(reply(['別的'])), id: 'history-7' })).toBe(fine);
  });
});
