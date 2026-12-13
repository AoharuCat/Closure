import { create } from 'zustand';
import { expect, it, vi } from 'vitest';
import type { ModelConfig } from '@closure/shared-contracts';
import { createSettingsSlice, type SettingsSlice } from '../src/shared/store/settingsSlice';

it('existing settings save projection retains local rerank selection and its saved remote ref', async () => {
  const modelConfig: ModelConfig = {
    keys: [],
    rerankBackend: 'local',
    rerankModel: { keyId: 'remote-key', modelId: 'remote-reranker' },
  };
  const saveModelConfig = vi.fn().mockResolvedValue(undefined);
  window.closureDesktop = {
    settings: { saveModelConfig },
  } as unknown as typeof window.closureDesktop;
  const store = create<SettingsSlice>()((...args) => ({ ...createSettingsSlice(...args) }));
  store.setState({ modelConfig });
  await store.getState().setModelConfig({ ...store.getState().modelConfig, keys: [] });
  expect(saveModelConfig).toHaveBeenCalledWith(expect.objectContaining(modelConfig));
  expect(store.getState().modelConfig).toMatchObject(modelConfig);
});
