import type { ModelConfig } from '@closure/shared-contracts';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { assertRefLocalForProject } from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';

export function assertImageRuntimeTargetLocalOnly(
  projectPath: string | undefined,
  target: { readonly model: { readonly keyId: string; readonly modelId: string } },
  config: ModelConfig = readModelConfigFromDisk(),
): void {
  const { keyId, modelId } = target.model;
  assertRefLocalForProject(projectPath, config, { keyId, modelId }, 'image');
}
