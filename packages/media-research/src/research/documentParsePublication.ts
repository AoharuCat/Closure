import { createHash } from 'node:crypto';
import type { Material, PiNativeGlobalMaterialPublication } from '@closure/shared-contracts';
import type { GlobalMaterialOwnerRuntime } from '@closure/pi-runtime-host/runtime/piDurable/globalMaterialOwner';

/** Source evidence is captured by the real native owner, independently of the
 * raw PDF hash and normalized extraction hash. It grants no network authority. */
export function captureDocumentParsePublication(
  owner: GlobalMaterialOwnerRuntime,
  input: {
    sourcePath: string;
    sourceByteHash: string;
    material: Material;
    before: PiNativeGlobalMaterialPublication['before'];
    derivedText: string;
  },
) {
  return owner.captureParserOriginal({
    sourcePath: input.sourcePath,
    registeredMaterialRevision: input.material.contentHash,
    rawSourceWitness: input.sourceByteHash,
    derivedContentProof:
      'sha256:' +
      createHash('sha256')
        .update(input.derivedText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'), 'utf8')
        .digest('hex'),
    publication: {
      version: 1,
      before: input.before,
      after: { material: input.material, derivedText: input.derivedText },
    },
  });
}
