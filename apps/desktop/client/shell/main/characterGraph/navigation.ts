import { createHash, randomUUID } from 'node:crypto';
import {
  canonicalSourceRefJson,
  sourceLifecycleRefSchema,
  type SourceRef,
} from '@closure/shared-contracts';
import type {
  GraphContext,
  GraphEvidence,
} from '@closure/shared-contracts/contracts/character-graph';
import type { GraphNavigationResult } from '@closure/shared-contracts/contracts/character-graph-bridge';
import { graphContextKey, type CharacterGraphContext } from './context';

export interface CharacterGraphNavigationPort {
  openEvidence(
    context: GraphContext,
    evidence: GraphEvidence,
    options: { signal: AbortSignal },
  ): Promise<GraphNavigationResult>;
  openCharacter(
    context: GraphContext,
    assetCardId: string,
    options: { signal: AbortSignal },
  ): Promise<GraphNavigationResult>;
}

/** Semantic targets only. Root maps these to its existing project/reader route. */
export type CharacterGraphNavigationTarget =
  | { kind: 'chapter'; projectId: string; chapterId: string; source: SourceRef }
  | { kind: 'character'; projectId: string; assetCardId: string };

export function graphSourceRevision(source: SourceRef): string {
  return createHash('sha256').update(canonicalSourceRefJson(source)).digest('hex');
}

/** Query-lifetime handles, not persistent facts, path permissions or read grants. */
export function createCharacterGraphNavigation(
  resolveCurrent: (context: GraphContext, signal: AbortSignal) => Promise<CharacterGraphContext>,
  open: (
    target: CharacterGraphNavigationTarget,
    options: { signal: AbortSignal },
  ) => Promise<GraphNavigationResult>,
) {
  const handles = new Map<
    string,
    {
      contextKey: string;
      evidence: GraphEvidence;
      source: SourceRef;
      assertProducerCurrent: () => void;
      revalidateProducer?: (current: CharacterGraphContext) => Promise<() => void>;
    }
  >();

  const issueEvidence = async (
    current: CharacterGraphContext,
    source: SourceRef,
    input: Pick<GraphEvidence, 'id' | 'role'>,
    assertProducerCurrent: () => void,
    revalidateProducer?: (current: CharacterGraphContext) => Promise<() => void>,
  ): Promise<GraphEvidence> => {
    // There is no whole-chapter disclosure producer for character POV. Never
    // substitute a chapter jump for a qualified character-visible span.
    if (current.scope.context.pov.kind === 'character')
      throw new Error('character-graph-disclosure-navigation-unavailable');
    const ref = sourceLifecycleRefSchema.parse(source);
    if (
      ref.domain !== 'chapter-file' ||
      ref.work.namespace !== 'project' ||
      ref.work.registryId !== current.context.projectId ||
      ref.work.workId !== current.scope.context.workId ||
      !(await current.scope.qualifyRefs([ref]))
    )
      throw new Error('character-graph-navigation-source-unqualified');
    // A native producer that supplies a fresh-open callback retains its full
    // source bookend at result delivery. Reopening all archives for each handle
    // would spend the shared read budget repeatedly on the same proof.
    if (!revalidateProducer) {
      assertProducerCurrent();
      await current.assertCurrent();
      assertProducerCurrent();
    }
    const navigationRef = randomUUID();
    const evidence: GraphEvidence = {
      ...input,
      sourceRef: canonicalSourceRefJson(ref),
      sourceRevision: graphSourceRevision(ref),
      qualificationKey: graphContextKey(current.context),
      status: 'current',
      navigationRef,
    };
    // Bounded to one result's initial edge budget and its support/counterevidence.
    if (handles.size >= 320) throw new Error('character-graph-navigation-budget');
    handles.set(navigationRef, {
      contextKey: graphContextKey(current.context),
      evidence,
      source: ref,
      assertProducerCurrent,
      revalidateProducer,
    });
    return { ...evidence };
  };

  const port: CharacterGraphNavigationPort = {
    async openEvidence(context, evidence, { signal }) {
      signal.throwIfAborted();
      const handle = evidence.navigationRef ? handles.get(evidence.navigationRef) : undefined;
      if (
        !handle ||
        handle.contextKey !== graphContextKey(context) ||
        evidence.id !== handle.evidence.id ||
        evidence.sourceRef !== handle.evidence.sourceRef ||
        evidence.sourceRevision !== handle.evidence.sourceRevision ||
        evidence.qualificationKey !== handle.contextKey ||
        evidence.status !== 'current'
      )
        return { status: 'unavailable' };
      const current = await resolveCurrent(context, signal);
      signal.throwIfAborted();
      if (graphContextKey(current.context) !== handle.contextKey) return { status: 'stale' };
      if (
        current.scope.context.pov.kind === 'character' ||
        !(await current.scope.qualifyRefs([handle.source]))
      )
        return { status: 'stale' };
      const assertProducerCurrent = handle.revalidateProducer
        ? await handle.revalidateProducer(current)
        : handle.assertProducerCurrent;
      await current.assertCurrent();
      assertProducerCurrent();
      signal.throwIfAborted();
      // No renderer path, excerpt search or guessed scene offset reaches open().
      const result = await open(
        {
          kind: 'chapter',
          projectId: context.projectId,
          chapterId: handle.source.sourceId,
          source: handle.source,
        },
        { signal },
      );
      await current.assertCurrent();
      assertProducerCurrent();
      signal.throwIfAborted();
      return result;
    },
    async openCharacter(context, assetCardId, { signal }) {
      signal.throwIfAborted();
      const current = await resolveCurrent(context, signal);
      signal.throwIfAborted();
      if (graphContextKey(current.context) !== graphContextKey(context) || !current.scope.planning)
        return { status: 'unavailable' };
      // Static card names/identities cannot supply an unbounded historical or
      // character disclosure. An exact same-project card is required here.
      if (!current.cards.some((card) => card.id === assetCardId)) return { status: 'unavailable' };
      await current.assertCurrent();
      signal.throwIfAborted();
      const result = await open(
        { kind: 'character', projectId: context.projectId, assetCardId },
        { signal },
      );
      await current.assertCurrent();
      signal.throwIfAborted();
      return result;
    },
  };
  return { port, issueEvidence, clear: () => handles.clear() };
}
