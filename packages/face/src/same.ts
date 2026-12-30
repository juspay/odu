/**
 * WHEN TWO VALUES SAY THE SAME THING — the `equals` a memo is given when it
 * builds a new object or array on every upstream change.
 *
 * A memo's default gate is identity, so one that returns `{ failing, active }`
 * or `[...keys]` hands every reader a new value each time anything upstream
 * moves, equal or not, and every reader runs again: Solid's development
 * runtime names that `UNSTABLE_MEMO_OUTPUT`. These two are the only ways this
 * board compares by value, and both are shallow on purpose: a field or an
 * item that is itself an object is compared by identity, which is what the
 * memo upstream of it already decided.
 */

/** Two arrays with the same items, in order, by identity. */
export function sameItems<T>(
  a: readonly T[] | null | undefined,
  b: readonly T[] | null | undefined,
): boolean {
  if (a === b) return true;
  if (a == null || b == null || a.length !== b.length) return false;
  return a.every((item, index) => Object.is(item, b[index]));
}

/** Two objects with the same own fields, each by identity. Anything that is
 *  not an object is compared by identity. */
export function sameFields<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(b, key) &&
      Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
  );
}
