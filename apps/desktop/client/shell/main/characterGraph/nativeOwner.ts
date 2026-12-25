import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import { registerPiDurableHostPorts } from '@closure/shell-core/core/piDurableHostPorts';
import { z } from 'zod';
import {
  buildNativeReadContext,
  nativeReadContextSchema,
  readContextProvenanceSchema,
  sameSourceRevision,
  sameReadOrdinalDomain,
} from '@closure/shared-contracts';
import type {
  GraphAuthority,
  GraphContext,
  GraphControllerRecovery,
  GraphLayout,
  GraphWritePort,
} from '@closure/shared-contracts/contracts/character-graph';
import type {
  CharacterGraphBootstrap,
  CharacterGraphCharacterChoices,
} from '@closure/shared-contracts/contracts/character-graph-bridge';
import { withProjectLock, isProjectLockHeld } from '@closure/storage-engine/fs/projectWriteLock';
import {
  getProjectById,
  SHOWCASE_SANDBOX_PROJECT_ID,
} from '@closure/storage-engine/db/projectRepository';
import { reindexRelationGraph } from '../db/relationIndexer';
import {
  assertRelationIndexBasisCurrent,
  relationIndexBasisSchema,
} from '../db/relationIndexBasis';
import { observeSourceLive, resolveProjectWorkIdentity } from '../fs/sourceObserver';
import { getDb } from '@closure/storage-engine/db';
import { getLogger } from '@closure/shell-core/logger';
import { assertSafePath } from '@closure/shell-core/core/pathGuard';
import type { ToolHandlerContext } from '../ipc/toolHandlers/types';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { createNativeAuthorActionWriter } from '../runtime/piDurable/nativeAuthorActionWrite';
import {
  currentNativeToolSourceGuard,
  executeNativeOperationTool,
  type NativeToolProducer,
} from '../runtime/piDurable/nativeOperationTool';
import { nativeSourceHash, nativeSourceJson } from '@closure/shell-core/core/storeRuntimeCore';
import { nativeConsumedFileStateSchema } from '@closure/storage-engine/fs/nativeConsumedFiles';
import {
  readNativeChapterProjectDocumentWithSha,
  readNativeChapterProjectDocumentWithShaReadonly,
} from '../runtime/nativeChapterSourceReceipt';
import { readReadContextProjectFacts } from '@closure/storage-engine/fs/readContextProjectFacts';
import {
  withNativeReadonlyConnection,
  withNativeReadonlySnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  CHARACTER_GRAPH_TOOLS,
  createCharacterGraphWritePort,
  createCharacterGraphCharacterAdmissionPort,
  graphCharacterAdmissionSchema,
  graphContextSchema,
  graphLayoutCommandSchema,
  graphSemanticCommandSchema,
  graphUndoCommandSchema,
  readNativeCharacterGraphReceipt,
  readCharacterGraphLayout,
  cardRelationCommandSchema,
  cardRelationUndoCommandSchema,
  layoutResultSchema,
  writeResultSchema,
  type GraphCommandKind,
  type NativeCharacterGraphOwner,
  type NativeGraphRequest,
} from './commands';
import {
  createCharacterGraphProducer,
  type CharacterGraphNativeHost,
  type NativeCharacterGraphProducer,
} from './producer';
import {
  CHARACTER_GRAPH_LIMITS,
  CharacterGraphUnavailable,
  GraphWorkBudget,
  graphProjectSourceRevision,
  openCharacterGraphContext,
} from './context';
import { readCharacterGraphCharacters } from './characters';
import {
  graphReadCharacters,
  graphReadHorizons,
  graphReadTimeOptions,
  type GraphReadSelectionOptions,
  type GraphReadSelectionRequest,
} from './historicalSelection';
import {
  GRAPH_SELECTION_PROJECTION_PREFIX,
  GRAPH_SELECTION_REQUEST_PREFIX,
  parseGraphSelectionProjection,
} from '@closure/creative-domains/characterGraph/selectionIdentity';
import { readGraphActualPatchTimes, type GraphAcceptedPublicationReader } from './actualTime';
import { readPackageBOrdinalDomainRegistrations } from '../narrativeTime/packageBOrdinalDomains';
import {
  CHARACTER_GRAPH_ACTION_KIND,
  checkRelationGraphNeedsReindex,
  graphOwnerBindingSchema as bindingSchema,
  graphOwnerSelectedReadEventSchema as selectedReadEvent,
  graphOwnerSelectionRequestSchema as selectionRequestSchema,
  graphOwnerSelectionSchema as selectionSchema,
  graphOwnerSubmissionSchema as submissionSchema,
  readCharacterGraphLayoutState,
} from '@closure/creative-domains/characterGraph/readonlyGraphState';
export { CHARACTER_GRAPH_ACTION_KIND };
const key = z.string().min(1).max(256);
const requestSchema = z.union([
  graphSemanticCommandSchema,
  graphUndoCommandSchema,
  graphLayoutCommandSchema,
  graphCharacterAdmissionSchema,
  cardRelationCommandSchema,
  cardRelationUndoCommandSchema,
]);
const actionSchema = z
  .object({
    version: z.literal(1),
    packet: z
      .object({
        purpose: z.literal('character-graph'),
        projectPath: z.string().min(1),
        registryId: key,
        workId: key,
        operationId: key,
        source: nativeConsumedFileStateSchema,
        budget: z.null(),
      })
      .strict(),
    event: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('author-read'),
          selection: selectionSchema,
          targetEpisodeId: key.optional(),
          factsHash: key,
        })
        .strict(),
      selectedReadEvent,
      z
        .object({
          kind: z.literal('command'),
          command: requestSchema,
          context: graphContextSchema,
          readContext: nativeReadContextSchema,
        })
        .strict(),
    ]),
  })
  .strict();
type GraphAction = z.infer<typeof actionSchema>;
const entrySchema = z
  .object({
    id: z.number().int().positive(),
    conversationId: z.number().int().positive(),
    kind: z.literal(CHARACTER_GRAPH_ACTION_KIND),
    data: actionSchema,
  })
  .passthrough();
const projectOf = (request: NativeGraphRequest) =>
  'context' in request ? request.context.projectId : request.projectId;
const kindOf = (request: NativeGraphRequest): GraphCommandKind =>
  'expectedLayoutRevision' in request ? 'layout' : 'semantic';
