/**
 * Deterministic formatting helpers.
 *
 * No clocks, no locale, no randomness: the same state must always print the
 * same bytes, on every platform, in Node and in a browser.
 */

/**
 * A UUID-shaped identifier derived from a name.
 *
 * Open vSwitch prints a UUID for each bridge. A random one would make output
 * differ between runs, which is the one thing this module cannot do, so the
 * identifier is hashed from the name instead. It is stable, syntactically
 * valid, and not pretending to be a real UUID.
 */
export function stableId(name) {
  const hex = (n) => (n >>> 0).toString(16).padStart(8, "0");
  const text = String(name);
  const parts = [fnv1a(text), fnv1a(`${text}#1`), fnv1a(`${text}#2`), fnv1a(`${text}#3`)];
  const s = parts.map(hex).join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

/** FNV-1a, 32 bit. Small, fast, and identical everywhere. */
export function fnv1a(text, seed = 0x811c9dc5) {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Left-align and pad to `width`, the way a CLI column does. */
export const pad = (value, width) => String(value).padEnd(width);
