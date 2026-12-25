import type {
  EmbeddingSettingsCommand,
  EmbeddingSettingsStatus,
  EmbeddingSettingsResult,
  GlobalMaterialRunBudgetResult,
  GlobalMaterialRunBudgetSnapshot,
  GlobalMaterialRunBudgetUpdate,
} from '@closure/shared-contracts';
import { getDesktopNamespace } from './callDesktop';

function api() {
  const bridge = getDesktopNamespace('localMl');
  if (!bridge) throw new Error('embedding-settings-unavailable');
  return bridge;
}

export function readEmbeddingSettings(): Promise<EmbeddingSettingsStatus> {
  return api().embeddingRead();
}
export function commandEmbeddingSettings(
  input: EmbeddingSettingsCommand,
): Promise<EmbeddingSettingsResult> {
  return api().embeddingCommand(input);
}
export function readGlobalMaterialBudget(): Promise<GlobalMaterialRunBudgetSnapshot> {
  return api().embeddingReadGlobalBudget();
}
export function updateGlobalMaterialBudget(
  input: GlobalMaterialRunBudgetUpdate,
): Promise<GlobalMaterialRunBudgetResult> {
  return api().embeddingUpdateGlobalBudget(input);
}
export function onEmbeddingSettingsChanged(
  listener: (status: EmbeddingSettingsStatus) => void,
): () => void {
  return api().embeddingOnChanged(listener);
}
