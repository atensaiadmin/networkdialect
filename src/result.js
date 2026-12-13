/**
 * Command results, and the small amount of text formatting they need.
 *
 * Every command returns the same shape so a test can assert on `ok` without
 * matching strings, and print `output` when it wants the device's own words.
 */

/**
 * @typedef {object} Result
 * @property {boolean} ok        did the device accept the command
 * @property {string[]} lines    output lines, already ordered
 * @property {string} output     the same lines joined for printing
 * @property {string|null} error a stable reason when ok is false
 */

const finish = (ok, lines, error) => ({
  ok,
  lines,
  output: lines.join("\n"),
  error: error ?? null,
});

/** The command ran. `lines` is whatever the device would print. */
export const accepted = (lines = []) => finish(true, lines, null);

/**
 * The command was refused. `error` is a stable phrase for assertions; `lines`
 * is what a person sees.
 */
export const refused = (error, lines = []) => finish(false, lines.length ? lines : [error], error);

/** Split a typed line into argv, collapsing runs of whitespace. */
export function tokenize(line) {
  const text = String(line ?? "").trim();
  return text ? text.split(/\s+/) : [];
}
