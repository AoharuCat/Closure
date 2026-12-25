import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { createEmptyProjectDocument } from '@closure/storage-engine/sync/projectMigrations';
import { checkFormalProjectStructuralEquivalence } from '../main/ipc/toolHandlers/nativeFormalSourceApply';

describe('nativeFormalSourceApply — checkFormalProjectStructuralEquivalence', () => {
  it('accepts identical documents with harmless YAML key-order or formatting differences', () => {
    const doc = createEmptyProjectDocument('Formal Source Test', 'novel');
    const reorderedRaw = YAML.parse(
      YAML.stringify({
        storyboard: doc.storyboard,
        meta: {
          updated_at: doc.meta.updated_at,
          created_at: doc.meta.created_at,
          version: doc.meta.version,
          type: doc.meta.type,
          name: doc.meta.name,
          id: doc.meta.id,
        },
      }),
    );

    const res = checkFormalProjectStructuralEquivalence(reorderedRaw);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.normalized.meta.id).toBe(doc.meta.id);
      expect(res.normalized.meta.name).toBe('Formal Source Test');
    }
  });

  it('tolerates Zod default hydration on optional sub-objects instead of hard-aborting', () => {
    const doc = createEmptyProjectDocument('Default Hydration Test', 'novel');
    const withSparseNovel = {
      ...doc,
      novel: { chapters: [] },
      assets: {},
    };

    const res = checkFormalProjectStructuralEquivalence(withSparseNovel);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.normalized.assets).toEqual({ characters: [], locations: [], props: [] });
    }
  });

  it('still rejects genuinely schema-invalid project documents cleanly', () => {
    const res = checkFormalProjectStructuralEquivalence({
      meta: { id: '', name: '', type: 'novel', version: -1 },
      storyboard: 'invalid',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toContain('workbench-formal-project-schema-invalid');
    }
  });
});
