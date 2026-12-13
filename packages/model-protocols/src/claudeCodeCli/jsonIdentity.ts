/**
 * A deliberately narrow, lossless JSON identity proof for visible text followed
 * by the SDK's format control. Each raw object's re-encoding must preserve every
 * token apart from JSON whitespace. Only the subsequent complete value comparison
 * ignores object-key insertion order; arrays and all fields/scalars stay exact.
 */
function jsonTreeSize(root: unknown): number | undefined {
  const pending: { value: unknown; depth: number }[] = [{ value: root, depth: 0 }];
  let nodes = 0;
  const brokenSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (++nodes > 16384 || depth > 64) return;
    if (value === null || typeof value === 'boolean') continue;
    if (typeof value === 'string') {
      if (brokenSurrogate.test(value)) return;
      continue;
    }
    if (typeof value === 'number') {
      if (
        !Number.isFinite(value) ||
        Object.is(value, -0) ||
        (Number.isInteger(value) && !Number.isSafeInteger(value))
      )
        return;
      // Canonical fractional tokens can round-trip without changing. The final
      // whole-text equality still rejects lossy decimals and normalized 1.0/1e0.
      continue;
    }
    if (
      typeof value !== 'object' ||
      Object.getPrototypeOf(value) !== (Array.isArray(value) ? Array.prototype : Object.prototype)
    )
      return;
    if (
      Array.isArray(value) &&
      (Object.keys(value).length !== value.length ||
        Object.keys(value).some((key, index) => key !== String(index)))
    )
      return;
    for (const [key, item] of Object.entries(value)) {
      if (brokenSurrogate.test(key)) return;
      pending.push({ value: item, depth: depth + 1 });
    }
  }
  return nodes;
}
/** Called only after both trees satisfy the bounded plain-JSON checks. */
function sameCompleteValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left))
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => sameCompleteValue(item, right[index]))
    );
  if (
    !left ||
    !right ||
    typeof left !== 'object' ||
    typeof right !== 'object' ||
    Array.isArray(right)
  )
    return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        Object.hasOwn(right, key) &&
        sameCompleteValue(Reflect.get(left, key), Reflect.get(right, key)),
    )
  );
}
/** Pure classification, never includes provider bodies, keys or scalar values. */
export function claudeJsonObjectIdentityFailure(
  text: string,
  expected: unknown,
): 'notcanonical' | 'different' | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return 'notcanonical';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'notcanonical';
  const parsedSize = jsonTreeSize(parsed);
  if (parsedSize === undefined) return 'notcanonical';
  let compact = '',
    quoted = false,
    escaped = false;
  for (const char of text) {
    if (quoted) {
      compact += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') {
      quoted = true;
      compact += char;
    } else if (![' ', '\t', '\r', '\n'].includes(char)) compact += char;
  }
  // Do not sort raw keys or normalize escapes/numbers before this proof.
  if (compact !== JSON.stringify(parsed)) return 'notcanonical';
  const expectedSize = jsonTreeSize(expected);
  if (expectedSize === undefined) return 'different';
  if (parsedSize + expectedSize > 16384) return 'notcanonical';
  return sameCompleteValue(parsed, expected) ? undefined : 'different';
}
export function isLosslessClaudeJsonObject(text: string, expected: unknown): boolean {
  return claudeJsonObjectIdentityFailure(text, expected) === undefined;
}
