import { describe, expect, it } from 'vitest';
import { sourceLifecycleRefSchema, sourceRefSchema } from '../src/index';

describe('source reference public barrel compatibility', () => {
  it('keeps historical storyboard references readable at their existing schema name', () => {
    const reference = { module: 'novel', entity_id: 'chapter-1' };
    expect(sourceRefSchema.parse(reference)).toEqual(reference);
    expect(sourceLifecycleRefSchema.safeParse(reference).success).toBe(false);
  });

  it('exposes the canonical lifecycle reference without changing the storyboard shape', () => {
    const reference = {
      work: { namespace: 'project', workId: 'work-1', registryId: '12345' },
      domain: 'chapter-file',
      sourceId: 'chapter-1',
    };
    expect(sourceLifecycleRefSchema.parse(reference)).toEqual(reference);
    expect(sourceRefSchema.safeParse(reference).success).toBe(false);
  });
});
