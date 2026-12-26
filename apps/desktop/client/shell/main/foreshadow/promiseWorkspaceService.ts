import path from 'node:path';
import { realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  detectConservativeRatingScope,
  hasAdultPromiseMetaInText,
  hasExplicitR18Tag,
  isSceneInEpisode,
  promiseOccurrenceSchema,
  promiseRegistrySchema,
  resolveEffectivePromiseRatingScope,
  resolvePromiseMilestones,
  sameSourceIdentity,
  sameSourceRevision,
  sameWorkIdentity,
  shouldExcludeChapterFromTrack,
  stripChapterFrontmatter,
  type PromiseEntry,
  type PromiseMilestone,
  type PromiseProjectedEntry,
  type PromiseRegistry,
  type SourceRef,
} from '@closure/shared-contracts';
import {
  type PromiseAuthorCommitResult,
  type PromiseAuthorProgress,
  type PromiseWorkspaceReadResult,
  type PromiseWorkspaceOpenSourceResult,
} from '@closure/shared-contracts';
import {
  mergeAcceptedOccurrencesIntoMilestones,
  promiseAuthorCommitInputSchema,
  promiseWorkspaceOpenSourceInputSchema,
  promiseWorkspaceReadInputSchema,
} from '@closure/shared-contracts/contracts/promise-author-workspace';
import { readChapterSourceChecked } from '../db/chapterChunkIndexer';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  collectAdultProjectEpisodeIds,
  latestPublishedWorldGeneration,
} from '../db/worldStateRepository';
import {
  qualifyDerived,
  qualifySource,
  assertQualifiedSourceReadsCurrent,
  resolveProjectWorkIdentity,
} from '../fs/sourceObserver';
import {
  buildProjectChapterTrackMap,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  hasAdultRestrictedTextContent,
  hasRestrictedFrontmatterDocument,
  isRestrictedJsonRecord,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  readScenePlanDocument,
  type ScenePlanHostContext,
} from '../narrativeTime/scenePlanService';
import { packageBPublicationFactId } from '../narrativeTime/packageBSourceCapture';
import { ensureDialogueHost } from '../runtime/piDurable/dialogueHostRegistry';
import { nativeSourceHash } from '../runtime/piDurable/nativeOperationTool';
import { observeCreativeFieldBaseline } from '@closure/pi-runtime-host/runtime/researchAuthor/authorApplicationState';
import { loadProject } from '../sync';
import {
  checkCreativeFieldWriteAllowedForTrack,
  collectProjectAdultIsolationScope,
  type ProjectAdultIsolationScope,
} from '../ipc/toolHandlers/creativeFieldDualTrackGuard';
import {
  PROMISE_AUTHOR_PROPOSAL_KIND,
  preparePromiseAuthorTarget,
  readPromiseAuthorDocument,
} from './promiseAuthorTarget';

const ADULT_ONLY_OPTS = { stripAdultOnly: true, stripAuthorOnly: false } as const;

function isHiddenRef(ref: string | undefined, scope: ProjectAdultIsolationScope): boolean {
  const t = ref?.trim();
  return Boolean(
    t && (scope.allHiddenIds.has(t) || scope.allHiddenIds.has(t.replace(/\.md$/i, ''))),
  );
}

function isMilestoneAdult(ms: PromiseMilestone, scope: ProjectAdultIsolationScope): boolean {
  if (
    scope.adultPromiseIds.has(ms.id) ||
    isHiddenRef(ms.episodeId, scope) ||
    isHiddenRef(ms.sceneId, scope) ||
    isHiddenRef(ms.sourceRef, scope)
  ) {
    return true;
  }
  const text = [ms.summary, ms.sourceRef].filter(Boolean).join('\n');
  return Boolean(
    text &&
      (hasAdultPromiseMetaInText(text) ||
        hasAdultRestrictedTextContent(text) ||
        detectConservativeRatingScope({ text }) === 'adult_only'),
  );
}

