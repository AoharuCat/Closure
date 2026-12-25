import { z } from 'zod';
import { expect } from 'vitest';
import {
  applyAtlasCommand,
  cloneJson,
  makeAtlasCommand,
  type AuthorityRef,
} from '@closure/shared-contracts/atlas';
import { publishedOriginal, mapInput, seed } from './atlasContextHost.fixture';
import { createAtlasContextHost } from '../main/atlas/contextHost';
import { AtlasReadWork } from '../main/atlas/nativeRead';
import { readPackageBOrdinalDomainRegistrations } from '../main/narrativeTime/packageBOrdinalDomains';
import { latestPublishedWorldGeneration } from '../main/db/worldStateRepository';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import type { AcceptedPublicationReader } from '../main/narrativeTime/acceptedPatchTimes';

/** Inline measurements only; every accepted read forwards the exact arguments. */
export function historicalReadTrace(pov: 'author' | 'character') {
  const bodyStart = performance.now();
  let boundary = 'publishedOriginal',
    point = 'unknown',
    acceptedCalls = 0;
  let lastWork: Parameters<AcceptedPublicationReader>[1]['work'] | undefined;
  const errorDetail = (error: unknown) => ({
    originalError: error instanceof Error ? error.message.slice(0, 4096) : typeof error,
    originalStack: error instanceof Error ? error.stack?.slice(0, 12000) : undefined,
  });
  const mark = (
    state: 'before' | 'after' | 'caught' | 'completed',
    detail: Record<string, unknown> = {},
  ) => {
    console.info(
      'atlas-cognition-measure01',
      JSON.stringify({
        state,
        boundary,
        pov,
        point,
        at: Date.now(),
        elapsedMs: performance.now() - bodyStart,
        acceptedCalls,
        remaining: lastWork?.remaining,
        ...detail,
      }),
    );
  };
  return {
    point(value: string) {
      point = value;
    },
    async run<T>(nextBoundary: string, action: () => Promise<T>): Promise<T> {
      boundary = nextBoundary;
      const started = performance.now();
      mark('before');
      try {
        const value = await action();
        mark('after', { durationMs: performance.now() - started });
        return value;
      } catch (error) {
        mark('caught', { durationMs: performance.now() - started, ...errorDetail(error) });
        throw error;
      }
    },
    reader(read: AcceptedPublicationReader): AcceptedPublicationReader {
      return async (selector, original, finalRead) => {
        const call = ++acceptedCalls,
          started = performance.now();
        lastWork = original.work;
        const detail = {
          kind: 'acceptedPublication',
          call,
          episodeId: selector.episodeId,
          generation: selector.generation,
        };
        mark('before', detail);
        try {
          const publication = await read(selector, original, finalRead);
          mark('after', { ...detail, durationMs: performance.now() - started });
          return publication;
        } catch (error) {
          mark('caught', {
            ...detail,
            durationMs: performance.now() - started,
            ...errorDetail(error),
          });
          throw error;
        }
      };
    },
    completed() {
      boundary = 'body';
      mark('completed');
    },
    caught(error: unknown) {
      mark('caught', { kind: 'body', ...errorDetail(error) });
    },
  };
}

/** Each invocation owns a fresh genuine project/publisher/Host. The imported
 * fixture's existing afterEach closes that lifetime before the next case. */
