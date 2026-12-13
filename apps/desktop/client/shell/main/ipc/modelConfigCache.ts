import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ModelConfig } from '@closure/shared-contracts';

const SIDECAR_FILES = [
  'embedding-backend.yaml',
  'embedding-model.yaml',
  'vision-model.yaml',
  'rerank-model.yaml',
  'task-models.yaml',
  'enhanced-generation.yaml',
  'decision-routing.yaml',
] as const;

interface CachedEntry {
  readonly key: string;
  readonly value: ModelConfig;
}

let redactedCache: CachedEntry | undefined;
let fullCache: CachedEntry | undefined;
let invalidationEpoch = 0;

function statToken(filePath: string): string {
  try {
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '-';
  }
}

function computeModelDirFingerprint(modelDir: string): string {
  const tokens: string[] = [modelDir, `e=${invalidationEpoch}`];
  for (const name of SIDECAR_FILES) {
    tokens.push(`${name}=${statToken(path.join(modelDir, name))}`);
  }
  const keysDir = path.join(modelDir, 'keys');
  try {
    const files = readdirSync(keysDir)
      .filter((f) => f.endsWith('.yaml'))
      .sort();
    tokens.push(`keys=${files.length}`);
    for (const file of files) {
      tokens.push(`${file}=${statToken(path.join(keysDir, file))}`);
    }
  } catch {
    tokens.push(`keys=-;profiles=${statToken(path.join(modelDir, 'profiles'))}`);
  }
  return tokens.join('|');
}

export function invalidateModelConfigCache(): void {
  invalidationEpoch += 1;
  redactedCache = undefined;
  fullCache = undefined;
}

export function getCachedModelConfig(
  kind: 'redacted' | 'full',
  modelDir: string,
  loader: () => ModelConfig,
): ModelConfig {
  const key = computeModelDirFingerprint(modelDir);
  const current = kind === 'redacted' ? redactedCache : fullCache;
  if (current && current.key === key) {
    return structuredClone(current.value);
  }
  const loaded = loader();
  const next: CachedEntry = { key, value: structuredClone(loaded) };
  if (kind === 'redacted') redactedCache = next;
  else fullCache = next;
  return loaded;
}