const toolOf = (request: NativeGraphRequest) =>
  'expectedLayoutRevision' in request
    ? CHARACTER_GRAPH_TOOLS.layout
    : 'originalOperationId' in request
      ? CHARACTER_GRAPH_TOOLS.undo
      : CHARACTER_GRAPH_TOOLS.apply;
const fail = (reason: string): never => {
  throw new Error(`character-graph-native:${reason}`);
};
function check(value: unknown, reason: string): asserts value {
  if (!value) fail(reason);
}
export interface CharacterGraphNativeInstallation {
  runtime: ClosurePiDurableRuntime;
  actor: string;
  projectId: string;
  /** Actual captured registered main-window/document owner, not a renderer payload. */
  capture: {
    readonly projectPath: string;
    readonly signal?: AbortSignal;
    assertCurrent(): void;
    renewOwner?(): void;
  };
  /** Existing native runPlan/question/source owner for history and belief. Never a context issuer from JSON. */
  resolveHistoricalHost?: (
    mode: 'history' | 'belief',
    options: { signal: AbortSignal },
  ) => Promise<ToolHandlerContext>;
  openNavigation?: CharacterGraphNativeHost['openNavigation'];
  readAcceptedPublication?: GraphAcceptedPublicationReader;
  context?: Context;
}

/** Installs on the existing project runtime. Originals/bindings/occurrences remain
 * in their existing native tables. No receipt cache, second runtime or extra lock.
 */