export async function historicalReadFixture(
  pov: 'author' | 'character',
  trace: ReturnType<typeof historicalReadTrace>,
) {
  const f = await trace.run('publishedOriginal', () => publishedOriginal(true));
  const installation = await trace.run('installAtlas', () => f.installAtlas());
  const signal = new AbortController().signal;
  const readAcceptedPublication = trace.reader((selector, original, finalRead) =>
    f.host.readAtlasSourceUpdatePublication(selector, original, finalRead),
  );
  let workspace = mapInput(f.projectId);
  seed(f.projectPath, workspace);
  const authored = await trace.run('openAuthoredRead', () => installation.openAuthoredRead());
  const work = new AtlasReadWork(signal);
  const registration = readPackageBOrdinalDomainRegistrations(f.projectPath),
    generation = latestPublishedWorldGeneration(f.projectId, 'episode-a')!;
  let guards: { current(): void; sources(): void } | undefined;
  const publication = await trace.run('directHostProof', () =>
    readAcceptedPublication(
      {
        expectedSource: registration.source,
        episodeId: 'episode-a',
        generation: generation.generation,
      },
      { work, signal, assertCurrent: authored.assertCurrent },
      (current, sources) => {
        guards = { current, sources };
      },
    ),
  );
  if (!guards) throw new Error('actual-native-final-guards-required');
  guards.current();
  guards.sources();
  const event = publication.sourceAnnotations!.find(
    (value) =>
      value.worldPatchTime?.time.value.kind === 'exact' &&
      value.worldPatchTime.time.value.tick === '3',
  )!;
  const cognition = publication.sourceAnnotations!.find(
    (value) => value.cognition?.characterSubjectId === 'a',
  )!;
  expect(cognition.cognition!.claim.subjectId).toBe('existing-location-castle');
  const row = withNativeReadonlySnapshot(f.projectPath, (tx) =>
    tx.getSync<{ result_json: string }>(
      'SELECT result_json FROM closure_pi_occurrences WHERE occurrence_key=?',
      publication.publication.occurrenceKey,
    ),
  );
  const receipt = z
    .object({
      metadata: z
        .object({
          nativeWorldPatchBindings: z.array(
            z
              .object({ sliceId: z.string(), patchIndex: z.number().int(), patchId: z.string() })
              .passthrough(),
          ),
        })
        .passthrough(),
    })
    .passthrough()
    .parse(JSON.parse(row!.result_json));
  const binding = receipt.metadata.nativeWorldPatchBindings.find(
    (value) =>
      value.sliceId === event.worldPatchTime!.target.sliceId &&
      value.patchIndex === event.worldPatchTime!.target.patchIndex,
  )!;
  expect(binding.patchId).toBeTypeOf('string');
  const domain = registration.registrations[0];
  const eventRef: AuthorityRef = {
    authority: 'closure:world-patch',
    id: binding.patchId,
    revision: String(publication.generation),
    payload: { episodeId: 'episode-a', generation: publication.generation, annotationId: event.id },
  };
  const qualificationRef: AuthorityRef = {
    authority: 'closure:actual-ordinal',
    id: event.id,
    revision: domain.revision,
    payload: { domain, point: '3' },
  };
  workspace = applyAtlasCommand(
    workspace,
    {
      ...makeAtlasCommand(
        workspace,
        {
          projectId: f.projectId,
          operationId: 'destroy',
          actor: { id: 'fixture-author', kind: 'author' },
        },
        [],
        'story_change',
      ),
      eventRef,
      qualificationRef,
      storyPatches: [
        {
          collection: 'objects',
          id: 'castle',
          version: 0,
          fields: {},
          properties: { destroyed: { before: false, after: true } },
        },
      ],
    },
    { check: () => [] },
  ).workspace;
  if (pov === 'character') {
    const cognitionRef: AuthorityRef = {
      authority: 'closure:atlas-cognition',
      id: cognition.id,
      revision: String(publication.generation),
      payload: {
        episodeId: 'episode-a',
        annotationId: cognition.id,
        target: {
          collection: 'objects',
          id: 'castle',
          field: { kind: 'property', key: 'destroyed' },
        },
        claim: cloneJson(cognition.cognition!.claim),
      },
    };
    workspace.objects.castle.sourceRefs = [cognitionRef];
    workspace.objects.castle.version++;
    workspace.revision++;
  }
  seed(f.projectPath, workspace);
  const host = createAtlasContextHost({ installation, readAcceptedPublication });
  const initial = await trace.run('options.initial', () => host.options({}, { signal }));
  const horizon = initial.horizons.find(
    (value) => value.kind === 'before-episode' && value.episodeId === 'episode-b',
  )!;
  const choices = await trace.run('options.horizon', () =>
    host.options({ horizonId: horizon.id }, { signal }),
  );
  expect(
    choices.times.some((value) => value.kind === 'actual-ordinal' && value.point === '100'),
  ).toBe(false);
  return { f, host, signal, choices };
}
