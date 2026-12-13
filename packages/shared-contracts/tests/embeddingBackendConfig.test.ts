// The backend is an optional explicit choice, independent of remote ModelRefs.
import { describe, expect, it } from 'vitest';
import { modelConfigSchema, modelConfigSaveSchema } from '../src/contracts/model';

describe('embedding backend schema', () => {
  it('keeps legacy configs absent and remote by default without migration', () => {
    for (const schema of [modelConfigSchema, modelConfigSaveSchema]) {
      const config = schema.parse({ keys: [] });
      expect(config).not.toHaveProperty('embeddingBackend');
      expect(config.embeddingBackend ?? 'remote').toBe('remote');
    }
  });
  it('accepts local without a fabricated provider key and explicit remote', () => {
    for (const schema of [modelConfigSchema, modelConfigSaveSchema]) {
      for (const embeddingBackend of ['local', 'remote'] as const) {
        expect(schema.parse({ keys: [], embeddingBackend })).toEqual({
          keys: [],
          embeddingBackend,
        });
      }
    }
  });
  it('rejects invalid backend values on both schema faces', () => {
    for (const schema of [modelConfigSchema, modelConfigSaveSchema]) {
      for (const embeddingBackend of ['', 'auto', 'LOCAL', null, false, 1, {}, []]) {
        expect(schema.safeParse({ keys: [], embeddingBackend }).success).toBe(false);
      }
    }
  });
  it('preserves existing refs slots pools and load-only preset semantics', () => {
    const ref = { keyId: 'cloud', modelId: 'text-embedding-3-small' };
    const config = {
      keys: [],
      embeddingBackend: 'local' as const,
      embeddingModel: ref,
      rerankModel: ref,
      visionModel: ref,
      taskModels: { extraction: ref },
      pools: { authors: [ref] },
      activePreset: 'Saved',
    };
    expect(modelConfigSchema.parse(config)).toEqual(config);
    const { activePreset: _preset, ...save } = config;
    expect(modelConfigSaveSchema.parse(config)).toEqual(save);
  });
});
