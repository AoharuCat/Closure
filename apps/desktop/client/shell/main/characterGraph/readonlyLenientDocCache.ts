import { requireProjectDocumentLenient } from '@closure/shared-contracts';
import { deepFreezeValue } from '@closure/storage-engine/fs/nativeProjectDocumentCache';
import {
  readNativeChapterProjectDocumentWithSha,
  readNativeChapterProjectDocumentWithShaReadonly,
} from '../runtime/nativeChapterSourceReceipt';

type LenientProjectDoc = ReturnType<typeof requireProjectDocumentLenient>;

const readonlyLenientDocCache = new WeakMap<Record<string, unknown>, LenientProjectDoc>();

/**
 * Reads `project.yaml` + lenient-parsed `ProjectDocument` for character-graph commands.
 * - `readonly = false` (write boundary): always reads fresh bytes and parses fresh mutable doc.
 * - `readonly = true` (read/inspect boundary): uses stat-verified readonly cache and caches a
 *   deep-frozen lenient doc keyed by the frozen `raw.doc` reference so callers cannot poison cache.
 */
export function readCharacterGraphProjectDoc(projectPath: string, readonly: boolean) {
  const raw = readonly
    ? readNativeChapterProjectDocumentWithShaReadonly(projectPath)
    : readNativeChapterProjectDocumentWithSha(projectPath);
  if (readonly) {
    const cached = readonlyLenientDocCache.get(raw.doc);
    if (cached) return { raw, document: cached };
  }
  const parsed = requireProjectDocumentLenient(raw.doc, 'readCharacterGraphWriteState');
  if (readonly && Object.isFrozen(raw.doc)) {
    const frozen = deepFreezeValue(parsed);
    readonlyLenientDocCache.set(raw.doc, frozen);
    return { raw, document: frozen };
  }
  return { raw, document: parsed };
}
