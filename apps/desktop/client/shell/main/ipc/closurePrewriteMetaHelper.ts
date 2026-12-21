import { isCharacterDesignSchoolId, type PreWriteValveInput } from '@closure/shared-contracts';

export function resolveShellPreWriteMetaFlags(params: {
  rawDoc: Record<string, unknown>;
  optionOutlineDepth?: PreWriteValveInput['outlineDepth'];
  priorDraftedChapters: ReadonlyArray<{ hasProse: boolean }>;
}): {
  outlineMirrorStale: boolean;
  creativeBrief: PreWriteValveInput['creativeBrief'] | undefined;
  outlineDepth: PreWriteValveInput['outlineDepth'] | undefined;
  hasExistingChapters: boolean;
  characterDesignSchoolEstablished: boolean;
} {
  const { rawDoc, optionOutlineDepth, priorDraftedChapters } = params;
  const fieldMeta = (
    rawDoc.field_metadata && typeof rawDoc.field_metadata === 'object'
      ? rawDoc.field_metadata
      : undefined
  ) as Record<string, { stale?: boolean } | undefined> | undefined;
  const outlineMirrorStale = Boolean(fieldMeta?.outline_v2?.stale || fieldMeta?.outline?.stale);
  const creativeBrief = rawDoc.creative_brief as PreWriteValveInput['creativeBrief'] | undefined;
  const outlineDepth =
    optionOutlineDepth ??
    (rawDoc.outline_depth as PreWriteValveInput['outlineDepth']) ??
    ((creativeBrief as Record<string, unknown> | undefined)
      ?.outline_depth as PreWriteValveInput['outlineDepth']);
  const hasExistingChapters = priorDraftedChapters.some((c) => c.hasProse);
  const configuredSchools = creativeBrief?.creative_philosophy?.characterDesignSchools;
  const characterDesignSchoolEstablished =
    hasExistingChapters ||
    (Array.isArray(configuredSchools) &&
      configuredSchools.filter(isCharacterDesignSchoolId).length > 0);
  return {
    outlineMirrorStale,
    creativeBrief,
    outlineDepth,
    hasExistingChapters,
    characterDesignSchoolEstablished,
  };
}