function isPromiseEntryAdultRestricted(
  entry: PromiseEntry,
  registry: PromiseRegistry,
  scope: ProjectAdultIsolationScope,
): boolean {
  if (
    scope.adultPromiseIds.has(entry.id) ||
    resolveEffectivePromiseRatingScope(entry) === 'adult_only' ||
    hasExplicitR18Tag(entry.tags) ||
    isRestrictedJsonRecord(entry as unknown as Record<string, unknown>, ADULT_ONLY_OPTS) ||
    isHiddenRef(entry.deadlineEpisodeId, scope) ||
    isHiddenRef(entry.resolvedChapter, scope) ||
    entry.related_asset_ids.some((id) => scope.adultCardIds.has(id))
  ) {
    return true;
  }
  const text = [entry.title, entry.summary, entry.payoffExpectation, entry.notes]
    .filter(Boolean)
    .join('\n');
  if (
    hasAdultPromiseMetaInText(text) ||
    hasAdultRestrictedTextContent(text) ||
    detectConservativeRatingScope({ title: entry.title, tags: entry.tags, text }) === 'adult_only'
  ) {
    return true;
  }
  return resolvePromiseMilestones(registry, entry.id).some((ms) => isMilestoneAdult(ms, scope));
}

function filterRegistryForTrack(
  registry: PromiseRegistry,
  scope: ProjectAdultIsolationScope,
): { registry: PromiseRegistry; visiblePromiseIds: Set<string>; hiddenPromiseIds: Set<string> } {
  const visiblePromises: PromiseEntry[] = [];
  const visiblePromiseIds = new Set<string>();
  const hiddenPromiseIds = new Set<string>();
  for (const entry of registry.promises) {
    if (isPromiseEntryAdultRestricted(entry, registry, scope)) {
      hiddenPromiseIds.add(entry.id);
    } else {
      const safeMilestones = Array.isArray(entry.milestones)
        ? entry.milestones.filter((ms) => !isMilestoneAdult(ms, scope))
        : undefined;
      visiblePromises.push(
        safeMilestones !== undefined ? { ...entry, milestones: safeMilestones } : entry,
      );
      visiblePromiseIds.add(entry.id);
    }
  }
  const keep = <T extends { promiseId: string; episodeId?: string; sceneRef?: string }>(
    rows: readonly T[],
  ) =>
    rows.filter(
      (r) =>
        visiblePromiseIds.has(r.promiseId) &&
        !isHiddenRef(r.episodeId, scope) &&
        !isHiddenRef(r.sceneRef, scope),
    );
  return {
    registry: {
      ...registry,
      promises: visiblePromises,
      beats: keep(registry.beats),
      arrangements: keep(registry.arrangements ?? []),
      occurrences: keep(registry.occurrences ?? []),
    },
    visiblePromiseIds,
    hiddenPromiseIds,
  };
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const fail = (code: string, error: unknown, effect: 'none' | 'unknown' = 'none') => ({
  ok: false as const,
  code,
  message: message(error),
  effect,
});
const same = (left: SourceRef, right: SourceRef) =>
  sameSourceIdentity(left, right) && sameSourceRevision(left, right);

/** Current author plans and real accepted publisher facts share one source bookend.
 * No native model occurrence, selected character scope or whole-line verdict is manufactured. */
export async function readPromiseWorkspace(
  input: unknown,
  context: ScenePlanHostContext,
  captureCurrent?: (assert: () => void) => void,
): Promise<PromiseWorkspaceReadResult> {
  const parsed = promiseWorkspaceReadInputSchema.safeParse(input);
  if (!parsed.success) return fail('invalid-input', parsed.error.message);
  const { projectDir, expectedSource } = parsed.data;
  try {
    context.signal?.throwIfAborted();
    await context.assertCurrent();
    const snapshot = await readScenePlanDocument(projectDir, context);
    if (!snapshot.ok) return snapshot;
    if (expectedSource && !same(snapshot.source, expectedSource))
      return fail('source-conflict', 'Promise author source changed');
    const work = resolveProjectWorkIdentity(projectDir);
    if (!work.ok || nativeSourceHash(work.identity) !== nativeSourceHash(snapshot.source.work))
      return fail('work-conflict', 'Promise author work changed');

    const isShowcase = isShowcaseSandboxTarget(projectDir);
    const allowAdult = !isShowcase && resolveProjectEffectiveRatingTrack(projectDir).allowAdult;
    const rawRegistry = promiseRegistrySchema.parse(snapshot.promiseRegistry ?? {});
    let docForScope: Record<string, unknown> | null = null;
    if (!allowAdult) {
      try {
        docForScope = (loadProject(projectDir) as Record<string, unknown> | null) ?? null;
      } catch {
        docForScope = null;
      }
      docForScope = {
        ...(docForScope ?? {}),
        ...(snapshot.episodeOutlines ? { episode_outlines: snapshot.episodeOutlines } : {}),
        ...(snapshot.graph ? { scene_graph: snapshot.graph } : {}),
        promise_registry: rawRegistry,
      };
    }
    const adultScope = allowAdult
      ? undefined
      : collectProjectAdultIsolationScope(projectDir, docForScope);
    const visibleEpisodes = allowAdult
      ? (snapshot.episodeOutlines ?? [])
      : (snapshot.episodeOutlines ?? []).filter(
          (ep) =>
            !adultScope!.adultEpisodeIds.has(ep.id) &&
            !adultScope!.adultChapterIds.has(ep.id) &&
            !isRestrictedJsonRecord(ep as unknown as Record<string, unknown>, ADULT_ONLY_OPTS),
        );
    const filtered = allowAdult
      ? {
          registry: rawRegistry,
          visiblePromiseIds: new Set(rawRegistry.promises.map((p) => p.id)),
          hiddenPromiseIds: new Set<string>(),
        }
      : filterRegistryForTrack(rawRegistry, adultScope!);
    const registry = filtered.registry;
    const visibleGraph =
      allowAdult || !snapshot.graph
        ? snapshot.graph
        : {
            ...snapshot.graph,
            nodes: snapshot.graph.nodes.filter((n) => !adultScope!.adultSceneIds.has(n.id)),
            edges: snapshot.graph.edges.filter(
              (e) => !adultScope!.adultSceneIds.has(e.from) && !adultScope!.adultSceneIds.has(e.to),
            ),
          };

    const progress: PromiseAuthorProgress = {
      status: 'unknown',
      basisRefs: [snapshot.source],
      entries: [],
      milestonesByPromise: {},
      gaps: ['whole-line-fulfillment-unverified'],
    };
    const occurrences: ReturnType<typeof promiseOccurrenceSchema.parse>[] = [];
    const finalAssertions: (() => void)[] = [];
    const sourceQualifications: Awaited<ReturnType<typeof qualifySource>>[] = [];
    let verifiedEpisodeCount = 0;

    for (const episode of visibleEpisodes) {
      const generation = latestPublishedWorldGeneration(work.identity.registryId, episode.id);
      if (!generation) {
        progress.gaps.push(`publication-absent:${episode.id}`);
        continue;
      }
      if (isShowcase) {
        progress.gaps.push(`showcase-readonly-preview:${episode.id}`);
        continue;
      }
      const product: SourceRef = {
        work: work.identity,
        domain: 'world-generation',
        sourceId: episode.id,
        clock: 'source-generation',
        revision: `${generation.generation}:published`,
        locator: { kind: 'world-generation', key: `${episode.id}#${generation.generation}` },
      };
      const qualification = await qualifyDerived({
        projectPath: projectDir,
        product,
        signal: context.signal,
      });
      await context.assertCurrent();
      context.signal?.throwIfAborted();
      if (
        qualification.status !== 'current' ||
        !qualification.dependencies.some((row) => same(row.ref, snapshot.source))
      ) {
        progress.gaps.push(`publication-not-current:${episode.id}`);
        continue;
      }
      const host = await ensureDialogueHost(projectDir);
      let assertPublication: (() => void) | undefined;
      const accepted = await host.readAuthorSourceUpdatePublication(
        {
          expectedSource: snapshot.source,
          episodeId: episode.id,
          generation: generation.generation,
        },
        context,
        (assert) => {
          assertPublication = assert;
        },
      );
      if (
        !assertPublication ||
        !same(accepted.product, product) ||
        accepted.qualification.status !== 'current' ||
        accepted.episodeId !== episode.id ||
        accepted.generation !== generation.generation
      )
        throw new Error('promise-author/publication-proof-unavailable');
      assertPublication();
      finalAssertions.push(assertPublication);
      verifiedEpisodeCount += 1;
      progress.basisRefs.push(product);
      const acceptance = {
        operation: accepted.operation,
        packetHash: accepted.packetHash,
        originalEntryId: accepted.originalEntryId,
        ...accepted.publication,
      };
      const publicationSetId = `publication:${nativeSourceHash({ product, occurrenceKey: acceptance.receipt.occurrenceKey, paramsHash: acceptance.receipt.paramsHash })}`;
      for (const annotation of accepted.sourceAnnotations ?? []) {
        const assertion = annotation.promise;
        if (!assertion) continue;
        if (
          annotation.source.episodeId !== episode.id ||
          !rawRegistry.promises.some((row) => row.id === assertion.promiseId)
        )
          throw new Error('promise-author/accepted-identity-conflict');
        if (!allowAdult && adultScope) {
          if (
            filtered.hiddenPromiseIds.has(assertion.promiseId) ||
            !filtered.visiblePromiseIds.has(assertion.promiseId)
          )
            continue;
          if (assertion.sceneRef && adultScope.adultSceneIds.has(assertion.sceneRef)) continue;
          const srcChapterId =
            annotation.source.sourceRef.domain === 'chapter-file'
              ? annotation.source.sourceRef.sourceId.replace(/\.md$/i, '')
              : '';
          if (srcChapterId && isHiddenRef(srcChapterId, adultScope)) continue;
        }
        const source = await qualifySource({
          projectPath: projectDir,
          ref: annotation.source.sourceRef,
          signal: context.signal,
        });
        if (source.status !== 'current') throw new Error('promise-author/accepted-source-changed');
        sourceQualifications.push(source);
        occurrences.push(
          promiseOccurrenceSchema.parse({
            id: packageBPublicationFactId(acceptance, {
              kind: 'occurrence',
              id: assertion.occurrenceId,
            }),
            promiseId: assertion.promiseId,
            arrangementId: assertion.arrangementId,
            sceneRef: assertion.sceneRef,
            episodeId: episode.id,
            publicationSetId,
            kind: assertion.kind,
            groundingRef: annotation.source,
            semanticClaim: assertion.semanticClaim,
          }),
        );
        progress.basisRefs.push(annotation.source.sourceRef);
      }
    }

    const episodeIndexById = new Map(visibleEpisodes.map((ep) => [ep.id, ep.index]));
    let anyVerifiedMilestone = false;
    let anyClaimedMilestone = false;
    let anyPlannedMilestone = false;

    for (const subject of registry.promises) {
      const actual = occurrences.filter((row) => row.promiseId === subject.id);
      const baseMilestones = resolvePromiseMilestones(registry, subject.id).filter(
        (ms) => allowAdult || !adultScope || !isMilestoneAdult(ms, adultScope),
      );
      const unifiedMilestones = mergeAcceptedOccurrencesIntoMilestones(
        baseMilestones,
        actual,
        episodeIndexById,
      );
      progress.milestonesByPromise![subject.id] = unifiedMilestones;

      const verifiedMilestones = unifiedMilestones.filter((m) => m.track === 'manuscript_verified');
      const claimedMilestones = unifiedMilestones.filter((m) => m.track === 'manuscript_claimed');
      const plannedMilestones = unifiedMilestones.filter((m) => m.track === 'planned');
      if (verifiedMilestones.length > 0) anyVerifiedMilestone = true;
      if (claimedMilestones.length > 0) anyClaimedMilestone = true;
      if (plannedMilestones.length > 0) anyPlannedMilestone = true;

      const arrangements: PromiseProjectedEntry['arrangements'] = (registry.arrangements ?? [])
        .filter((row) => row.promiseId === subject.id)
        .map((arrangement) => ({
          arrangement,
          binding: !visibleEpisodes.some((row) => row.id === arrangement.episodeId)
            ? 'unresolved'
            : !arrangement.sceneRef
              ? 'chapter-only'
              : visibleGraph?.nodes.some(
                    (node) =>
                      node.id === arrangement.sceneRef &&
                      isSceneInEpisode(node, arrangement.episodeId),
                  )
                ? 'bound'
                : 'unresolved',
        }));
      const fulfilledOccs = actual.filter(
        (row) =>
          row.semanticClaim.conclusion === 'fulfills' && row.semanticClaim.basisRefs.length > 0,
      );
      const hasFactualEvidence = actual.length > 0 || claimedMilestones.length > 0;
      const stage: PromiseProjectedEntry['progress']['stage'] =
        fulfilledOccs.length > 0
          ? 'paid_off'
          : actual.some((row) => row.kind === 'advance' || row.kind === 'setback')
            ? 'echoed'
            : actual.some((row) => row.kind === 'plant')
              ? 'planted'
              : claimedMilestones.some((m) => m.beat === 'payoff')
                ? 'paid_off'
                : claimedMilestones.some(
                      (m) => m.beat === 'advance' || m.beat === 'twist' || m.beat === 'hint',
                    )
                  ? 'echoed'
                  : claimedMilestones.some((m) => m.beat === 'plant')
                    ? 'planted'
                    : 'unknown';

      progress.entries.push({
        subject,
        disposition:
          subject.status === 'abandoned'
            ? 'abandoned'
            : subject.status === 'fulfilled'
              ? subject.statusOrigin === 'author'
                ? 'manual-closed'
                : 'legacy-closure-unverified'
              : subject.paused
                ? 'paused'
                : 'active',
        arrangements,
        occurrences: actual,
        arrangementLinks: actual.flatMap((row) =>
          row.arrangementId === undefined
            ? []
            : [
                {
                  occurrenceId: row.id,
                  arrangementId: row.arrangementId,
                  status: (registry.arrangements ?? []).some(
                    (plan) => plan.id === row.arrangementId,
                  )
                    ? ('present' as const)
                    : ('unresolved' as const),
                },
              ],
        ),
        progress: {
          stage,
          fulfillment: fulfilledOccs.length > 0 ? 'fulfills' : 'unknown',
          supportOccurrenceIds: fulfilledOccs.map((row) => row.id),
          coverage: hasFactualEvidence ? 'incomplete' : 'unknown',
          extent: hasFactualEvidence ? 'lower-bound' : 'unknown',
        },
      });
    }

    const allEpisodesVerified =
      visibleEpisodes.length > 0 && verifiedEpisodeCount === visibleEpisodes.length;
    if (allEpisodesVerified && (occurrences.length > 0 || anyVerifiedMilestone)) {
      progress.status = 'verified';
    } else if (occurrences.length > 0 || anyVerifiedMilestone || anyClaimedMilestone) {
      progress.status = 'partial';
    } else if (registry.promises.length > 0 || anyPlannedMilestone) {
      progress.status = 'planning';
    } else {
      progress.status = 'unknown';
    }
    if (progress.status !== 'verified') {
      progress.gaps.push('actual-coverage-incomplete');
    }

    await context.assertCurrent();
    context.signal?.throwIfAborted();
    const assertCurrent = () => {
      readPromiseAuthorDocument(projectDir, snapshot.source);
      assertQualifiedSourceReadsCurrent(sourceQualifications);
      for (const assert of finalAssertions) assert();
    };
    assertCurrent();
    captureCurrent?.(assertCurrent);
    return {
      ...snapshot,
      ...(snapshot.episodeOutlines !== undefined ? { episodeOutlines: visibleEpisodes } : {}),
      ...(snapshot.graph !== undefined ? { graph: visibleGraph } : {}),
      ...(snapshot.promiseRegistry !== undefined ? { promiseRegistry: registry } : {}),
      progress,
    };
  } catch (error) {
    return fail('read-failed', error);
  }
}

/** Current accepted occurrence -> existing file-tab navigation. No renderer path, quote or plan is trusted. */
export async function openPromiseOccurrenceSource(
  input: unknown,
  context: ScenePlanHostContext,
): Promise<PromiseWorkspaceOpenSourceResult> {
  const parsed = promiseWorkspaceOpenSourceInputSchema.safeParse(input);
  if (!parsed.success) return fail('invalid-input', parsed.error.message);
  const request = parsed.data;
  try {
    const isShowcase = isShowcaseSandboxTarget(request.projectDir);
    const allowAdult =
      !isShowcase && resolveProjectEffectiveRatingTrack(request.projectDir).allowAdult;
    let assertPublicationCurrent: (() => void) | undefined;
    const snapshot = await readPromiseWorkspace(
      { projectDir: request.projectDir, expectedSource: request.expectedSource },
      context,
      (assert) => {
        assertPublicationCurrent = assert;
      },
    );
    if (!snapshot.ok) return snapshot;
    const occurrence = snapshot.progress.entries
      .find((row) => row.subject.id === request.promiseId)
      ?.occurrences.find((row) => row.id === request.occurrenceId);
    if (!occurrence)
      return fail(
        'source-unavailable',
        'Promise occurrence is absent or its accepted evidence was withdrawn',
      );
    const reference = occurrence.groundingRef;
    if (
      !('kind' in reference) ||
      reference.kind !== 'published-source-span' ||
      reference.sourceRef.domain !== 'chapter-file' ||
      !sameWorkIdentity(reference.sourceRef.work, snapshot.source.work)
    )
      return fail(
        'source-unavailable',
        'Promise occurrence does not name an accepted same-work chapter source',
      );
    if (!allowAdult) {
      const chapterId = reference.sourceRef.sourceId.replace(/\.md$/i, '');
      const adultIds = collectAdultProjectEpisodeIds(request.projectDir);
      const trackMeta = buildProjectChapterTrackMap(path.resolve(request.projectDir)).get(
        chapterId,
      );
      if (
        adultIds.has(chapterId) ||
        adultIds.has(occurrence.episodeId) ||
        shouldExcludeChapterFromTrack(trackMeta, 'all_ages')
      )
        return fail(
          'source-unavailable',
          'Promise occurrence is absent or its accepted evidence was withdrawn',
        );
    }
    const qualification = await qualifySource({
      projectPath: request.projectDir,
      ref: reference.sourceRef,
      signal: context.signal,
    });
    if (qualification.status !== 'current')
      return fail('source-conflict', 'Promise original source changed');
    let raw: Buffer | undefined;
    const source = readChapterSourceChecked(
      request.projectDir,
      reference.sourceRef.sourceId,
      (bytes) => {
        raw = bytes;
      },
      context.signal,
    );
    if (source.kind !== 'text' || !raw)
      return fail('source-unavailable', 'Promise original chapter is unavailable');
    if (!allowAdult && hasRestrictedFrontmatterDocument(source.text, ADULT_ONLY_OPTS))
      return fail(
        'source-unavailable',
        'Promise occurrence is absent or its accepted evidence was withdrawn',
      );
    const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
    const rawHash = hash(raw);
    if (
      rawHash !== reference.sourceRef.revision ||
      (reference.sourceRef.contentHash !== undefined && rawHash !== reference.sourceRef.contentHash)
    )
      return fail('source-conflict', 'Promise original source changed');
    const body = stripChapterFrontmatter(source.text),
      offset = source.text.length - body.length,
      span = reference.span;
    const quote = body.slice(span.bodyStart, span.bodyEnd);
    if (
      !allowAdult &&
      (hasAdultPromiseMetaInText(quote) ||
        hasAdultRestrictedTextContent(quote) ||
        detectConservativeRatingScope({ text: quote }) === 'adult_only')
    )
      return fail(
        'source-unavailable',
        'Promise occurrence is absent or its accepted evidence was withdrawn',
      );
    if (
      span.bodyEnd > body.length ||
      span.fullStart !== offset + span.bodyStart ||
      span.fullEnd !== offset + span.bodyEnd ||
      hash(quote) !== span.spanSha256
    )
      return fail('source-conflict', 'Promise original span changed');
    const filePath = realpathSync(
      path.join(request.projectDir, 'chapters', `${reference.sourceRef.sourceId}.md`),
    );
    assertWithinProject(request.projectDir, filePath);
    await context.assertCurrent();
    context.signal?.throwIfAborted();
    if (!assertPublicationCurrent) throw new Error('promise-source/publication-fence-unavailable');
    assertQualifiedSourceReadsCurrent([qualification]);
    assertPublicationCurrent();
    const prefix = source.text.slice(0, span.fullStart),
      lineStart = prefix.lastIndexOf('\n') + 1;
    const bomOffset = raw.toString('utf-8').charCodeAt(0) === 0xfeff ? 1 : 0;
    return {
      ok: true,
      target: {
        projectDir: request.projectDir,
        path: filePath,
        name: path.basename(filePath),
        content: raw.toString('utf-8'),
        source: reference.sourceRef,
        span,
        reveal: {
          line: prefix.split('\n').length,
          column: prefix.length - lineStart + 1,
          text: quote,
          sourceRange: { start: span.fullStart + bomOffset, end: span.fullEnd + bomOffset },
        },
      },
    };
  } catch (error) {
    return fail('source-open-refused', error);
  }
}

function collectCommitActionTargetIds(actions: readonly Record<string, unknown>[]): string[] {
  const ids: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) ids.push(v.trim());
  };
  for (const action of actions) {
    push(action.promiseId);
    push(action.arrangementId);
    for (const nk of ['promise', 'next', 'expected']) {
      const rec = action[nk] as Record<string, unknown> | undefined;
      if (!rec || typeof rec !== 'object') continue;
      for (const k of ['id', 'promiseId', 'episodeId', 'sceneRef']) push(rec[k]);
      if (Array.isArray(rec.milestones)) {
        for (const ms of rec.milestones as Array<Record<string, unknown>>) {
          if (ms && typeof ms === 'object')
            for (const k of ['id', 'episodeId', 'sceneId', 'sourceRef']) push(ms[k]);
        }
      }
    }
  }
  return ids;
}

