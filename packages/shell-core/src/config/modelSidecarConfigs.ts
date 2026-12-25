import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  decisionRoutingConfigSchema,
  embeddingBackendSchema,
  enhancedGenerationConfigSchema,
  flatQuoted,
  parseFlatYaml,
  stringifyFlatYaml,
  type ModelConfig,
  type ModelRef,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { getModelDir, invalidateModelConfigCache } from './configPathsAndSecrets';

export class ModelConfigContractError extends Error {}

/** A present invalid routing/decision contract must not silently turn the feature off or change transport. */
export function readContractJson<T>(
  value: unknown,
  schema: { parse(value: unknown): T },
  field: string,
): T | undefined {
  if (value === undefined) return undefined;
  try {
    if (typeof value !== 'string') throw new Error('not-json');
    return schema.parse(JSON.parse(value));
  } catch {
    throw new ModelConfigContractError(`model-config-invalid:${field}`);
  }
}

export function readEnhancedGeneration(): ModelConfig['enhancedGeneration'] {
  const file = path.join(getModelDir(), 'enhanced-generation.yaml');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const value = readContractJson(
    parseFlatYaml(text).enhancedGeneration,
    enhancedGenerationConfigSchema,
    'enhancedGeneration',
  );
  if (!value) throw new ModelConfigContractError('model-config-invalid:enhancedGeneration');
  return value;
}

export function writeEnhancedGeneration(config: ModelConfig['enhancedGeneration']): void {
  const file = path.join(getModelDir(), 'enhanced-generation.yaml');
  if (config === undefined) {
    if (existsSync(file)) rmSync(file);
    return;
  }
  if (!existsSync(getModelDir())) mkdirSync(getModelDir(), { recursive: true });
  atomicWriteFileSync(
    file,
    stringifyFlatYaml({ enhancedGeneration: flatQuoted(JSON.stringify(config)) }),
    'utf8',
  );
}

export function readDecisionRouting(): ModelConfig['decisionRouting'] {
  const file = path.join(getModelDir(), 'decision-routing.yaml');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const value = readContractJson(
    parseFlatYaml(text).decisionRouting,
    decisionRoutingConfigSchema,
    'decisionRouting',
  );
  if (!value) throw new ModelConfigContractError('model-config-invalid:decisionRouting');
  return value;
}

export function writeDecisionRouting(config: ModelConfig['decisionRouting']): void {
  const file = path.join(getModelDir(), 'decision-routing.yaml');
  if (config === undefined) {
    if (existsSync(file)) rmSync(file);
    return;
  }
  if (!existsSync(getModelDir())) mkdirSync(getModelDir(), { recursive: true });
  atomicWriteFileSync(
    file,
    stringifyFlatYaml({ decisionRouting: flatQuoted(JSON.stringify(config)) }),
    'utf8',
  );
}

