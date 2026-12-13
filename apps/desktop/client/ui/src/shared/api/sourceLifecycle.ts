import {
  canonicalSourceRefJson,
  sourceDetailsInputSchema,
  sourceDetailsResultSchema,
  sourceRecoveryInputSchema,
  sourceRecoveryResultSchema,
  type SourceDetailsInput,
  type SourceDetailsResult,
} from '@closure/shared-contracts';
import { bindDesktop } from './callDesktop';

const UNAVAILABLE = 'source-lifecycle:bridge-unavailable';
const readDetailsRaw = bindDesktop('system', 'readSourceLifecycleDetails', UNAVAILABLE);
const readRecoveryRaw = bindDesktop('system', 'readSourceLifecycleRecovery', UNAVAILABLE);

export async function readSourceDetails(input: SourceDetailsInput): Promise<SourceDetailsResult> {
  const request = sourceDetailsInputSchema.parse(input);
  const result = sourceDetailsResultSchema.parse(await readDetailsRaw(request));
  if (
    result.projectPath !== request.projectPath ||
    result.items.length !== request.refs.length ||
    result.items.some(
      (item, index) =>
        canonicalSourceRefJson(item.expected) !== canonicalSourceRefJson(request.refs[index]!),
    )
  ) {
    throw new Error('source-lifecycle:detail-response-mismatch');
  }
  return result;
}

export async function readSourceRecoveryInventory(projectPath: string) {
  const request = sourceRecoveryInputSchema.parse({ projectPath });
  const result = sourceRecoveryResultSchema.parse(await readRecoveryRaw(request));
  if (result.projectPath !== request.projectPath)
    throw new Error('source-lifecycle:recovery-response-mismatch');
  return result;
}
