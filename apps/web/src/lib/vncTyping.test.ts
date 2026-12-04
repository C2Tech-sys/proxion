import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  KEY_EVENT_DELAY_MS,
  MAX_PASTE_CHARS,
  XK_RETURN,
  XK_SHIFT_L,
  XK_TAB,
  needsShift,
  planTyping,
  textToKeyEvents,
  typeText,
  type KeyEvent,
} from './vncTyping';

/** Collapses events to `[keysym, down]` for compact assertions. */
function simple(events: KeyEvent[]): Array<[number, boolean]> {
  return events.map((e) => [e.keysym, e.down]);
}

describe('textToKeyEvents', () => {
  it('maps printable ASCII to its char code as a down/up pair with a null code', () => {
    expect(textToKeyEvents('a')).toEqual([
      { keysym: 0x61, code: null, down: true },
      { keysym: 0x61, code: null, down: false },
    ]);
  });

  it('wraps uppercase letters and shifted symbols in an explicit Shift press and release', () => {
    // QEMU does not press Shift itself: a bare 'A' arrives as 'a' and a bare ':' as ';'.
    expect(textToKeyEvents('A:')).toEqual([
      { keysym: XK_SHIFT_L, code: 'ShiftLeft', down: true },
      { keysym: 0x41, code: null, down: true },
      { keysym: 0x41, code: null, down: false },
      { keysym: XK_SHIFT_L, code: 'ShiftLeft', down: false },
      { keysym: XK_SHIFT_L, code: 'ShiftLeft', down: true },
      { keysym: 0x3a, code: null, down: true },
      { keysym: 0x3a, code: null, down: false },
      { keysym: XK_SHIFT_L, code: 'ShiftLeft', down: false },
    ]);
    expect(XK_SHIFT_L).toBe(0xffe1);
  });

  it('sends unshifted characters without Shift', () => {
    expect(simple(textToKeyEvents('a;1 '))).toEqual([
      [0x61, true],
      [0x61, false],
      [0x3b, true],
      [0x3b, false],
      [0x31, true],
      [0x31, false],
      [0x20, true],
      [0x20, false],
    ]);
  });

  it('knows exactly which US-layout characters need Shift', () => {
    const shifted = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ~!@#$%^&*()_+{}|:"<>?';
    const plain = "abcdefghijklmnopqrstuvwxyz0123456789`-=[]\\;',./ ";
    for (const ch of shifted) expect([ch, needsShift(ch.charCodeAt(0))]).toEqual([ch, true]);
    for (const ch of plain) expect([ch, needsShift(ch.charCodeAt(0))]).toEqual([ch, false]);
    expect(shifted.length + plain.length).toBe(95); // every printable ASCII character
    expect(needsShift(XK_RETURN)).toBe(false);
    expect(needsShift(XK_TAB)).toBe(false);
    expect(needsShift(0xe9)).toBe(false);
  });

  it('maps \\n, \\r\\n and a lone \\r to a single Return, and \\t to Tab', () => {
    const ret = [
      [XK_RETURN, true],
      [XK_RETURN, false],
    ];
    expect(simple(textToKeyEvents('\n'))).toEqual(ret);
    expect(simple(textToKeyEvents('\r\n'))).toEqual(ret);
    expect(simple(textToKeyEvents('\r'))).toEqual(ret);
    expect(simple(textToKeyEvents('\r\r'))).toEqual([...ret, ...ret]);
    expect(simple(textToKeyEvents('\t'))).toEqual([
      [XK_TAB, true],
      [XK_TAB, false],
    ]);
    expect(XK_RETURN).toBe(0xff0d);
    expect(XK_TAB).toBe(0xff09);
  });

  it('maps Latin-1 characters to their Latin-1 keysym', () => {
    expect(simple(textToKeyEvents('é£ ÿ')).filter(([, down]) => down)).toEqual([
      [0xe9, true],
      [0xa3, true],
      [0xa0, true],
      [0xff, true],
    ]);
  });

  it('skips other control characters, emoji and CJK, and counts them', () => {
    const plan = planTyping('a\u0007b\u{1F600}c漢\u007f');
    expect(plan.typed).toBe(3);
    expect(plan.skipped).toBe(4); // BEL, emoji (one code point), CJK, DEL
    expect(simple(plan.events).filter(([, down]) => down)).toEqual([
      [0x61, true],
      [0x62, true],
      [0x63, true],
    ]);
  });

  it('counts a CRLF as one typed character', () => {
    const plan = planTyping('a\r\nb');
    expect(plan.typed).toBe(3);
    expect(plan.skipped).toBe(0);
  });

  it('returns nothing for empty text', () => {
    expect(planTyping('')).toEqual({ strokes: [], events: [], typed: 0, skipped: 0 });
  });

  it('exposes the max paste length', () => {
    expect(MAX_PASTE_CHARS).toBe(4096);
  });
});

