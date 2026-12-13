/**
 * Merge HTTP header records case-insensitively so later sources cleanly override
 * earlier headers regardless of casing (e.g. `Authorization` overrides `authorization`
 * and `X-API-Key` overrides `x-api-key`, avoiding duplicate concatenated header values).
 */
export function mergeHeadersCaseInsensitive(
  ...sources: Array<Readonly<Record<string, string>> | undefined>
): Record<string, string> {
  const merged: Record<string, string> = {};
  const keyByLower = new Map<string, string>();
  for (const source of sources) {
    if (!source) continue;
    for (const [name, value] of Object.entries(source)) {
      const lower = name.toLowerCase();
      const existing = keyByLower.get(lower);
      if (existing !== undefined && existing !== name) {
        delete merged[existing];
      }
      keyByLower.set(lower, name);
      merged[name] = value;
    }
  }
  return merged;
}
