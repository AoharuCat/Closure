import {
  worldPatchInputSchema,
  type NarrativeAssertion,
  type WorldPatch,
  type WorldSubject,
} from '@closure/shared-contracts';
import { narrativeAssertionFromPublication } from '@closure/shared-contracts/agent-tools';
import { worldPublicationEvidenceSchema } from '@closure/shared-contracts/server';
import type { WorldGenerationRecord } from '../db/worldStateRepository';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';

/** S3 must first qualify the generation and exact spans in the request scope.
 * This checks the persisted publication-to-current-patch join; it grants neither
 * source nor POV eligibility and never opens raw author files. */
export function narrativeAssertionsFromGeneration(input: {
  generation: WorldGenerationRecord;
  patches: readonly WorldPatch[];
  subjects: readonly WorldSubject[];
}): NarrativeAssertion[] {
  const { generation } = input;
  if (generation.status !== 'published' || !generation.basis || !generation.sourceEvidence)
    return [];
  const evidence = worldPublicationEvidenceSchema.parse(generation.sourceEvidence);
  const byId = new Map(input.patches.map((patch) => [patch.id, patch]));
  const subjects = new Map(input.subjects.map((subject) => [subject.id, subject]));
  return evidence.annotations.flatMap((annotation) => {
    const target = annotation.worldPatch?.target ?? annotation.worldPatchTime?.target;
    if (!target) return [];
    const binding = evidence.patchBindings.find(
      (row) =>
        row.sliceId === target.sliceId &&
        row.patchIndex === target.patchIndex &&
        row.inputSha256 === target.inputSha256,
    );
    const patch = binding ? byId.get(binding.patchId) : undefined;
    const subject = patch ? subjects.get(patch.subjectId) : undefined;
    if (
      !patch ||
      !subject ||
      !binding ||
      patch.sliceId !== binding.sliceId ||
      patch.source !== 'derived' ||
      annotation.source.episodeId !== generation.episodeId ||
      canonicalJsonHash(JSON.parse(JSON.stringify(worldPatchInputSchema.parse(patch)))) !==
        binding.publishedSha256
    )
      throw new Error('narrative-publication-patch-binding-changed');
    const assertion = narrativeAssertionFromPublication({
      subject,
      patch,
      annotation,
      generation: generation.generation,
      recipeId: canonicalJsonHash(JSON.parse(JSON.stringify(generation.recipe))),
    });
    return assertion ? [assertion] : [];
  });
}
