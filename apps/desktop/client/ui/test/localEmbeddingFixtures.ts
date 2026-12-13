import type {
  EmbeddingSettingsStatus,
  GlobalMaterialRunBudgetResult,
  GlobalMaterialRunBudgetSnapshot,
} from '@closure/shared-contracts';

export function embeddingStatus(
  overrides: Partial<EmbeddingSettingsStatus> = {},
): EmbeddingSettingsStatus {
  return {
    backend: 'remote',
    selectionRevision: 'selection-1',
    activeBackend: null,
    activeSelectionRevision: null,
    activation: { phase: 'idle', errorCode: null },
    catalog: {
      id: 'embeddinggemma2-q8',
      model: 'onnx-community/embeddinggemma-2-ONNX',
      revision: 'daa72c51243991dfcaf9f9137d2c573d8f7790c0',
      totalFiles: 12,
      totalBytes: 541822049,
      supported: true,
    },
    artifacts: {
      phase: 'missing',
      operationId: null,
      totalFiles: 12,
      totalBytes: 541822049,
      verifiedFiles: null,
      receivedBytes: null,
      errorCode: null,
      canRetry: false,
    },
    runtime: { phase: 'unloaded', errorCode: null },
    vectorAdmission: false,
    ...overrides,
  };
}

/** Ordinary settings tests: the app-global rebuild budget has not been initialized by a global rebuild yet. */
export function unconfiguredGlobalBudget(): GlobalMaterialRunBudgetSnapshot {
  return {
    scope: 'application-global-material-rebuild',
    phase: 'unconfigured',
    ceilingTokens: null,
    revision: 'missing',
  };
}
export function uninitializedGlobalBudgetUpdate(): GlobalMaterialRunBudgetResult {
  return { ok: false, error: 'budget-not-initialized', status: unconfiguredGlobalBudget() };
}
