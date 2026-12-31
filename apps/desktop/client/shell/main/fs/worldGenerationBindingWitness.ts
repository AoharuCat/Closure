import {
  resolveChapterIdForEpisode,
  sameSourceIdentity,
  sameSourceRevision,
  sourceLifecycleRefSchema,
  type SourceQualification,
  type SourceRef,
} from '@closure/shared-contracts';

export interface WorldGenerationProjectBindingCheck {
  readonly ok: boolean;
  readonly episodeId: string;
  readonly mappedChapterId?: string;
  readonly detail: string;
}

export type ResolvedProjectDocResult =
  | {
      readonly ok: true;
      readonly doc: Record<string, unknown>;
      readonly documentSha256: string;
    }
  | { readonly ok: false; readonly errorKind: string; readonly message: string };

export function isForwardProjectDocumentRevision(
  expected: SourceRef,
  observed: SourceRef | undefined,
): boolean {
  if (
    expected.clock !== 'project-document-version' ||
    observed?.clock !== 'project-document-version' ||
    expected.revision === undefined ||
    observed.revision === undefined
  ) {
    return false;
  }
  const prev = Number(expected.revision);
  const next = Number(observed.revision);
  return Number.isSafeInteger(prev) && Number.isSafeInteger(next) && next > prev;
}

