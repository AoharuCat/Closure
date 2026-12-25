import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  parseFlatYaml,
  requestTimeoutPolicySchema,
  stringifyFlatYaml,
  type ModelConfig,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { getLogger } from '../logger';

const REQUEST_TIMEOUT_POLICY_SIDECAR = 'request-timeout-policy.yaml';

export function readRequestTimeoutPolicySidecar(
  modelDir: string,
): ModelConfig['requestTimeoutPolicy'] {
  const file = path.join(modelDir, REQUEST_TIMEOUT_POLICY_SIDECAR);
  let text: string;
  try {
    text = readFileSync(file, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const raw = parseFlatYaml(text).requestTimeoutPolicy;
  if (raw === undefined || raw === null || raw === '') return undefined;
  const parsed = requestTimeoutPolicySchema.safeParse(raw);
  if (!parsed.success) {
    getLogger().warn(
      { file: REQUEST_TIMEOUT_POLICY_SIDECAR },
      'request-timeout-policy sidecar: illegal value — treated as absent',
    );
    return undefined;
  }
  return parsed.data;
}

export function writeRequestTimeoutPolicySidecar(
  modelDir: string,
  policy: ModelConfig['requestTimeoutPolicy'],
  onMutated: () => void,
): void {
  const file = path.join(modelDir, REQUEST_TIMEOUT_POLICY_SIDECAR);
  if (policy === undefined) {
    if (existsSync(file)) rmSync(file, { force: true });
    onMutated();
    return;
  }
  if (!existsSync(modelDir)) mkdirSync(modelDir, { recursive: true });
  atomicWriteFileSync(file, stringifyFlatYaml({ requestTimeoutPolicy: policy }), 'utf-8');
  onMutated();
}

export function signalWithCeiling(outer: AbortSignal | undefined, ms: number): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(
      new DOMException(
        'background non-streaming generation exceeded its total ceiling',
        'TimeoutError',
      ),
    );
  }, ms);
  (timer as { unref?: () => void }).unref?.();
  if (outer === undefined) return controller.signal;
  if (outer.aborted) {
    clearTimeout(timer);
    controller.abort(outer.reason);
    return controller.signal;
  }
  outer.addEventListener(
    'abort',
    () => {
      clearTimeout(timer);
      controller.abort(outer.reason);
    },
    { once: true },
  );
  return controller.signal;
}