export function installCharacterGraphNativeHost(options: CharacterGraphNativeInstallation): {
  readonly projectId: string;
  readonly projectPath: string;
  producer: NativeCharacterGraphProducer;
  owner: NativeCharacterGraphOwner;
  writes: GraphWritePort;
  readRecovery(): Promise<GraphControllerRecovery>;
  refreshOwner(): Promise<void>;
  readCharacters(
    context: GraphContext,
    options: { signal: AbortSignal },
  ): Promise<CharacterGraphCharacterChoices>;
  readLayout(options: { signal: AbortSignal }): Promise<GraphLayout>;
  characterAdmission: ReturnType<typeof createCharacterGraphCharacterAdmissionPort>;
  bootstrap(
    mode: GraphContext['mode'],
    options: { signal: AbortSignal },
  ): Promise<CharacterGraphBootstrap>;
  readSelectionOptions(
    input: { mode: 'history' | 'belief'; horizonId?: string },
    options: { signal: AbortSignal },
  ): Promise<GraphReadSelectionOptions>;
  selectContext(
    input: GraphReadSelectionRequest,
    options: { signal: AbortSignal },
  ): Promise<CharacterGraphBootstrap>;
} {
  const { runtime, actor, capture, projectId } = options;
  const projectPath = capture.projectPath;
  const context = options.context ?? BACKGROUND_CONTEXT;
  check(runtime.services.preparationProjectPath === projectPath, 'runtime-project-mismatch');
  const signal = capture.signal ?? new AbortController().signal;
  // A single pending commit witness under the existing project lock; never receipt state.
  let committing:
    | { action: GraphAction; work?: GraphWorkBudget; assertSelectionCurrent?: () => void }
    | undefined;
  const sourceRead = <T>(work: GraphWorkBudget | undefined, read: () => T): T =>
    work ? work.read(read) : read();
  const registered = (work?: GraphWorkBudget, fresh = false) => {
    const registration = sourceRead(work, () => getProjectById(projectId));
    check(
      registration?.path === projectPath &&
        !registration.deletedAt &&
        !registration.identityBackfillPending,
      'registered-project-changed',
    );
    assertSafePath(projectPath);
    const identity = sourceRead(work, () => resolveProjectWorkIdentity(projectPath));
    check(identity.ok && identity.identity.registryId === projectId, 'registered-work-changed');
    const raw = sourceRead(work, () =>
      fresh
        ? readNativeChapterProjectDocumentWithSha(projectPath)
        : readNativeChapterProjectDocumentWithShaReadonly(projectPath),
    );
    const meta = z.object({ id: key }).parse(raw.doc.meta);
    check(meta.id === identity.identity.workId, 'registered-work-changed');
    return { document: { meta }, raw };
  };
  const assertCurrent = async (work?: GraphWorkBudget, fresh = false) => {
    signal.throwIfAborted();
    await capture.assertCurrent();
    registered(work, fresh);
  };
  const assertActionSource = (action: GraphAction, work?: GraphWorkBudget, fresh = false) => {
    const state = registered(work, fresh);
    check(
      action.packet.projectPath === projectPath &&
        action.packet.registryId === projectId &&
        action.packet.workId === state.document.meta.id,
      'original-work-mismatch',
    );
    check(
      nativeSourceHash(action.packet.source) === nativeSourceHash(state.raw.source),
      'original-source-changed',
    );
  };
  const writer = createNativeAuthorActionWriter({
    adapter: runtime.adapter,
    authority: runtime.authority,
    gate: runtime.gate,
    services: runtime.services,
    actor,
    projectPath,
    qualifyCharacterGraph: (_tx, value) => {
      const action = actionSchema.parse(value);
      check(
        committing && nativeSourceHash(action) === nativeSourceHash(committing.action),
        'action-not-armed',
      );
      signal.throwIfAborted();
      capture.assertCurrent();
      assertActionSource(action, committing.work, true);
      committing.assertSelectionCurrent?.();
    },
  });
  const underProjectLock = <T>(fn: () => Promise<T>) =>
    isProjectLockHeld(projectPath) ? fn() : withProjectLock(projectPath, fn);

  function readAction(
    tx: BetterSqliteTransactionContext,
    conversationId: string,
    requestId: string,
    work?: GraphWorkBudget,
    precheckedState?: ReturnType<typeof registered>,
  ) {
    const row = sourceRead(work, () =>
      tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(conversationId),
        requestId,
      ),
    );
    check(row, 'original-submission-unavailable');
    const submission = submissionSchema.parse(JSON.parse(row.record));
    check(
      String(submission.conversationId) === conversationId && submission.requestId === requestId,
      'original-submission-mismatch',
    );
    const raw = sourceRead(work, () =>
      tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', submission.entry),
    );
    check(raw, 'original-entry-unavailable');
    const entry = entrySchema.parse(JSON.parse(raw.record));
    check(
      entry.id === submission.entry && String(entry.conversationId) === conversationId,
      'original-entry-mismatch',
    );
    const action = entry.data;
    const state = precheckedState ?? registered(work);
    check(
      action.packet.projectPath === projectPath &&
        action.packet.registryId === projectId &&
        action.packet.workId === state.document.meta.id &&
        action.packet.operationId === requestId,
      'original-project-mismatch',
    );
    const bound = sourceRead(work, () =>
      tx.getSync<{ binding_json: string; payload_hash: string; created_at_ms: number }>(
        'SELECT binding_json,payload_hash,created_at_ms FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        conversationId,
        requestId,
      ),
    );
    check(bound, 'original-binding-unavailable');
    const binding = bindingSchema.parse(JSON.parse(bound.binding_json));
    const payloadHash = nativeSourceHash({
      type: 'write',
      requestId,
      entry: { kind: CHARACTER_GRAPH_ACTION_KIND, data: action },
    });
    check(
      binding.conversationId === conversationId &&
        binding.requestId === requestId &&
        bound.payload_hash === payloadHash &&
        binding.payloadHash === payloadHash &&
        binding.createdAtMs === bound.created_at_ms &&
        !('runBudget' in binding) &&
        binding.authority.actor === actor &&
        binding.authority.projectPath === projectPath &&
        nativeSourceHash(binding.authority.permissions) === nativeSourceHash(['discussion']) &&
        binding.authority.revisions[CHARACTER_GRAPH_ACTION_KIND] === nativeSourceHash(action),
      'original-binding-mismatch',
    );
    if (action.event.kind === 'command') {
      const original = action.event.readContext;
      const provenance = z
        .object({ source: z.literal('character-graph'), conversationId: key, actionEntryId: key })
        .strict()
        .parse(original.provenance);
      const read = readAction(
        tx,
        provenance.conversationId,
        original.originalRequestId,
        work,
        state,
      );
      const { contextSha256, ...content } = original;
      check(
        read.action.event.kind === 'author-read' &&
          String(read.entry.id) === provenance.actionEntryId &&
          original.sessionId === `character-graph:${provenance.conversationId}` &&
          original.projectPath === projectPath &&
          original.workId === action.packet.workId &&
          original.h.kind === 'whole-book-author-plan' &&
          original.pov.kind === 'author' &&
          original.target.episodeId === read.action.event.targetEpisodeId &&
          nativeSourceHash(read.action.packet.source) === nativeSourceHash(action.packet.source) &&
          contextSha256 === nativeSourceHash(content) &&
          action.event.context.projectId === projectId,
        'command-read-original-mismatch',
      );
    }
    return { action, entry, binding };
  }
  function findCommand(
    tx: BetterSqliteTransactionContext,
    operationId: string,
    kind: GraphCommandKind,
  ) {
    const rows = tx.allSync<{ record: string }>(
      `SELECT record FROM entries WHERE json_extract(record,'$.kind')='${CHARACTER_GRAPH_ACTION_KIND}'
      AND json_extract(record,'$.data.packet.operationId')=? AND json_extract(record,'$.data.packet.registryId')=?
      AND json_extract(record,'$.data.event.kind')='command'
      AND (json_type(record,'$.data.event.command.expectedLayoutRevision') IS NOT NULL)=? LIMIT 2`,
      operationId,
      projectId,
      kind === 'layout' ? 1 : 0,
    );
    check(rows.length < 2, 'original-operation-ambiguous');
    if (!rows.length) return undefined;
    const entry = entrySchema.parse(JSON.parse(rows[0].record));
    return readAction(tx, String(entry.conversationId), operationId);
  }
  async function append(
    action: GraphAction,
    work?: GraphWorkBudget,
    assertSelectionCurrent?: () => void,
  ) {
    await assertCurrent(work, true);
    assertActionSource(action, work, true);
    const conversation = await runtime.harness.createConversation(
      { ownership: { kind: 'ownerless' } },
      context,
    );
    const expectedAuthority = await runtime.authority.issueTurnAuthorityQueued({
      scope: 'conversation',
      scopeId: String(conversation.id),
      actor,
      projectPath,
      role: 'character-graph',
      permissions: ['discussion'],
      revisions: { [CHARACTER_GRAPH_ACTION_KIND]: nativeSourceHash(action) },
    });
    check(expectedAuthority, 'author-authority-unavailable');
    check(!committing, 'concurrent-action-commit');
    committing = { action, work, assertSelectionCurrent };
    try {
      const committed = await writer.write(
        {
          purpose: 'character-graph',
          conversation,
          requestId: action.packet.operationId,
          artifact: nativeSourceJson(action),
          expectedAuthority,
        },
        context,
      );
      return await runtime.adapter.transactionSyncQueued((tx) =>
        readAction(tx, committed.conversationId, action.packet.operationId, work),
      );
    } finally {
      committing = undefined;
    }
  }

  function findRetainedAuthorRead(
    tx: BetterSqliteTransactionContext,
    state: ReturnType<typeof registered>,
    factsHash: string,
    work?: GraphWorkBudget,
  ) {
    const row = sourceRead(work, () =>
      tx.getSync<{ record: string }>(
        `SELECT record FROM entries WHERE json_extract(record,'$.kind')='${CHARACTER_GRAPH_ACTION_KIND}'
        AND json_extract(record,'$.data.packet.registryId')=? AND json_extract(record,'$.data.event.kind')='author-read'
        AND json_extract(record,'$.data.event.factsHash')=? AND json_extract(record,'$.data.packet.source.sha256')=? ORDER BY id DESC LIMIT 1`,
        projectId,
        factsHash,
        state.raw.source.sha256,
      ),
    );
    if (!row) return undefined;
    const entry = entrySchema.parse(JSON.parse(row.record));
    const found = readAction(
      tx,
      String(entry.conversationId),
      entry.data.packet.operationId,
      work,
      state,
    );
    return nativeSourceHash(found.action.packet.source) === nativeSourceHash(state.raw.source)
      ? found
      : undefined;
  }

  async function authoredRead(
    abort: AbortSignal,
    work?: GraphWorkBudget,
  ): Promise<ToolHandlerContext> {
    signal.throwIfAborted();
    abort.throwIfAborted();
    const fastRetained = withNativeReadonlyConnection(projectPath, () => {
      capture.assertCurrent();
      const state = registered(work);
      const facts = sourceRead(work, () => readReadContextProjectFacts(projectPath));
      check(facts && facts.workId === state.document.meta.id, 'read-facts-unavailable');
      if (facts.episodeOutlines === undefined)
        throw new CharacterGraphUnavailable('author-plan-episode-unavailable');
      return withNativeReadonlySnapshot(projectPath, (tx) =>
        findRetainedAuthorRead(tx, state, nativeSourceHash(facts), work),
      );
    });
    const actual =
      fastRetained ??
      (await underProjectLock(async () => {
        await assertCurrent(work);
        abort.throwIfAborted();
        const state = registered(work),
          facts = sourceRead(work, () => readReadContextProjectFacts(projectPath));
        check(facts && facts.workId === state.document.meta.id, 'read-facts-unavailable');
        if (facts.episodeOutlines === undefined)
          throw new CharacterGraphUnavailable('author-plan-episode-unavailable');
        const targetEpisodeId = facts.episodeOutlines?.[0]?.id;
        const factsHash = nativeSourceHash(facts);
        const retained = await runtime.adapter.transactionSyncQueued((tx) =>
          findRetainedAuthorRead(tx, state, factsHash, work),
        );
        if (retained) return retained;
        return append(
          actionSchema.parse({
            version: 1,
            packet: {
              purpose: 'character-graph',
              projectPath,
              registryId: projectId,
              workId: state.document.meta.id,
              operationId: `read:${randomUUID()}`,
              source: state.raw.source,
              budget: null,
            },
            event: {
              kind: 'author-read',
              selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
              ...(targetEpisodeId === undefined ? {} : { targetEpisodeId }),
              factsHash,
            },
          }),
          work,
        );
      }));
    const { action, entry } = actual;
    check(action.event.kind === 'author-read', 'read-action-mismatch');
    const facts = sourceRead(work, () => readReadContextProjectFacts(projectPath));
    check(facts && nativeSourceHash(facts) === action.event.factsHash, 'read-facts-changed');
    const built = buildNativeReadContext({
      selection: action.event.selection,
      projectPath,
      sessionId: `character-graph:${entry.conversationId}`,
      workId: action.packet.workId,
      originalRequestId: action.packet.operationId,
      targetEpisodeId: action.event.targetEpisodeId,
      episodeOutlines: facts.episodeOutlines,
      novelChapters: facts.novelChapters,
      characterCardIds: facts.characterCardIds,
      characterSubjects: facts.characterSubjects,
      storyTimeEndByEpisode: [],
      hash: nativeSourceHash,
      provenance: readContextProvenanceSchema.parse({
        source: 'character-graph',
        conversationId: String(entry.conversationId),
        actionEntryId: String(entry.id),
      }),
    });
    check(built.ok, 'read-context-build-failed');
    const validateReadContext = async () => {
      signal.throwIfAborted();
      abort.throwIfAborted();
      withNativeReadonlyConnection(projectPath, () => {
        capture.assertCurrent();
        const state = registered(work);
        abort.throwIfAborted();
        withNativeReadonlySnapshot(projectPath, (tx) => {
          const current = readAction(
            tx,
            String(entry.conversationId),
            action.packet.operationId,
            work,
            state,
          );
          check(
            current.entry.id === entry.id &&
              nativeSourceHash(current.action) === nativeSourceHash(action),
            'read-original-changed',
          );
          assertActionSource(action, work);
          check(
            action.event.kind === 'author-read' &&
              nativeSourceHash(sourceRead(work, () => readReadContextProjectFacts(projectPath))) ===
                action.event.factsHash,
            'read-facts-changed',
          );
        });
      });
    };
    await validateReadContext();
    return {
      projectDir: projectPath,
      sessionId: built.context.sessionId,
      params: {},
      abort,
      readContext: built.context,
      validateReadContext,
    };
  }
  const selectedFacts = (work: GraphWorkBudget) => {
    const state = registered(work);
    const facts = work.read(() => readReadContextProjectFacts(projectPath));
    check(facts && facts.workId === state.document.meta.id, 'selection-facts-unavailable');
    return { ...facts, characterSubjects: graphReadCharacters(projectId, facts, work) };
  };

  function selectedHost(
    actual: ReturnType<typeof readAction>,
    abort: AbortSignal,
    work: GraphWorkBudget,
  ) {
    const { action, entry } = actual;
    check(action.event.kind === 'selected-read', 'selection-original-kind-mismatch');
    const choice = action.event.choice;
    const facts = selectedFacts(work);
    check(nativeSourceHash(facts) === choice.factsHash, 'selection-facts-changed');
    const sourceRevision = graphProjectSourceRevision(action.packet.source);
    const horizon = graphReadHorizons(projectId, sourceRevision, facts, work).find(
      (item) => item.id === choice.horizonId,
    );
    check(
      horizon?.episodeId === choice.targetEpisodeId &&
        choice.selection.hBoundary === 'target-chapter',
      'selection-horizon-changed',
    );
    check(
      Boolean(choice.selection.includeTargetPublished) ===
        (horizon.boundary === 'through-published-episode'),
      'selection-target-coverage-changed',
    );
    if (choice.phase === 'query') {
      check(
        choice.mode === 'belief'
          ? choice.selection.pov === 'character'
          : choice.selection.pov === 'reader',
        'selection-mode-time-mismatch',
      );
      if ('row' in choice.time)
        check(
          choice.selection.storyTime === choice.time.row.storyTime,
          'selection-mode-time-mismatch',
        );
      else
        check(
          choice.selection.storyTime === undefined &&
            choice.selection.ordinalPoint === choice.time.point &&
            nativeSourceHash(choice.selection.ordinalDomainRef) ===
              nativeSourceHash(choice.time.ordinalDomainRef),
          'selection-mode-time-mismatch',
        );
    } else
      check(
        choice.selection.pov === 'reader' &&
          choice.selection.storyTime === undefined &&
          choice.selection.ordinalDomainRef === undefined,
        'selection-catalog-scope-mismatch',
      );
    const built = buildNativeReadContext({
      selection: choice.selection,
      projectPath,
      sessionId: `character-graph:${entry.conversationId}`,
      workId: action.packet.workId,
      originalRequestId: action.packet.operationId,
      targetEpisodeId: choice.targetEpisodeId,
      episodeOutlines: facts.episodeOutlines,
      novelChapters: facts.novelChapters,
      characterCardIds: facts.characterCardIds,
      characterSubjects: facts.characterSubjects,
      storyTimeEndByEpisode: [],
      hash: nativeSourceHash,
      ...(choice.phase === 'query' && 'kind' in choice.time
        ? {
            ordinalDomainRegistrations: work.read(() =>
              readPackageBOrdinalDomainRegistrations(projectPath, abort),
            ).registrations,
          }
        : {}),
      provenance: readContextProvenanceSchema.parse({
        source: 'character-graph',
        conversationId: String(entry.conversationId),
        actionEntryId: String(entry.id),
      }),
    });
    check(built.ok, 'selection-context-build-failed');
    const validateReadContext = async () => {
      await assertCurrent(work);
      abort.throwIfAborted();
      withNativeReadonlySnapshot(projectPath, (tx) => {
        const current = readAction(
          tx,
          String(entry.conversationId),
          action.packet.operationId,
          work,
        );
        check(
          current.entry.id === entry.id &&
            nativeSourceHash(current.action) === nativeSourceHash(action),
          'selection-original-changed',
        );
        assertActionSource(action, work);
        check(
          nativeSourceHash(selectedFacts(work)) === choice.factsHash,
          'selection-facts-changed',
        );
        if (choice.phase === 'query' && 'row' in choice.time) {
          const time = choice.time;
          const row = work.read(() =>
            getDb()
              .prepare(
                'SELECT id,episode_id AS episodeId,story_time AS storyTime FROM closure_world_slice WHERE project_id=? AND id=?',
              )
              .get(projectId, time.row.id),
          );
          check(
            row && nativeSourceHash(row) === nativeSourceHash(time.row),
            'selection-time-member-changed',
          );
          const source = work.read(() => observeSourceLive(projectPath, time.generation, abort));
          check(
            source.ok && sameSourceRevision(source.observation.ref, time.generation),
            'selection-time-source-changed',
          );
        }
        if (choice.phase === 'query' && 'kind' in choice.time) {
          const domain = choice.time.ordinalDomainRef;
          check(
            work
              .read(() => readPackageBOrdinalDomainRegistrations(projectPath, abort))
              .registrations.some((ref) => sameReadOrdinalDomain(ref, domain)),
            'selection-time-domain-changed',
          );
        }
      });
    };
    return {
      projectDir: projectPath,
      sessionId: built.context.sessionId,
      params: {},
      abort,
      readContext: built.context,
      validateReadContext,
      graphSelection: choice,
    };
  }

  async function selectionOptions(
    input: { mode: 'history' | 'belief'; horizonId?: string },
    work: GraphWorkBudget,
  ) {
    await authoredRead(work.signal, work);
    const state = registered(work),
      sourceRevision = graphProjectSourceRevision(state.raw.source),
      facts = selectedFacts(work);
    const horizons = graphReadHorizons(projectId, sourceRevision, facts, work);
    const horizon =
      input.horizonId === undefined
        ? undefined
        : horizons.find((item) => item.id === input.horizonId);
    if (input.horizonId !== undefined && !horizon)
      throw new CharacterGraphUnavailable('selection-horizon-not-current');
    const viewpoints: GraphReadSelectionOptions['viewpoints'][number][] =
      input.mode === 'history'
        ? [{ id: nativeSourceHash({ projectId, sourceRevision, pov: 'reader' }), kind: 'reader' }]
        : facts.characterSubjects.map((identity) => ({
            id: nativeSourceHash({ projectId, sourceRevision, ...identity }),
            kind: 'character',
            ...identity,
          }));
    const assertFactsCurrent = () => {
      signal.throwIfAborted();
      work.signal.throwIfAborted();
      capture.assertCurrent();
      check(
        nativeSourceHash(registered(work).raw.source) === nativeSourceHash(state.raw.source) &&
          nativeSourceHash(selectedFacts(work)) === nativeSourceHash(facts),
        'selection-options-source-changed',
      );
    };
    const captured = horizon
      ? await (async () => {
          const actual = await append(
            actionSchema.parse({
              version: 1,
              packet: {
                purpose: 'character-graph',
                projectPath,
                registryId: projectId,
                workId: state.document.meta.id,
                operationId: `graph-catalog:${randomUUID()}`,
                source: state.raw.source,
                budget: null,
              },
              event: {
                kind: 'selected-read',
                choice: {
                  phase: 'options',
                  mode: input.mode,
                  selection: {
                    version: 1,
                    hBoundary: 'target-chapter',
                    pov: 'reader',
                    ...(horizon.boundary === 'through-published-episode'
                      ? { includeTargetPublished: true }
                      : {}),
                  },
                  targetEpisodeId: horizon.episodeId,
                  factsHash: nativeSourceHash(facts),
                  horizonId: horizon.id,
                },
              },
            }),
            work,
            assertFactsCurrent,
          );
          const host = selectedHost(actual, work.signal, work);
          return graphReadTimeOptions({
            projectId,
            sourceRevision,
            host,
            work,
            ...(options.readAcceptedPublication
              ? {
                  readActualTimes: (
                    scope: Parameters<typeof readGraphActualPatchTimes>[0]['scope'],
                  ) =>
                    readGraphActualPatchTimes({
                      scope,
                      work,
                      readAcceptedPublication: options.readAcceptedPublication!,
                      assertOriginal: host.validateReadContext,
                    }),
                }
              : {}),
          });
        })()
      : undefined;
    const unavailable: GraphReadSelectionOptions['unavailable'][number][] = [];
    if (!horizons.length)
      unavailable.push({ axis: 'horizon', reason: 'selection-published-chapter-unavailable' });
    else if (!horizon) unavailable.push({ axis: 'horizon', reason: 'selection-horizon-required' });
    if (horizon && !captured?.times.length)
      unavailable.push({ axis: 'time', reason: 'selection-qualified-source-time-unavailable' });
    if (!viewpoints.length)
      unavailable.push({ axis: 'viewpoint', reason: 'selection-character-identity-unavailable' });
    const dto: GraphReadSelectionOptions = {
      projectId,
      mode: input.mode,
      sourceRevision,
      optionsRevision: nativeSourceHash({
        projectId,
        mode: input.mode,
        sourceRevision,
        horizon,
        times: captured?.times ?? [],
        viewpoints,
      }),
      horizons,
      ...(horizon ? { selectedHorizonId: horizon.id } : {}),
      times: captured?.times.map((item) => item.option) ?? [],
      viewpoints,
      actualStoryTime: captured?.actualAvailable
        ? { status: 'available' }
        : { status: 'unavailable', reason: 'qualified-relation-actual-time-producer-unavailable' },
      unavailable,
    };
    assertFactsCurrent();
    captured?.assertCurrent();
    return {
      dto,
      facts,
      state,
      horizon,
      times: captured?.times ?? [],
      assertCurrent() {
        assertFactsCurrent();
        captured?.assertCurrent();
      },
    };
  }

  async function resolveSelectedHost(
    locator: GraphContext,
    abort: AbortSignal,
    work: GraphWorkBudget,
  ) {
    const original = parseGraphSelectionProjection(locator.projectionRevision);
    const actual = withNativeReadonlySnapshot(projectPath, (tx) => {
      const row = work.read(() =>
        tx.getSync<{ record: string }>(
          'SELECT record FROM entries WHERE id=?',
          Number(original.actionEntryId),
        ),
      );
      check(row, 'selected-original-unavailable');
      const entry = entrySchema.parse(JSON.parse(row.record));
      check(
        String(entry.conversationId) === original.conversationId &&
          entry.data.event.kind === 'selected-read' &&
          entry.data.event.choice.phase === 'query' &&
          entry.data.event.choice.mode === locator.mode &&
          entry.data.packet.operationId.startsWith(GRAPH_SELECTION_REQUEST_PREFIX),
        'selected-original-scope-mismatch',
      );
      return readAction(tx, original.conversationId, entry.data.packet.operationId, work);
    });
    const host = selectedHost(actual, abort, work);
    check(
      host.readContext.contextSha256 === original.contextSha256,
      'selected-original-context-mismatch',
    );
    await host.validateReadContext();
    return host;
  }

  async function resolveHost(
    mode: GraphContext['mode'],
    abort: AbortSignal,
    work?: GraphWorkBudget,
    locator?: GraphContext,
  ) {
    if (mode === 'authored') return authoredRead(abort, work);
    if (locator?.projectionRevision.startsWith(GRAPH_SELECTION_PROJECTION_PREFIX))
      return resolveSelectedHost(
        locator,
        abort,
        work ?? new GraphWorkBudget(CHARACTER_GRAPH_LIMITS.maxWork, abort),
      );
    check(options.resolveHistoricalHost, 'historical-native-owner-unavailable');
    const host = await options.resolveHistoricalHost(mode, { signal: abort });
    check(
      host.projectDir === projectPath &&
        host.readContext &&
        host.validateReadContext &&
        host.nativeTurnReference,
      'historical-original-unavailable',
    );
    await host.validateReadContext();
    return host;
  }
  const readActualTimes: NonNullable<CharacterGraphNativeHost['readActualTimes']> = async (
    current,
    work,
  ) => {
    check(options.readAcceptedPublication, 'actual-time-native-publisher-unavailable');
    const reopened = await resolveSelectedHost(current.context, work.signal, work),
      choice = reopened.graphSelection;
    check(
      choice.phase === 'query' && 'kind' in choice.time,
      'actual-time-selected-original-required',
    );
    const selectedTime = choice.time;
    const read = await readGraphActualPatchTimes({
      scope: current.scope,
      work,
      readAcceptedPublication: options.readAcceptedPublication,
      assertOriginal: reopened.validateReadContext,
    });
    check(
      read.times.some(
        (value) =>
          nativeSourceHash(value.witness) === nativeSourceHash(selectedTime.witness) &&
          value.point === selectedTime.point &&
          sameReadOrdinalDomain(value.ordinalDomainRef, selectedTime.ordinalDomainRef),
      ),
      'actual-time-selected-member-changed',
    );
    return read;
  };
  const makeProducer = (mode: GraphContext['mode']) =>
    createCharacterGraphProducer({
      resolveHost: (_projectId, { signal: abort, work, context: locator }) => {
        check(_projectId === projectId, 'producer-project-mismatch');
        return resolveHost(mode, abort, work, locator);
      },
      openNavigation: options.openNavigation,
      readActualTimes,
    });
  const producers = {
    authored: makeProducer('authored'),
    history: makeProducer('history'),
    belief: makeProducer('belief'),
  };
  const producer: NativeCharacterGraphProducer = {
    readCardTemporalState: (request, input) =>
      producers[request.context.mode].readCardTemporalState(request, input),
    resolveContext: (id, mode, input) => producers[mode].resolveContext(id, mode, input),
    query: (request, input) => producers[request.context.mode].query(request, input),
    navigation: {
      openEvidence: (scope, evidence, input) =>
        producers[scope.mode].navigation.openEvidence(scope, evidence, input),
      openCharacter: (scope, cardId, input) =>
        producers[scope.mode].navigation.openCharacter(scope, cardId, input),
    },
  };
  const userAuthority = (request: { authority: GraphAuthority }): GraphAuthority => {
    check(request.authority.kind === 'user', 'fixed-user-action-required');
    return { kind: 'user', actionId: request.authority.actionId };
  };
  const qualifyOriginalInTx = (
    tx: BetterSqliteTransactionContext,
    native: NativeToolProducer,
  ): GraphAuthority => {
    const actual = readAction(tx, native.conversationId, native.requestId),
      event = actual.action.event;
    check(
      event.kind === 'command' &&
        native.role === 'character-graph' &&
        native.operation.projectPath === projectPath &&
        native.operation.sessionId === `character-graph:${native.conversationId}` &&
        native.operation.originalRequestId === native.requestId &&
        native.requestId === event.command.operationId &&
        native.toolId === toolOf(event.command) &&
        native.paramsHash === nativeSourceHash(event.command) &&
        nativeSourceHash(native.params) === native.paramsHash &&
        native.invocationKey === 'fixed-author-action' &&
        native.manifestRevision === `${CHARACTER_GRAPH_ACTION_KIND}/1:${native.toolId}` &&
        native.lineage.length === 1 &&
        nativeSourceHash(native.lineage[0]) === nativeSourceHash(native.operation),
      'tool-original-mismatch',
    );
    return 'authority' in event.command
      ? userAuthority(event.command)
      : { kind: 'user', actionId: event.command.operationId };
  };
  const owner: NativeCharacterGraphOwner = {
    signal,
    assertCurrent,
    resolveContext: (id) => producer.resolveContext(id, 'authored', { signal }),
    async inspectAuthority(request) {
      await assertCurrent();
      check(projectOf(request) === projectId, 'authority-project-mismatch');
      return userAuthority(request);
    },
    qualifyOriginalInTx,
    assertNotStartedInTx(tx, id, operationId, kind) {
      check(id === projectId, 'operation-project-mismatch');
      check(!findCommand(tx, operationId, kind), 'admitted-operation-outcome-unknown');
    },
    async run(toolId, raw, effect) {
      const request = requestSchema.parse(raw);
      check(
        projectOf(request) === projectId && toolId === toolOf(request),
        'command-project-tool-mismatch',
      );
      if ('authority' in request) userAuthority(request);
      const actual = await underProjectLock(async () => {
        await assertCurrent();
        await runtime.adapter.transactionSyncQueued((tx) =>
          check(
            !findCommand(tx, request.operationId, kindOf(request)),
            'operation-already-admitted',
          ),
        );
        const host = await resolveHost('authored', signal);
        check(host.readContext && host.validateReadContext, 'command-read-context-unavailable');
        await host.validateReadContext();
        const current = await producer.resolveContext(projectId, 'authored', { signal });
        const state = registered(undefined, true);
        return append(
          actionSchema.parse({
            version: 1,
            packet: {
              purpose: 'character-graph',
              projectPath,
              registryId: projectId,
              workId: state.document.meta.id,
              operationId: request.operationId,
              source: state.raw.source,
              budget: null,
            },
            event: {
              kind: 'command',
              command: request,
              context: current,
              readContext: host.readContext,
            },
          }),
        );
      });
      const action = actual.action;
      check(action.event.kind === 'command', 'command-original-mismatch');
      const operation = {
        projectPath,
        sessionId: `character-graph:${actual.entry.conversationId}`,
        originalRequestId: request.operationId,
      };
      const native: NativeToolProducer = {
        version: 1,
        operation,
        role: 'character-graph',
        conversationId: String(actual.entry.conversationId),
        requestId: request.operationId,
        invocationKey: 'fixed-author-action',
        toolId,
        paramsHash: nativeSourceHash(request),
        manifestRevision: `${CHARACTER_GRAPH_ACTION_KIND}/1:${toolId}`,
        lineage: [operation],
        params: nativeSourceJson(request),
      };
      return executeNativeOperationTool({
        adapter: runtime.adapter,
        authority: runtime.authority,
        services: runtime.services,
        actor,
        projectPath,
        producer: native,
        params: native.params,
        qualify: (tx) => {
          qualifyOriginalInTx(tx, native);
        },
        validateSource: async () => {
          await assertCurrent();
          const guard = currentNativeToolSourceGuard();
          const progress =
            guard && nativeSourceHash(guard.operation) === nativeSourceHash(operation)
              ? guard.progress?.targets.find((target) => target.kind === 'project-document')
              : undefined;
          const expected =
            progress?.kind === 'project-document' ? progress.after : action.packet.source;
          check(
            nativeSourceHash(registered(undefined, true).raw.source) === nativeSourceHash(expected),
            'dispatch-source-changed',
          );
        },
        execute: async () => effect(),
      });
    },
  };
  const writes = createCharacterGraphWritePort(owner);
  return {
    projectId,
    projectPath,
    producer,
    owner,
    writes,
    characterAdmission: createCharacterGraphCharacterAdmissionPort(owner),
    async readSelectionOptions(input, { signal: abort }) {
      const work = new GraphWorkBudget(CHARACTER_GRAPH_LIMITS.maxWork, abort);
      return underProjectLock(async () => (await selectionOptions(input, work)).dto);
    },
    async selectContext(input, { signal: abort }) {
      const request = selectionRequestSchema.parse(input);
      check(request.projectId === projectId, 'selection-project-mismatch');
      const work = new GraphWorkBudget(CHARACTER_GRAPH_LIMITS.maxWork, abort);
      const selected = await underProjectLock(async () => {
        const captured = await selectionOptions(request, work);
        check(
          captured.dto.sourceRevision === request.sourceRevision &&
            captured.dto.optionsRevision === request.optionsRevision,
          'selection-options-not-current',
        );
        const horizon = captured.horizon,
          time = captured.times.find((item) => item.option.id === request.timeId);
        const pov = captured.dto.viewpoints.find((item) => item.id === request.viewpointId);
        check(horizon && time && pov, 'selection-member-unavailable');
        const actual = await append(
          actionSchema.parse({
            version: 1,
            packet: {
              purpose: 'character-graph',
              projectPath,
              registryId: projectId,
              workId: captured.state.document.meta.id,
              operationId: `${GRAPH_SELECTION_REQUEST_PREFIX}${randomUUID()}`,
              source: captured.state.raw.source,
              budget: null,
            },
            event: {
              kind: 'selected-read',
              choice: {
                phase: 'query',
                mode: request.mode,
                selection: {
                  version: 1,
                  hBoundary: 'target-chapter',
                  pov: pov.kind,
                  ...('row' in time
                    ? { storyTime: time.option.ceiling }
                    : {
                        ordinalDomainRef: time.option.ordinalDomainRef,
                        ordinalPoint: time.option.point,
                      }),
                  ...(horizon.boundary === 'through-published-episode'
                    ? { includeTargetPublished: true }
                    : {}),
                  ...(pov.kind === 'character' ? { characterSubjectId: pov.cardId } : {}),
                },
                targetEpisodeId: horizon.episodeId,
                factsHash: nativeSourceHash(captured.facts),
                horizonId: horizon.id,
                optionsRevision: request.optionsRevision,
                timeId: time.option.id,
                viewpointId: pov.id,
                time:
                  'row' in time
                    ? { row: time.row, generation: time.generation }
                    : {
                        kind: 'actual-ordinal',
                        ordinalDomainRef: time.option.ordinalDomainRef,
                        point: time.option.point,
                        witness: time.witness,
                      },
              },
            },
          }),
          work,
          captured.assertCurrent,
        );
        return { actual, assertCurrent: captured.assertCurrent };
      });
      const host = selectedHost(selected.actual, abort, work);
      const current = await openCharacterGraphContext(projectId, request.mode, host, work);
      const result: CharacterGraphBootstrap = {
        status: 'available',
        projectId,
        context: current.context,
        options: {
          horizons: [{ ref: current.context.horizonRef, value: current.scope.context.h }],
          times: [{ ref: current.context.storyTimeRef, value: current.scope.context.t }],
          viewpoints: [{ ref: current.context.povRef, value: current.scope.context.pov }],
        },
      };
      await current.assertCurrent();
      selected.assertCurrent();
      return result;
    },
    async bootstrap(mode, { signal: abort }) {
      const work = new GraphWorkBudget(CHARACTER_GRAPH_LIMITS.maxWork, abort);
      await assertCurrent(work);
      abort.throwIfAborted();
      if (mode !== 'authored' && !options.resolveHistoricalHost) {
        return { status: 'unavailable', projectId, mode, reason: 'historical-selection-required' };
      }
      try {
        const host = await work.read(() => resolveHost(mode, abort, work));
        const current = await openCharacterGraphContext(projectId, mode, host, work);
        if (mode === 'authored' && projectId !== SHOWCASE_SANDBOX_PROJECT_ID) {
          const assertBasis = (pPath: string, pId: string, rawBasis: string) =>
            assertRelationIndexBasisCurrent(
              pPath,
              pId,
              relationIndexBasisSchema.parse(JSON.parse(rawBasis)),
            );
          const hasEdges = (current.graph?.edges.length ?? 0) > 0;
          try {
            if (checkRelationGraphNeedsReindex(projectPath, projectId, hasEdges, assertBasis)) {
              await underProjectLock(async () => {
                abort.throwIfAborted();
                if (checkRelationGraphNeedsReindex(projectPath, projectId, hasEdges, assertBasis)) {
                  reindexRelationGraph(current.graph, projectId, abort);
                }
              });
            }
          } catch (reindexError) {
            if (abort.aborted) throw reindexError;
            getLogger().warn(
              {
                err: reindexError instanceof Error ? reindexError.message : String(reindexError),
                projectId,
              },
              'character-graph: authored bootstrap relation index catch-up failed',
            );
          }
        }
        const { context: selected, scope } = current;
        const result: CharacterGraphBootstrap = {
          status: 'available',
          projectId,
          context: selected,
          options: {
            horizons: [{ ref: selected.horizonRef, value: scope.context.h }],
            times: [{ ref: selected.storyTimeRef, value: scope.context.t }],
            viewpoints: [{ ref: selected.povRef, value: scope.context.pov }],
          },
        };
        await current.assertCurrent();
        return result;
      } catch (error) {
        if (!(error instanceof CharacterGraphUnavailable)) throw error;
        await assertCurrent(work);
        abort.throwIfAborted();
        return { status: 'unavailable', projectId, mode, reason: error.reason };
      }
    },
    async readLayout({ signal: abort }) {
      const host = await resolveHost('authored', abort);
      check(host.validateReadContext, 'layout-read-owner-unavailable');
      await host.validateReadContext();
      const layout = readCharacterGraphLayout(
        readCharacterGraphLayoutState(projectId, resolveProjectWorkIdentity),
      );
      await host.validateReadContext();
      abort.throwIfAborted();
      return layout;
    },
    readCharacters: (scope, input) =>
      readCharacterGraphCharacters(
        {
          resolveHost: (id, read) => {
            check(id === projectId, 'choices-project-mismatch');
            return resolveHost(scope.mode, read.signal, read.work, read.context);
          },
          readActualTimes,
        },
        scope,
        input,
      ),
    async refreshOwner() {
      signal.throwIfAborted();
      capture.renewOwner?.();
      await assertCurrent();
    },
    async readRecovery() {
      signal.throwIfAborted();
      return withNativeReadonlyConnection(projectPath, () => {
        capture.assertCurrent();
        const state = registered();
        const items = withNativeReadonlySnapshot(projectPath, (tx) => {
          const rows = tx.allSync<{ record: string }>(
            `SELECT record FROM entries WHERE json_extract(record,'$.kind')='${CHARACTER_GRAPH_ACTION_KIND}'
            AND json_extract(record,'$.data.packet.registryId')=? AND json_extract(record,'$.data.event.kind')='command'
            AND json_type(record,'$.data.event.command.surface') IS NULL ORDER BY id LIMIT 257`,
            projectId,
          );
          check(rows.length <= 256, 'recovery-window-exhausted');
          const collected: Array<{
            request: Exclude<NativeGraphRequest, { surface: string }>;
            admitted: boolean;
          }> = [];
          for (const row of rows) {
            const parsed = entrySchema.parse(JSON.parse(row.record));
            const actual = readAction(
              tx,
              String(parsed.conversationId),
              parsed.data.packet.operationId,
              undefined,
              state,
            );
            check(actual.action.event.kind === 'command', 'recovery-original-mismatch');
            const request = actual.action.event.command;
            if ('surface' in request) continue;
            const admitted = Boolean(
              tx.getSync(
                `SELECT 1 FROM closure_pi_occurrences WHERE origin='native-operation-tool'
                AND tool_id=? AND json_extract(json_extract(authority_json,'$.revisions."closure.native-tool-producer"'),'$.params.operationId')=? LIMIT 1`,
                toolOf(request),
                request.operationId,
              ),
            );
            collected.push({ request, admitted });
          }
          return collected;
        });
        const recovery: {
          format: 'closure-character-graph-recovery';
          version: 1;
          operations: Array<GraphControllerRecovery['operations'][number]>;
          layouts: Array<GraphControllerRecovery['layouts'][number]>;
        } = { format: 'closure-character-graph-recovery', version: 1, operations: [], layouts: [] };
        for (const { request, admitted } of items) {
          const receipt = admitted
            ? readNativeCharacterGraphReceipt(
                owner,
                projectId,
                request.operationId,
                kindOf(request),
              )
            : { status: 'unknown' };
          if ('assetCardIds' in request) {
            check(
              'result' in receipt &&
                ['applied', 'rejected', 'conflict'].includes(receipt.result.status),
              'character-admission-reconcile-required',
            );
          } else if ('expectedLayoutRevision' in request) {
            recovery.layouts.push({
              request,
              outcome:
                'result' in receipt
                  ? layoutResultSchema.parse(receipt.result)
                  : {
                      status: 'unknown',
                      projectId,
                      operationId: request.operationId,
                      message: 'Admitted native layout has no settled receipt',
                    },
            });
          } else {
            recovery.operations.push({
              request,
              outcome:
                'result' in receipt
                  ? writeResultSchema.parse(receipt.result)
                  : {
                      status: 'unknown',
                      projectId,
                      operationId: request.operationId,
                      message: 'Admitted native command has no settled receipt',
                    },
            });
          }
        }
        return recovery;
      });
    },
  };
}
registerPiDurableHostPorts({
  characterGraph: { installCharacterGraphNativeHost: installCharacterGraphNativeHost as never },
});