/** One genuine author click uses the existing native stage/decision/effect lane. */
export async function commitPromiseAuthorChange(
  input: unknown,
  context: ScenePlanHostContext,
): Promise<PromiseAuthorCommitResult> {
  const parsed = promiseAuthorCommitInputSchema.safeParse(input);
  if (!parsed.success) return fail('invalid-input', parsed.error.message);
  const request = parsed.data;
  if (isShowcaseSandboxTarget(request.projectDir)) {
    return fail('sandbox-readonly', 'Showcase sandbox is read-only');
  }
  let applying = false;
  try {
    context.signal?.throwIfAborted();
    await context.assertCurrent();
    const current = readPromiseAuthorDocument(request.projectDir, request.expectedSource);
    const allowAdult = resolveProjectEffectiveRatingTrack(request.projectDir).allowAdult;
    if (!allowAdult) {
      const guard = checkCreativeFieldWriteAllowedForTrack({
        projectDir: request.projectDir,
        doc: current.document as unknown as Record<string, unknown>,
        payload: request,
        targetIds: collectCommitActionTargetIds(
          request.actions as unknown as Record<string, unknown>[],
        ),
        allowAdultOverride: false,
        fieldLabel: 'promise-workspace:commit',
      });
      if (
        !guard.allowed ||
        detectConservativeRatingScope({ text: JSON.stringify(request) }) === 'adult_only'
      ) {
        return fail(
          'rating-track-blocked',
          guard.message ?? 'Adult content is not allowed on the current rating track',
        );
      }
    }
    const baseline = observeCreativeFieldBaseline(
      current.document as unknown as Record<string, unknown>,
      'promise_registry',
    );
    if (!baseline || baseline.locked)
      return fail('locked', 'Promise registry is locked or unavailable');
    const target = {
      targetKind: 'creative-field' as const,
      targetId: 'promise_registry' as const,
      baseline: { ...baseline, schemaVersion: 1 as const },
      outputFieldVersion: baseline.fieldVersion + 1,
      ops: [{ action: 'merge' as const, data: request }],
    };
    const prepared = preparePromiseAuthorTarget(request.projectDir, target);
    if (!prepared.ok) return fail('conflict', prepared.reason);
    const lane = await (await ensureDialogueHost(request.projectDir)).ensureAuthorApplicationLane();
    await context.assertCurrent();
    context.signal?.throwIfAborted();
    const staged = await lane.stage({
      projectPath: request.projectDir,
      payload: {
        proposalKind: PROMISE_AUTHOR_PROPOSAL_KIND,
        sourceRefs: [],
        targets: [target],
        summaryText: '',
        generatedBy: 'author',
      },
    });
    if (staged.status !== 'accepted') return fail('stage-rejected', staged.reason);
    await context.assertCurrent();
    context.signal?.throwIfAborted();
    const decided = await lane.decide({
      projectPath: request.projectDir,
      proposalId: staged.proposalId,
      proposalVersion: staged.version,
      actionKey: request.actionKey,
      decision: 'approved',
      selectedTargetIds: ['promise_registry'],
    });
    if (decided.status !== 'accepted') return fail('decision-rejected', decided.reason);
    await context.assertCurrent();
    context.signal?.throwIfAborted();
    applying = true;
    const applied = await lane.apply(
      {
        projectPath: request.projectDir,
        proposalId: staged.proposalId,
        proposalVersion: staged.version,
        actionKey: request.actionKey,
      },
      context.assertCurrent,
    );
    const outcome = applied.outcomes?.find((row) => row.targetId === 'promise_registry');
    if (applied.status !== 'applied' || outcome?.status !== 'applied')
      return fail(
        'apply-refused',
        applied.status === 'rejected' || applied.status === 'reconciliation-waiting'
          ? applied.reason
          : 'Promise apply is incomplete',
        applied.status === 'reconciliation-waiting' ||
          outcome?.status === 'reconciliation-waiting' ||
          applied.status === 'partially_applied'
          ? 'unknown'
          : 'none',
      );
    const snapshot = await readPromiseWorkspace({ projectDir: request.projectDir }, context);
    if (!snapshot.ok) return { ...snapshot, effect: 'unknown' };
    return {
      ...snapshot,
      ok: true,
      status: 'committed',
      receipt: {
        actionKey: request.actionKey,
        proposalId: staged.proposalId,
        version: staged.version,
        occurrenceKey: outcome.occurrenceKey,
      },
    };
  } catch (error) {
    return fail('commit-failed', error, applying ? 'unknown' : 'none');
  }
}
