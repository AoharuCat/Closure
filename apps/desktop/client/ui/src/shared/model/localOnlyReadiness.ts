import type { CreativePreferences, ModelConfig } from '@closure/shared-contracts';
import { hasEnabledLocalTextModel, validateLocalRef } from '@closure/shared-contracts';
import { translate } from '../i18n/useI18n';
import { useToastStore } from '../store/toastStore';

export type LocalOnlyCreativeFieldsLike = {
  creative_preferences?: unknown;
};

export type LocalOnlyStoreSendState = {
  creativeFields?: LocalOnlyCreativeFieldsLike;
  modelConfig?: ModelConfig;
  resolvedLocale?: string;
};

/** Project-level local-only switch (`creative_preferences.localModelOnly`). */
export function isLocalOnlyProject(
  creativeFields: LocalOnlyCreativeFieldsLike | undefined,
): boolean {
  const preferences = creativeFields?.creative_preferences as CreativePreferences | undefined;
  return preferences?.localModelOnly === true;
}

/**
 * Synchronous local-only dialogue readiness: an enabled local text model must exist (for text
 * dispatch / auto-pick), and when `taskModels.dialogue` is configured its primary ref must resolve
 * to an enabled local model. Fallback chains and non-dialogue slots (writer, review, extraction,
 * image, embedding, rerank, vision, etc.) are not blocked here — the shell drops non-local
 * fallbacks (`filterLocalFallbacks`) and enforces local-only on other slots at dispatch time.
 */
export function localOnlyDialogueReady(modelConfig: ModelConfig | undefined): boolean {
  if (!modelConfig || !hasEnabledLocalTextModel(modelConfig)) return false;
  const dialogue = modelConfig.taskModels?.dialogue;
  if (!dialogue) return true;
  return (
    validateLocalRef(
      modelConfig,
      { keyId: dialogue.keyId, modelId: dialogue.modelId },
      'taskModels.dialogue',
    ) === undefined
  );
}

/** Second-line store preflight so programmatic sends never bypass UI local-only readiness. */
export function checkLocalOnlyStoreSend(state: LocalOnlyStoreSendState): boolean {
  if (!isLocalOnlyProject(state.creativeFields) || localOnlyDialogueReady(state.modelConfig))
    return true;
  useToastStore
    .getState()
    .showToast(
      translate(state.resolvedLocale ?? 'zh-CN', 'agent.localOnlyInvalidConfig'),
      'warning',
    );
  return false;
}
