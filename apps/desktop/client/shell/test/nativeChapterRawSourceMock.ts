import { vi } from 'vitest';

/** Existing handler unit fixtures simulate saved fields; actual file/native proof uses separate fixtures. */
export function readMockChapterProjectSource(
  bff: Pick<typeof import('../main/sync'), 'loadProject' | 'onFieldEdited'>,
  projectDir: string,
): Record<string, unknown> {
  const loaded = vi.mocked(bff.loadProject).mock.results.at(-1)?.value;
  if (loaded === null || typeof loaded !== 'object')
    throw new Error('unit source document unavailable');
  const doc = structuredClone(loaded) as Record<string, unknown>;
  const metadata = (doc.field_metadata ??= {}) as Record<
    string,
    { version?: number; locked?: boolean }
  >;
  const edits = vi.mocked(bff.onFieldEdited);
  for (const [index, [dir, field, data]] of edits.mock.calls.entries()) {
    if (dir !== projectDir || edits.mock.results[index]?.type === 'throw') continue;
    doc[field === 'outline' ? 'outline_v2' : field] = structuredClone(data);
    metadata[field] = { ...metadata[field], version: (metadata[field]?.version ?? 0) + 1 };
  }
  return doc;
}
