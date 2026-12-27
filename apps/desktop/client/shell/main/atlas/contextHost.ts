import type { ReadOrdinalDomainRef } from '@closure/shared-contracts';
import type {
  AuthorityRef,
  AtlasBeliefField,
  AtlasWorkspace,
  CollectionName,
  Diagnostic,
  JsonValue,
  ReadPage,
  ReadScope,
  ReadOptions,
  SceneReadback,
} from '@closure/shared-contracts/atlas';

export type AtlasHorizonMember =
  | { id: string; kind: 'whole-book-author-plan' }
  | {
      id: string;
      kind: 'before-episode' | 'through-published-episode';
      episodeId: string;
      chapterId: string;
      ordinal: number;
      title?: string;
    };
export type AtlasTimeMember =
  | { id: string; kind: 'actual-ordinal'; ordinalDomainRef: ReadOrdinalDomainRef; point: string }
  | { id: string; kind: 'unknown'; reason: string };
export type AtlasViewpointMember =
  | { id: string; kind: 'author' | 'reader' }
  | { id: string; kind: 'character'; cardId: string; subjectId: string; title?: string };
export interface AtlasContextOptions {
  projectId: string;
  sourceRevision: string;
  mapRevision: number;
  optionsRevision: string;
  horizons: AtlasHorizonMember[];
  selectedHorizonId?: string;
  times: AtlasTimeMember[];
  viewpoints: AtlasViewpointMember[];
  completeness: 'complete' | 'incomplete';
  diagnostics: Diagnostic[];
  sourceVersions: AuthorityRef[];
}
export interface AtlasContextSelection {
  optionsRevision: string;
  horizonId: string;
  timeId: string;
  viewpointId: string;
  includePlans?: boolean;
  includeCandidates?: boolean;
  view?: Pick<ReadScope, 'mapId' | 'domainId' | 'floorId' | 'objectIds'>;
}
export interface AtlasQualifiedScene {
  scene: SceneReadback;
  beliefFields: AtlasBeliefField[];
}
export interface AtlasSelectedContext {
  readonly scope: ReadScope;
  readonly contextRevision: string;
  read<K extends CollectionName>(
    collection: K,
    options?: ReadOptions,
  ): Promise<ReadPage<AtlasWorkspace[K][string]>>;
  query(kind: 'route' | 'check', input: JsonValue, signal?: AbortSignal): Promise<JsonValue>;
  sceneReadback(options?: ReadOptions): Promise<AtlasQualifiedScene>;
  assertCurrent(): Promise<void>;
  reopen(options: { signal: AbortSignal }): Promise<AtlasSelectedContext>;
}
import { z } from 'zod';
import {
  assetCardsSchema,
  buildNativeReadContext,
  orderedEpisodeWitness,
  resolveChapterIdForEpisode,
  type ReadContextSelection,
} from '@closure/shared-contracts';
import { cloneJson, stableStringify } from '@closure/shared-contracts/atlas';
import { NarrativeReadScope } from '../db/narrativeReadQualification';
import { getWorldSubject } from '../db/worldStateRepository';
import { readNativeChapterProjectDocumentWithShaReadonly } from '../runtime/nativeChapterSourceReceipt';
import { readQualifiedReadContextFacts } from '@closure/pi-runtime-host/runtime/piDurable/readQualifiedReadContextFacts';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { readPackageBOrdinalDomainRegistrations } from '../narrativeTime/packageBOrdinalDomains';
import {
  readAcceptedPatchTimes,
  type AcceptedPublicationReader,
} from '../narrativeTime/acceptedPatchTimes';
import { readAcceptedCognition } from '../narrativeTime/acceptedCognition';
import { AtlasReadWork, openAtlasNativeRead } from './nativeRead';
import { atlasSourceRef } from './qualification';
import type { installAtlasNativeHost } from './nativeActions';
import type { ToolHandlerContext } from '../ipc/toolHandlers/types';

const key = z.string().min(1).max(256);
const viewSchema = z
  .object({
    mapId: key.optional(),
    domainId: key.optional(),
    floorId: key.optional(),
    objectIds: z.array(key).max(1000).optional(),
  })
  .strict();
const selectionSchema = z
  .object({
    optionsRevision: key,
    horizonId: key,
    timeId: key,
    viewpointId: key,
    includePlans: z.boolean().optional(),
    includeCandidates: z.boolean().optional(),
    view: viewSchema.optional(),
  })
  .strict();

/** Main-only producer. A selected member ID is a locator into reopened evidence,
 * never a context/qualification supplied by renderer JSON. */
