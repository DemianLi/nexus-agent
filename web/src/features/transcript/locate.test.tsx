import { emptyConversation, reduceAll } from '@nexus/wire';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Transcript } from '@/features/transcript/transcript';
import { Script } from '@/test/conversation-frames';

import { findTranscriptItem, locateTranscriptItem, registerTranscriptScroller } from './locate';

/**
 * 「定位」怎麼捲（[#1033](https://github.com/DemianLi/nexus-agent/issues/1033)）：串流中對話區在自動捲到底，對靠近底部的目標直接
 * `scrollIntoView` 停不下它（理由見 `locate.ts` 檔頭），所以要走對話區自己登記的 `scrollToMessage`。
 */

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

function item(id: string): HTMLElement {
  const el = document.createElement('div');
  el.setAttribute('data-slot', 'message-scroller-item');
  el.setAttribute('data-message-id', id);
  el.scrollIntoView = vi.fn();
  document.body.append(el);
  return el;
}

describe('locateTranscriptItem', () => {
  it('有登記的捲動就走它、傳條目 id，不再自己 scrollIntoView', () => {
    const scrollTo = vi.fn(() => true);
    const unregister = registerTranscriptScroller(scrollTo);
    const target = item('tool-1');
    locateTranscriptItem('tool-1');
    expect(scrollTo).toHaveBeenCalledWith('tool-1');
    expect(target.scrollIntoView).not.toHaveBeenCalled();
    unregister();
  });

  it('登記的那條回 false（對話區沒有這一格）時退回 scrollIntoView', () => {
    const unregister = registerTranscriptScroller(() => false);
    const target = item('tool-1');
    locateTranscriptItem('tool-1');
    expect(target.scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'auto' });
    unregister();
  });

  it('沒登記（對話區還沒掛）時退回 scrollIntoView', () => {
    const target = item('tool-1');
    locateTranscriptItem('tool-1');
    expect(target.scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('取消登記只收掉自己那一份：後登記的不會被先前那一份的取消函式拔掉', () => {
    const first = vi.fn(() => true);
    const second = vi.fn(() => true);
    const unregisterFirst = registerTranscriptScroller(first);
    const unregisterSecond = registerTranscriptScroller(second);
    unregisterFirst();
    item('a');
    locateTranscriptItem('a');
    expect(second).toHaveBeenCalledWith('a');
    expect(first).not.toHaveBeenCalled();
    unregisterSecond();
    const target = item('b');
    locateTranscriptItem('b');
    expect(target.scrollIntoView).toHaveBeenCalledTimes(1);
  });
});

describe('Transcript 掛上時登記自己的捲動', () => {
  function mountWithTool() {
    const script = new Script();
    const state = reduceAll(emptyConversation(), [
      script.running(),
      ...script.human('history-0', '讀一下'),
      script.openAi('live'),
    ]);
    return render(<Transcript state={state} isFresh={() => false} />);
  }

  it('掛上之後定位走對話區的 scrollToMessage；卸下之後退回', () => {
    const view = mountWithTool();
    const target = findTranscriptItem('history-0');
    expect(target).toBeDefined();
    const spy = vi.fn();
    target!.scrollIntoView = spy;
    locateTranscriptItem('history-0');
    // 走原語的 scrollToMessage：它自己捲 viewport，沒有人呼叫元素的 scrollIntoView。
    expect(spy).not.toHaveBeenCalled();

    view.unmount();
    const orphan = item('history-0');
    locateTranscriptItem('history-0');
    expect(orphan.scrollIntoView).toHaveBeenCalledTimes(1);
  });
});
