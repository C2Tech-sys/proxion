/**
 * Turns text into noVNC key events so the console's "Paste" can *type* into the guest.
 *
 * noVNC's `clipboardPasteFrom` only sends a VNC ClientCutText message, which QEMU's VNC server
 * forwards into the guest solely when the VM runs a clipboard agent (qemu-vdagent + spice-vdagent
 * inside the guest). Almost no Proxmox VM has that, so pasting that way silently does nothing.
 * Sending the characters as keystrokes works against any guest, at the cost of assuming a US
 * keyboard layout: X11 Latin-1 keysyms equal their code points, so the character's keysym is sent
 * with a null `code`.
 *
 * QEMU does NOT press Shift for you. It turns a keysym into the physical key that carries it and
 * leaves the modifiers as the client last set them, so a bare `A` arrives as `a` and a bare `:`
 * as `;`. Every character that needs Shift on a US keyboard is therefore wrapped in an explicit
 * Shift press and release.
 */

/** Default pause per key event: just over QEMU's 10 ms `key-delay-ms`, so its queue never grows. */
export const KEY_EVENT_DELAY_MS = 11;

/** Longest text the Paste dialog will type (typing is slow and cannot be interrupted in the guest). */
export const MAX_PASTE_CHARS = 4096;

export const XK_RETURN = 0xff0d;
export const XK_TAB = 0xff09;
export const XK_SHIFT_L = 0xffe1;

/** Characters typed with Shift held on a US keyboard, besides A-Z. */
const SHIFTED_SYMBOLS = '~!@#$%^&*()_+{}|:"<>?';

/** Whether typing this keysym on a US keyboard needs Shift. */
export function needsShift(keysym: number): boolean {
  if (keysym >= 0x41 && keysym <= 0x5a) return true;
  return keysym <= 0x7e && SHIFTED_SYMBOLS.includes(String.fromCharCode(keysym));
}

export interface KeyEvent {
  /** X11 keysym. */
  keysym: number;
  /** Physical key code (DOM `KeyboardEvent.code`); null lets noVNC/QEMU derive it from the keysym. */
  code: string | null;
  down: boolean;
}

export interface TypingPlan {
  /** One entry per typed character: its key events in order (wrapped in Shift when needed). */
  strokes: KeyEvent[][];
  /** Every stroke's events, flattened in order. */
  events: KeyEvent[];
  /** Characters that map to a key (a CRLF pair counts once). */
  typed: number;
  /** Characters with no keysym (control chars, emoji, CJK, ...). */
  skipped: number;
}

/** Keysym for one code point, or null when it cannot be typed. */
function keysymFor(codePoint: number): number | null {
  if (codePoint >= 0x20 && codePoint <= 0x7e) return codePoint;
  if (codePoint >= 0xa0 && codePoint <= 0xff) return codePoint;
  if (codePoint === 0x0a || codePoint === 0x0d) return XK_RETURN;
  if (codePoint === 0x09) return XK_TAB;
  return null;
}

/** Maps `text` to key events plus how many characters were typed/skipped. */
export function planTyping(text: string): TypingPlan {
  const strokes: KeyEvent[][] = [];
  let skipped = 0;
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    const cp = chars[i]!.codePointAt(0)!;
    if (cp === 0x0d && chars[i + 1] === '\n') i++; // CRLF is a single Return
    const keysym = keysymFor(cp);
    if (keysym === null) {
      skipped++;
      continue;
    }
    const key: KeyEvent[] = [
      { keysym, code: null, down: true },
      { keysym, code: null, down: false },
    ];
    strokes.push(
      needsShift(keysym)
        ? [
            { keysym: XK_SHIFT_L, code: 'ShiftLeft', down: true },
            ...key,
            { keysym: XK_SHIFT_L, code: 'ShiftLeft', down: false },
          ]
        : key,
    );
  }
  return { strokes, events: strokes.flat(), typed: strokes.length, skipped };
}

/** Each typable character's key events (Shift-wrapped when needed). Untypable characters are dropped. */
export function textToKeyEvents(text: string): KeyEvent[] {
  return planTyping(text).events;
}

/** The slice of noVNC's RFB that typing needs. */
export interface KeySender {
  sendKey(keysym: number, code: string | null, down?: boolean): void;
}

export interface TypeTextOptions {
  /**
   * Pause per key event (a character is 2 events, 4 with Shift). QEMU plays queued key events
   * back one every 10 ms (`key-delay-ms`) and silently drops whatever arrives once about a
   * thousand are waiting, so typing must not run faster than that. Default 11.
   */
  delayMs?: number;
  signal?: AbortSignal;
  /** Called after each typed character with (typedSoFar, totalTypable). */
  onProgress?: (typed: number, total: number) => void;
}

export interface TypeTextResult {
  typed: number;
  skipped: number;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Types `text` into the guest through `rfb.sendKey`, pausing `delayMs` per key event sent (so a
 * Shift-wrapped character waits twice as long as a plain one). Resolves
 * with how many characters were typed before finishing or being aborted, and how many were
 * skipped as untypable (counted over the whole text, even after an abort).
 */
export async function typeText(
  rfb: KeySender,
  text: string,
  { delayMs = KEY_EVENT_DELAY_MS, signal, onProgress }: TypeTextOptions = {},
): Promise<TypeTextResult> {
  const plan = planTyping(text);
  let typed = 0;
  for (const stroke of plan.strokes) {
    if (signal?.aborted) break;
    // A stroke goes out in one go, so an abort can never leave Shift held down in the guest.
    for (const event of stroke) rfb.sendKey(event.keysym, event.code, event.down);
    typed++;
    onProgress?.(typed, plan.typed);
    if (delayMs > 0 && typed < plan.typed) await sleep(delayMs * stroke.length, signal);
  }
  return { typed, skipped: plan.skipped };
}