export function createAtlasContextHost(input: {
  installation: ReturnType<typeof installAtlasNativeHost>;
  readAcceptedPublication: AcceptedPublicationReader;
}) {
  const installation = input.installation;
  type Original = Awaited<ReturnType<typeof installation.openAuthoredRead>>;
  async function capture(signal: AbortSignal, retained?: Original) {
    const work = new AtlasReadWork(signal);
    work.charge('sourceReads');
    const original = retained ?? (await installation.openAuthoredRead());
    await original.assertCurrent();
    const registrations = work.read(() =>
      readPackageBOrdinalDomainRegistrations(original.projectPath, signal),
    );
    const facts = work.read(() => readQualifiedReadContextFacts(original.projectPath));
    if (!facts || facts.workId !== original.workId)
      throw new Error('atlas-context-facts-unavailable');
    const factsHash = nativeSourceHash(facts);
    const order = orderedEpisodeWitness(facts.episodeOutlines ?? [], nativeSourceHash);
    if (!order) throw new Error('atlas-context-order-unavailable');
    const cards = work.read(() =>
      assetCardsSchema.parse(
        readNativeChapterProjectDocumentWithShaReadonly(original.projectPath).doc.asset_cards ?? [],
      ),
    );
    const characters = [] as { cardId: string; subjectId: string; title?: string }[];
    for (const pair of facts.characterSubjects ?? []) {
      work.charge('visitedNodes');
      if (
        facts.characterSubjects?.filter((value) => {
          work.charge('visitedNodes');
          return value.cardId === pair.cardId;
        }).length !== 1
      )
        continue;
      if (
        work.read(() => getWorldSubject(installation.projectId, pair.subjectId))?.type !==
        'character'
      )
        continue;
      const title = cards.find((card) => {
        work.charge('visitedNodes');
        return card.id === pair.cardId;
      })?.name;
      characters.push({ ...pair, ...(title === undefined ? {} : { title }) });
    }
    const sourceRevision = nativeSourceHash({
      source: original.source,
      workspace: original.workspace,
      facts,
      registrations: registrations.registrations,
    });
    const assertOriginal = async () => {
      work.charge('sourceReads');
      await original.assertCurrent();
      const current = work.read(() => readQualifiedReadContextFacts(original.projectPath));
      if (nativeSourceHash(current) !== factsHash) throw new Error('atlas-context-facts-changed');
      work.read(registrations.assertSourcesCurrent);
      signal.throwIfAborted();
    };
    const host = (selection: ReadContextSelection, episodeId?: string): ToolHandlerContext => {
      const build = () =>
        buildNativeReadContext({
          selection,
          projectPath: original.projectPath,
          sessionId: 'atlas:' + original.original.conversationId,
          workId: original.workId,
          originalRequestId: original.original.operationId,
          targetEpisodeId: episodeId,
          episodeOutlines:
            facts.episodeOutlines ??
            (selection.hBoundary === 'whole-book-author-plan' ? [] : undefined),
          novelChapters: facts.novelChapters,
          characterCardIds: facts.characterCardIds,
          characterSubjects: characters,
          ordinalDomainRegistrations: registrations.registrations,
          storyTimeEndByEpisode: [],
          provenance: {
            source: 'atlas',
            conversationId: original.original.conversationId,
            actionEntryId: original.original.actionEntryId,
          },
          hash: nativeSourceHash,
        });
      const built = build();
      if (!built.ok) throw new Error('atlas-context-' + built.reason);
      return {
        params: {},
        projectDir: original.projectPath,
        sessionId: built.context.sessionId,
        abort: signal,
        readContext: built.context,
        validateReadContext: async () => {
          await assertOriginal();
          const reopened = build();
          if (!reopened.ok || reopened.context.contextSha256 !== built.context.contextSha256)
            throw new Error('atlas-context-selected-members-changed');
          // Rebuild only parses/hashes captured data, with no intervening I/O or await.
          // Native revalidation retains both callbacks around its source qualification.
        },
      };
    };
    // Explicit whole-author metadata enumeration, with unknown T. This grants no
    // selected data scope and supplies no world body to the caller.
    const enumerationHost = host({
      version: 1,
      hBoundary: 'whole-book-author-plan',
      pov: 'author',
    });
    const enumerationScope = await NarrativeReadScope.open(
      installation.projectId,
      enumerationHost,
      work,
    );
    const actual = await readAcceptedPatchTimes({
      scope: enumerationScope,
      work,
      readAcceptedPublication: input.readAcceptedPublication,
      assertOriginal,
    });
    const horizons: AtlasHorizonMember[] = [
      {
        id: nativeSourceHash({ sourceRevision, kind: 'whole-book-author-plan' }),
        kind: 'whole-book-author-plan',
      },
    ];
    for (const [ordinal, episodeId] of order.orderedEpisodeIds.entries()) {
      work.charge('visitedNodes');
      const chapterId = resolveChapterIdForEpisode(
        facts.episodeOutlines,
        facts.novelChapters,
        episodeId,
        undefined,
      );
      if (!chapterId) continue;
      const title = facts.episodeOutlines?.find((value) => {
        work.charge('visitedNodes');
        return value.id === episodeId;
      })?.title;
      for (const kind of ['before-episode', 'through-published-episode'] as const) {
        if (kind === 'through-published-episode' && !actual.publications.has(episodeId)) continue;
        const member = {
          kind,
          episodeId,
          chapterId,
          ordinal,
          ...(title === undefined ? {} : { title }),
        };
        horizons.push({ ...member, id: nativeSourceHash({ sourceRevision, ...member }) });
      }
    }
    const assertCurrent = async () => {
      await assertOriginal();
      actual.assertCurrent();
      actual.assertSourcesCurrent();
      enumerationScope.assertSourcesCurrent();
    };
    const options = async (horizonId?: string) => {
      const selected =
        horizonId === undefined
          ? undefined
          : horizons.find((member) => {
              work.charge('visitedNodes');
              return member.id === horizonId;
            });
      if (horizonId !== undefined && !selected) throw new Error('atlas-context-horizon-stale');
      const times: AtlasTimeMember[] = [],
        viewpoints: AtlasViewpointMember[] = [];
      const witnesses = actual.times.filter((time) => {
        work.charge('visitedNodes');
        const ordinal = order.orderedEpisodeIds.indexOf(time.witness.episodeId);
        return (
          selected &&
          (selected.kind === 'whole-book-author-plan' ||
            (ordinal >= 0 &&
              (ordinal < selected.ordinal ||
                (selected.kind === 'through-published-episode' && ordinal === selected.ordinal))))
        );
      });
      if (selected) {
        times.push({
          id: nativeSourceHash({ sourceRevision, horizonId, kind: 'unknown' }),
          kind: 'unknown',
          reason: 'explicit-unknown-time',
        });
        for (const time of witnesses) {
          work.charge('visitedNodes');
          const member = {
            kind: 'actual-ordinal' as const,
            ordinalDomainRef: time.ordinalDomainRef,
            point: time.point,
          };
          const id = nativeSourceHash({ sourceRevision, horizonId, ...member });
          if (
            !times.some((value) => {
              work.charge('visitedNodes');
              return value.id === id;
            })
          )
            times.push({ id, ...member });
        }
        for (const kind of ['author', 'reader'] as const) {
          if (
            (selected.kind === 'whole-book-author-plan' && kind !== 'author') ||
            (selected.kind === 'through-published-episode' && kind === 'author')
          )
            continue;
          viewpoints.push({ id: nativeSourceHash({ sourceRevision, horizonId, kind }), kind });
        }
        if (selected.kind !== 'whole-book-author-plan')
          for (const character of characters) {
            work.charge('visitedNodes');
            const member = { kind: 'character' as const, ...character };
            viewpoints.push({
              id: nativeSourceHash({ sourceRevision, horizonId, ...member }),
              ...member,
            });
          }
      }
      const optionsRevision = nativeSourceHash({
        sourceRevision,
        horizonId,
        horizons,
        times,
        viewpoints,
        witnesses,
      });
      await assertCurrent();
      const value: AtlasContextOptions = {
        projectId: installation.projectId,
        sourceRevision,
        mapRevision: original.workspace.revision,
        optionsRevision,
        horizons: cloneJson(horizons),
        ...(horizonId === undefined ? {} : { selectedHorizonId: horizonId }),
        times: cloneJson(times),
        viewpoints: cloneJson(viewpoints),
        completeness: actual.gap ? 'incomplete' : 'complete',
        diagnostics: actual.gap
          ? [
              {
                code: 'atlas-time-coverage-incomplete',
                message: 'Some current publications have no qualified actual time.',
              },
            ]
          : [],
        sourceVersions: [atlasSourceRef(registrations.source)],
      };
      return { value, selected };
    };
    return { original, work, host, options, assertCurrent };
  }
  async function selectContext(
    request: AtlasContextSelection,
    options: { signal: AbortSignal },
    retained?: Original,
    expected?: { scope: ReadScope; contextRevision: string },
  ): Promise<AtlasSelectedContext> {
    const selected = selectionSchema.parse(request),
      captured = await capture(options.signal, retained);
    const { value: choices, selected: horizon } = await captured.options(selected.horizonId);
    if (!horizon || choices.optionsRevision !== selected.optionsRevision)
      throw new Error('atlas-context-options-stale');
    const time = choices.times.find((value) => {
      captured.work.charge('visitedNodes');
      return value.id === selected.timeId;
    });
    const viewpoint = choices.viewpoints.find((value) => {
      captured.work.charge('visitedNodes');
      return value.id === selected.viewpointId;
    });
    if (!time || !viewpoint) throw new Error('atlas-context-selected-member-stale');
    const selection: ReadContextSelection = {
      version: 1,
      hBoundary:
        horizon.kind === 'whole-book-author-plan' ? 'whole-book-author-plan' : 'target-chapter',
      pov: viewpoint.kind,
      ...(viewpoint.kind === 'character' ? { characterSubjectId: viewpoint.cardId } : {}),
      ...(horizon.kind === 'through-published-episode' ? { includeTargetPublished: true } : {}),
      ...(time.kind === 'actual-ordinal'
        ? { ordinalDomainRef: time.ordinalDomainRef, ordinalPoint: time.point }
        : {}),
    };
    const host = captured.host(
      selection,
      horizon.kind === 'whole-book-author-plan' ? undefined : horizon.episodeId,
    );
    const read = await openAtlasNativeRead({
      projectId: installation.projectId,
      host,
      work: captured.work,
      bindingRead: captured.original,
      selection: {
        ...cloneJson(selected.view ?? {}),
        ...(selected.includePlans === undefined ? {} : { includePlans: selected.includePlans }),
        ...(selected.includeCandidates === undefined
          ? {}
          : { includeCandidates: selected.includeCandidates }),
      },
      readAcceptedPublication: input.readAcceptedPublication,
    });
    if (
      expected &&
      (stableStringify(expected.scope) !== stableStringify(read.scope) ||
        expected.contextRevision !== host.readContext!.contextSha256)
    )
      throw new Error('atlas-context-cut-changed');
    const service = installation.readService(read.qualification);
    let cognition: Awaited<ReturnType<typeof readAcceptedCognition>> | undefined;
    // Selection has its own exact native scope. Its validator reopens the same
    // original/facts/registrations; cognition additionally retains both accepted
    // publication guards. Do not re-prove the enumeration scope at every read.
    const assertCurrent = async () => {
      if (cognition) await cognition.assertCurrent();
      else {
        await read.assertCurrent();
        read.actual?.assertCurrent();
        read.actual?.assertSourcesCurrent();
      }
    };
    const refuseRaw = (options?: ReadOptions) => {
      if (options?.raw) throw new Error('atlas-qualified-raw-forbidden');
    };
    const result: AtlasSelectedContext = {
      scope: cloneJson(read.scope),
      contextRevision: host.readContext!.contextSha256,
      async read(collection, options) {
        refuseRaw(options);
        await assertCurrent();
        const value = await service.read(collection, read.scope, options);
        await assertCurrent();
        return value;
      },
      async query(kind, value, signal) {
        await assertCurrent();
        const answer = await service.query(
          kind,
          read.scope,
          value,
          signal ? AbortSignal.any([options.signal, signal]) : options.signal,
        );
        await assertCurrent();
        return answer;
      },
      async sceneReadback(options) {
        refuseRaw(options);
        await assertCurrent();
        const scene = await service.sceneReadback(read.scope, options);
        let beliefFields: AtlasBeliefField[] = [];
        if (read.native.context.pov.kind === 'character' && read.actual) {
          cognition ??= await readAcceptedCognition({
            scope: read.native,
            work: read.work,
            actual: read.actual,
            assertOriginal: read.assertCurrent,
          });
          const projection = await read.qualification.projectStory(
            captured.original.workspace,
            read.scope,
          );
          beliefFields = await cognition.fields(projection.workspace, read.scope);
          await projection.assertCurrent();
        }
        await assertCurrent();
        return { scene, beliefFields };
      },
      assertCurrent,
      reopen(next) {
        return selectContext(selected, next, captured.original, {
          scope: read.scope,
          contextRevision: host.readContext!.contextSha256,
        });
      },
    };
    read.actual?.assertSourcesCurrent();
    return Object.freeze(result);
  }
  return {
    async options(
      request: { horizonId?: string },
      options: { signal: AbortSignal },
    ): Promise<AtlasContextOptions> {
      const parsed = z.object({ horizonId: key.optional() }).strict().parse(request);
      return (await (await capture(options.signal)).options(parsed.horizonId)).value;
    },
    select: (request: AtlasContextSelection, options: { signal: AbortSignal }) =>
      selectContext(request, options),
  };
}
