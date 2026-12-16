/**
 * The message of a value a plugin or port threw, as text. Anything can be thrown, including
 * values with no string form (a null-prototype object) and errors whose message getter throws.
 * @param {unknown} thrown
 * @returns {string}
 */
export function thrownMessage(thrown) {
  try {
    return String(thrown?.message ?? thrown);
  } catch {
    return `[unprintable ${typeof thrown}]`;
  }
}