function buildObservedProjectDocumentRef(
  expected: SourceRef,
  doc: Record<string, unknown>,
  documentSha256: string,
): SourceRef {
  const meta = doc.meta as { version?: unknown } | undefined;
  const version =
    typeof meta?.version === 'number' && Number.isFinite(meta.version) && meta.version >= 0
      ? meta.version
      : 0;
  return {
    work: expected.work,
    domain: 'project-document',
    sourceId: 'project.yaml',
    clock: 'project-document-version',
    revision: String(version),
    contentHash: documentSha256,
    locator: { kind: 'project-document', key: 'project.yaml' },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function extractWorldGenBasisChapterIds(
  rawRefs: readonly unknown[],
  work: SourceRef['work'],
): string[] {
  return rawRefs.flatMap((raw) => {
    const parsed = sourceLifecycleRefSchema.safeParse(raw);
    return parsed.success &&
      parsed.data.domain === 'chapter-file' &&
      sameSourceIdentity(
        { work, domain: 'chapter-file', sourceId: parsed.data.sourceId },
        { work: parsed.data.work, domain: 'chapter-file', sourceId: parsed.data.sourceId },
      )
      ? [parsed.data.sourceId]
      : [];
  });
}

/**
 * Chapter-scoped fail-closed check for a `world-generation`'s `project-document` anchor.
 * Live `project.yaml` must either match `(revision, contentHash)` verbatim OR strictly advance
 * integer `meta.version > Number(ref.revision)` while preserving work identity, valid uncorrupted
 * episode/chapter entries, and the exact `episodeId -> chapterId` mapping proven by `basisChapterIds`.
 * Same-version ABA content edits, backward `meta.version` rollbacks, and malformed entries fail closed.
 */
export function evaluateWorldGenerationProjectBinding(input: {
  resolved: ResolvedProjectDocResult;
  projectDocRef: SourceRef;
  episodeId: string;
  basisChapterIds: readonly string[];
}): WorldGenerationProjectBindingCheck {
  if (input.basisChapterIds.length === 0) {
    return {
      ok: false,
      episodeId: input.episodeId,
      detail: 'world-generation basis carries no chapter-file proof',
    };
  }
  if (!input.resolved.ok) {
    return {
      ok: false,
      episodeId: input.episodeId,
      detail: `${input.resolved.errorKind}: ${input.resolved.message}`,
    };
  }
  const observedDocRef = buildObservedProjectDocumentRef(
    input.projectDocRef,
    input.resolved.doc,
    input.resolved.documentSha256,
  );
  const verbatimCurrent = sameSourceRevision(input.projectDocRef, observedDocRef);
  const forwardBump = isForwardProjectDocumentRevision(input.projectDocRef, observedDocRef);
  if (!verbatimCurrent && !forwardBump) {
    return {
      ok: false,
      episodeId: input.episodeId,
      detail: `project.yaml revision check failed (expected ${input.projectDocRef.revision ?? '<none>'}:${input.projectDocRef.contentHash?.slice(0, 8) ?? '<none>'}, observed ${observedDocRef.revision}:${input.resolved.documentSha256.slice(0, 8)})`,
    };
  }
  const rawEpisodes = input.resolved.doc.episode_outlines;
  const rawChapters = (input.resolved.doc.novel as { chapters?: unknown } | undefined)?.chapters;
  if (!Array.isArray(rawEpisodes) || !Array.isArray(rawChapters)) {
    return {
      ok: false,
      episodeId: input.episodeId,
      detail: 'episode_outlines or novel.chapters missing in current project.yaml',
    };
  }
  const episodes: Array<{ id: string; index: number }> = [];
  for (const ep of rawEpisodes) {
    if (
      !isPlainObject(ep) ||
      typeof ep.id !== 'string' ||
      ep.id.length === 0 ||
      typeof ep.index !== 'number' ||
      !Number.isSafeInteger(ep.index) ||
      ep.index < 0
    ) {
      return {
        ok: false,
        episodeId: input.episodeId,
        detail: 'malformed episode_outlines entry in current project.yaml',
      };
    }
    episodes.push({ id: ep.id, index: ep.index });
  }
  const chapters: Array<{ id: string; sort_order?: number; episodeRefs?: string[] }> = [];
  for (const ch of rawChapters) {
    if (!isPlainObject(ch) || typeof ch.id !== 'string' || ch.id.length === 0) {
      return {
        ok: false,
        episodeId: input.episodeId,
        detail: 'malformed novel.chapters entry in current project.yaml',
      };
    }
    if (
      ch.sort_order !== undefined &&
      (typeof ch.sort_order !== 'number' || !Number.isFinite(ch.sort_order))
    ) {
      return {
        ok: false,
        episodeId: input.episodeId,
        detail: `malformed sort_order on chapter ${ch.id} in current project.yaml`,
      };
    }
    let episodeRefs: string[] | undefined;
    if (ch.episodeRefs !== undefined) {
      if (
        !Array.isArray(ch.episodeRefs) ||
        ch.episodeRefs.some((v) => typeof v !== 'string' || v.length === 0)
      ) {
        return {
          ok: false,
          episodeId: input.episodeId,
          detail: `malformed episodeRefs on chapter ${ch.id} in current project.yaml`,
        };
      }
      episodeRefs = ch.episodeRefs as string[];
    }
    chapters.push({
      id: ch.id,
      ...(ch.sort_order !== undefined ? { sort_order: ch.sort_order } : {}),
      ...(episodeRefs !== undefined ? { episodeRefs } : {}),
    });
  }
  const mappedChapterId = resolveChapterIdForEpisode(episodes, chapters, input.episodeId);
  if (mappedChapterId === undefined) {
    return {
      ok: false,
      episodeId: input.episodeId,
      detail: `episode ${input.episodeId} chapter binding missing or ambiguous in current project.yaml`,
    };
  }
  if (!input.basisChapterIds.includes(mappedChapterId)) {
    return {
      ok: false,
      episodeId: input.episodeId,
      mappedChapterId,
      detail: `episode ${input.episodeId} remapped to chapter ${mappedChapterId} (basis proved ${input.basisChapterIds.join(', ')})`,
    };
  }
  return {
    ok: true,
    episodeId: input.episodeId,
    mappedChapterId,
    detail: `episode ${input.episodeId} -> chapter ${mappedChapterId} binding verified in current project.yaml`,
  };
}

export function upgradeWorldGenProjectDocQualification(input: {
  qualification: SourceQualification;
  ref: SourceRef;
  resolved: ResolvedProjectDocResult;
  episodeId: string;
  basisChapterIds: readonly string[];
}): SourceQualification {
  if (
    input.qualification.status !== 'stale' ||
    input.qualification.reason !== 'source-changed' ||
    !isForwardProjectDocumentRevision(input.ref, input.qualification.observed)
  ) {
    return input.qualification;
  }
  const binding = evaluateWorldGenerationProjectBinding({
    resolved: input.resolved,
    projectDocRef: input.ref,
    episodeId: input.episodeId,
    basisChapterIds: input.basisChapterIds,
  });
  return binding.ok
    ? {
        status: 'current',
        expected: input.ref,
        observed: input.qualification.observed,
        checkedAtMs: input.qualification.checkedAtMs,
        detail: binding.detail,
      }
    : input.qualification;
}

export async function qualifyWorldGenProjectDocAnchor(input: {
  projectPath: string;
  ref: SourceRef;
  episodeId: string;
  basisChapterIds: readonly string[];
  signal: AbortSignal;
  qualifySource: (arg: {
    projectPath: string;
    ref: SourceRef;
    signal: AbortSignal;
  }) => Promise<SourceQualification>;
  verifyBinding: (arg: {
    projectPath: string;
    projectDocRef: SourceRef;
    episodeId: string;
    basisChapterIds: readonly string[];
  }) => WorldGenerationProjectBindingCheck;
}): Promise<
  | { readonly ok: true; readonly assertCurrent: () => void }
  | { readonly ok: false; readonly excludeReason: string }
> {
  const binding = input.verifyBinding({
    projectPath: input.projectPath,
    projectDocRef: input.ref,
    episodeId: input.episodeId,
    basisChapterIds: input.basisChapterIds,
  });
  input.signal.throwIfAborted();
  const sourceCheck = await input.qualifySource({
    projectPath: input.projectPath,
    ref: input.ref,
    signal: input.signal,
  });
  input.signal.throwIfAborted();
  if (!binding.ok) {
    return {
      ok: false,
      excludeReason:
        sourceCheck.status === 'current' ? 'source-stale' : `source-${sourceCheck.status}`,
    };
  }
  const isAllowedForwardBump =
    sourceCheck.status === 'stale' &&
    sourceCheck.reason === 'source-changed' &&
    isForwardProjectDocumentRevision(input.ref, sourceCheck.observed);
  if (sourceCheck.status !== 'current' && !isAllowedForwardBump) {
    return { ok: false, excludeReason: `source-${sourceCheck.status}` };
  }
  const pinnedChapterIds = [...input.basisChapterIds];
  return {
    ok: true,
    assertCurrent: () => {
      input.signal.throwIfAborted();
      const recheck = input.verifyBinding({
        projectPath: input.projectPath,
        projectDocRef: input.ref,
        episodeId: input.episodeId,
        basisChapterIds: pinnedChapterIds,
      });
      if (!recheck.ok) {
        throw new Error(`read-source-changed:${input.ref.domain}:${input.ref.sourceId}`);
      }
    },
  };
}