/* Explicit backend choice is separate from the existing remote model ref. */
export function readEmbeddingBackend(): ModelConfig['embeddingBackend'] {
  let text: string;
  try {
    text = readFileSync(path.join(getModelDir(), 'embedding-backend.yaml'), 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  // Existing but malformed selection is an error, never an implicit cloud switch.
  return embeddingBackendSchema.parse(parseFlatYaml(text).embeddingBackend);
}

export function writeEmbeddingBackend(backend: ModelConfig['embeddingBackend']): void {
  const file = path.join(getModelDir(), 'embedding-backend.yaml');
  if (backend === undefined) {
    if (existsSync(file)) rmSync(file);
    invalidateModelConfigCache();
    return;
  }
  if (!existsSync(getModelDir())) mkdirSync(getModelDir(), { recursive: true });
  atomicWriteFileSync(file, stringifyFlatYaml({ embeddingBackend: backend }), 'utf-8');
  invalidateModelConfigCache();
}

/* ── Single-slot ModelRef YAML sidecars (embedding-model.yaml / vision-model.yaml) ── */

const EMBEDDING_MODEL_SIDECAR = 'embedding-model.yaml';
const VISION_MODEL_SIDECAR = 'vision-model.yaml';

function readSingleSlotModelRefSidecar(fileName: string): ModelRef | undefined {
  try {
    const p = path.join(getModelDir(), fileName);
    if (!existsSync(p)) return undefined;
    const raw = parseFlatYaml(readFileSync(p, 'utf-8'));
    const keyId = typeof raw.keyId === 'string' ? raw.keyId.trim() : '';
    const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim() : '';
    if (!keyId || !modelId) return undefined;
    return { keyId, modelId };
  } catch {
    return undefined;
  }
}

function writeSingleSlotModelRefSidecar(fileName: string, ref: ModelRef | undefined): void {
  const p = path.join(getModelDir(), fileName);
  if (!ref) {
    if (existsSync(p)) rmSync(p, { force: true });
    return;
  }
  const dir = path.dirname(p);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const flat: Record<string, string | number | boolean | null> = {
    keyId: ref.keyId,
    modelId: ref.modelId,
  };
  atomicWriteFileSync(p, stringifyFlatYaml(flat), 'utf-8');
  invalidateModelConfigCache();
}

export const readEmbeddingModel = (): ModelRef | undefined =>
  readSingleSlotModelRefSidecar(EMBEDDING_MODEL_SIDECAR);
export const writeEmbeddingModel = (ref: ModelRef | undefined): void =>
  writeSingleSlotModelRefSidecar(EMBEDDING_MODEL_SIDECAR, ref);
export const readVisionModel = (): ModelRef | undefined =>
  readSingleSlotModelRefSidecar(VISION_MODEL_SIDECAR);
export const writeVisionModel = (ref: ModelRef | undefined): void =>
  writeSingleSlotModelRefSidecar(VISION_MODEL_SIDECAR, ref);

/* ── Rerank-model sidecar ── */

function getRerankModelPath(): string {
  return path.join(getModelDir(), 'rerank-model.yaml');
}

export function readRerankAssignment(): Pick<ModelConfig, 'rerankBackend' | 'rerankModel'> {
  let text: string;
  try {
    text = readFileSync(getRerankModelPath(), 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error('rerank-assignment-unreadable', { cause: error });
  }
  const raw = parseFlatYaml(text);
  const backend = raw.backend;
  const hasRef = raw.keyId !== undefined || raw.modelId !== undefined;
  if (
    (backend !== undefined && backend !== 'remote' && backend !== 'local') ||
    (backend === undefined && !hasRef) ||
    (hasRef &&
      (typeof raw.keyId !== 'string' ||
        !raw.keyId.trim() ||
        typeof raw.modelId !== 'string' ||
        !raw.modelId.trim()))
  ) {
    throw new Error('rerank-assignment-invalid');
  }
  return {
    ...(backend === undefined ? {} : { rerankBackend: backend }),
    ...(hasRef
      ? {
          rerankModel: {
            keyId: (raw.keyId as string).trim(),
            modelId: (raw.modelId as string).trim(),
          },
        }
      : {}),
  };
}

export interface RerankAssignmentSnapshot {
  readonly backend: 'remote' | 'local';
  readonly modelRef?: Readonly<ModelRef>;
}

/** Synchronous, role-only capture. Main supplies the selected provider's actual revision later. */
export function captureRerankAssignmentFromDisk(): RerankAssignmentSnapshot {
  const assignment = readRerankAssignment();
  return Object.freeze({
    backend: assignment.rerankBackend ?? 'remote',
    ...(assignment.rerankModel === undefined
      ? {}
      : { modelRef: Object.freeze({ ...assignment.rerankModel }) }),
  });
}

export function writeRerankModel(
  ref: ModelRef | undefined,
  backend: ModelConfig['rerankBackend'],
): void {
  const p = getRerankModelPath();
  if (!ref && backend !== 'local') {
    if (existsSync(p)) rmSync(p, { force: true });
    return;
  }
  const dir = path.dirname(p);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const flat: Record<string, string | number | boolean | null> = {
    ...(backend === undefined ? {} : { backend }),
    ...(ref === undefined ? {} : { keyId: ref.keyId, modelId: ref.modelId }),
  };
  atomicWriteFileSync(p, stringifyFlatYaml(flat), 'utf-8');
  invalidateModelConfigCache();
}
