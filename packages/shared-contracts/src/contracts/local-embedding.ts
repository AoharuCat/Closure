import { z } from 'zod';

/** Settings transport only. File possession, runtime readiness and index qualification are independent. */
export type EmbeddingArtifactPhase =
  | 'unknown'
  | 'missing'
  | 'verification-required'
  | 'downloading'
  | 'verifying'
  | 'downloaded'
  | 'cancelled'
  | 'failed';
export interface EmbeddingSettingsStatus {
  backend: 'remote' | 'local';
  selectionRevision: string;
  activeBackend: 'remote' | 'local' | null;
  activeSelectionRevision: string | null;
  /** Main operation state; active is emitted only after the backend's target-generation activation succeeds. */
  activation: {
    phase:
      | 'idle'
      | 'pending'
      | 'building'
      | 'retiring'
      | 'provider-active'
      | 'active'
      | 'failed'
      | 'cleanup-failed';
    errorCode: string | null;
  };
  catalog: {
    id: string;
    model: string;
    revision: string;
    totalFiles: number;
    totalBytes: number;
    supported: boolean;
  };
  artifacts: {
    phase: EmbeddingArtifactPhase;
    operationId: string | null;
    totalFiles: number;
    totalBytes: number;
    verifiedFiles: number | null;
    receivedBytes: number | null;
    speedBytesPerSec?: number | null;
    errorCode: string | null;
    canRetry: boolean;
  };
  runtime: {
    phase: 'unloaded' | 'loading' | 'ready' | 'unloading' | 'failed' | 'unavailable';
    errorCode: string | null;
  };
  /** Admission alone never certifies a project's index. Read IndexStatus for each scope. */
  vectorAdmission: boolean;
}
export const embeddingSettingsCommandSchema = z
  .object({
    action: z.enum(['inspect', 'download', 'cancel-download', 'load', 'unload']),
    catalogId: z.string().min(1),
    selectionRevision: z.string().min(1),
    operationId: z.string().min(1).optional(),
  })
  .strict();
export type EmbeddingSettingsCommand = z.infer<typeof embeddingSettingsCommandSchema>;
export type EmbeddingSettingsResult =
  | { ok: true; status: EmbeddingSettingsStatus }
  | { ok: false; error: string; status: EmbeddingSettingsStatus };
export interface GlobalMaterialRunBudgetSnapshot {
  scope: 'application-global-material-rebuild';
  phase: 'unconfigured' | 'configured' | 'invalid';
  ceilingTokens: number | null;
  revision: string;
}
export interface GlobalMaterialRunBudgetUpdate {
  ceilingTokens: number;
  expectedRevision: string;
}
export type GlobalMaterialRunBudgetResult =
  | { ok: true; status: GlobalMaterialRunBudgetSnapshot }
  | {
      ok: false;
      error: 'budget-not-initialized' | 'run-budget-plan-unresolvable' | 'budget-changed';
      status: GlobalMaterialRunBudgetSnapshot;
    };

export const globalMaterialRunBudgetUpdateSchema = z
  .object({
    ceilingTokens: z.number().finite().int().positive().max(Number.MAX_SAFE_INTEGER),
    expectedRevision: z.string().min(1),
  })
  .strict();
export const GLOBAL_MATERIAL_RUN_BUDGET_CHANNELS = Object.freeze({
  read: 'embedding-settings:global-budget-read',
  update: 'embedding-settings:global-budget-update',
});

export interface EmbeddingSettingsDesktopApi {
  read(): Promise<EmbeddingSettingsStatus>;
  command(input: EmbeddingSettingsCommand): Promise<EmbeddingSettingsResult>;
  readGlobalBudget(): Promise<GlobalMaterialRunBudgetSnapshot>;
  updateGlobalBudget(input: GlobalMaterialRunBudgetUpdate): Promise<GlobalMaterialRunBudgetResult>;
  onChanged(listener: (status: EmbeddingSettingsStatus) => void): () => void;
}
export const EMBEDDING_SETTINGS_CHANNELS = Object.freeze({
  read: 'embedding-settings:read',
  command: 'embedding-settings:command',
  changed: 'embedding-settings:changed',
});