describe('typeText', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("emits each character's events in order (Shift around the capital) and resolves typed/skipped", async () => {
    const sendKey = vi.fn();
    const result = await typeText({ sendKey }, 'aB\n\u{1F600}', { delayMs: 0 });
    expect(result).toEqual({ typed: 3, skipped: 1 });
    expect(sendKey.mock.calls).toEqual([
      [0x61, null, true],
      [0x61, null, false],
      [XK_SHIFT_L, 'ShiftLeft', true],
      [0x42, null, true],
      [0x42, null, false],
      [XK_SHIFT_L, 'ShiftLeft', false],
      [XK_RETURN, null, true],
      [XK_RETURN, null, false],
    ]);
  });

  it('waits delayMs per key event (fake timers)', async () => {
    vi.useFakeTimers();
    const sendKey = vi.fn();
    const promise = typeText({ sendKey }, 'abC', { delayMs: 10 });

    // 'a' (2 events) goes out immediately, 'b' only after 2 x 10 ms.
    expect(sendKey).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(19);
    expect(sendKey).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sendKey).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(20);
    expect(sendKey).toHaveBeenCalledTimes(8); // 'C' is 4 events

    await expect(promise).resolves.toEqual({ typed: 3, skipped: 0 });
  });

  it('defaults to 11 ms per key event', async () => {
    expect(KEY_EVENT_DELAY_MS).toBe(11);
    vi.useFakeTimers();
    const sendKey = vi.fn();
    const promise = typeText({ sendKey }, 'Ab');
    expect(sendKey).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(43); // 4 events x 11 ms, less one
    expect(sendKey).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(sendKey).toHaveBeenCalledTimes(6);
    await promise;
  });

  it('never outruns QEMU, which plays one key event per 10 ms and drops past a full queue', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const sentAt: number[] = [];
    const sendKey = vi.fn(() => sentAt.push(Date.now() - start));
    const promise = typeText({ sendKey }, 'Ab:'.repeat(400));
    await vi.runAllTimersAsync();
    await promise;

    expect(sentAt).toHaveLength(400 * 10);
    // Model of QEMU's keyboard queue: each event is free to play 10 ms after the one before it.
    let freeAt = 0;
    let worstBacklog = 0;
    for (const t of sentAt) {
      freeAt = Math.max(freeAt, t) + 10;
      worstBacklog = Math.max(worstBacklog, Math.ceil((freeAt - t) / 10));
    }
    // A stroke's 4 events arrive together, so a handful wait; nowhere near the ~340 it can hold.
    expect(worstBacklog).toBeLessThanOrEqual(8);
  });

  it('aborts mid-way and resolves with what was typed', async () => {
    vi.useFakeTimers();
    const sendKey = vi.fn();
    const controller = new AbortController();
    const promise = typeText({ sendKey }, 'abcd\u{1F600}', {
      delayMs: 10,
      signal: controller.signal,
    });

    await vi.advanceTimersByTimeAsync(20); // 'a' and 'b' sent
    expect(sendKey).toHaveBeenCalledTimes(4);
    controller.abort();
    await expect(promise).resolves.toEqual({ typed: 2, skipped: 1 });
    await vi.advanceTimersByTimeAsync(100);
    expect(sendKey).toHaveBeenCalledTimes(4);
  });

  it('types nothing when already aborted', async () => {
    const sendKey = vi.fn();
    const controller = new AbortController();
    controller.abort();
    await expect(typeText({ sendKey }, 'abc', { signal: controller.signal })).resolves.toEqual({
      typed: 0,
      skipped: 0,
    });
    expect(sendKey).not.toHaveBeenCalled();
  });

  it('never leaves Shift held when aborted after a shifted character', async () => {
    vi.useFakeTimers();
    const sendKey = vi.fn();
    const controller = new AbortController();
    const promise = typeText({ sendKey }, 'ABC', { delayMs: 10, signal: controller.signal });
    expect(sendKey).toHaveBeenCalledTimes(4); // Shift down, A down, A up, Shift up
    controller.abort();
    await expect(promise).resolves.toEqual({ typed: 1, skipped: 0 });
    const shiftEvents = sendKey.mock.calls.filter(([keysym]) => keysym === XK_SHIFT_L);
    expect(shiftEvents.map(([, , down]) => down)).toEqual([true, false]);
  });

  it('reports progress per character', async () => {
    const onProgress = vi.fn();
    await typeText({ sendKey: vi.fn() }, 'ab', { delayMs: 0, onProgress });
    expect(onProgress.mock.calls).toEqual([
      [1, 2],
      [2, 2],
    ]);
  });
});
