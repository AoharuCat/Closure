import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { AtlasProjectStorage } from '@closure/creative-domains/atlas/projectStorage';
import { registry, projectToolSpecForNative } from '@closure/desktop-agent';
import {
  type AtlasSyncProposeParams,
  type AtlasSyncProposalSelection,
  type PiNativeLiveToolOccurrence,
  type PiNativeToolCall,
  type TextGenerationResponse,
  type AtlasSyncRawReview,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import { makeAtlasCommand, type SpatialObject } from '@closure/shared-contracts/atlas';
import { publishedOriginal, mapInput } from './atlasSyncReview.fixture';
import { listAtlasStoryEvents } from '../main/atlas/storyAuthoring';
import { readAtlasBindingCatalog } from '../main/atlas/bindingTargets';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../main/runtime/piDurable/nativeOrdinarySource';
import { atlasSyncBytesHash } from '../main/atlas/syncReview';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import type { AtlasNativeDelivery } from '../main/atlas/nativeActions';

const cases = [
  'safe-undo',
  'sole-exit',
  'author-lock',
  'missing-parent',
  'forged-parent',
  'incomplete-physical',
  'non-natural',
  'unsupported-carrier',
  'changed-prompt',
  'changed-role',
  'parent-after-review',
  'stale-source',
  'stale-map',
  'changed-params',
  'source-final-dispatch',
  'map-final-dispatch',
  'params-final-dispatch',
  'parent-final-dispatch',
  'cancel-final-dispatch',
  'unknown-reconcile',
] as const;
type Case = (typeof cases)[number];
const selected = process.env.ATLAS_SYNC_CASE;
if (selected !== undefined && !cases.some((c) => c === selected))
  throw new Error('atlas-sync-test-case-invalid');
const answer = (
  text: string,
  toolCalls?: TextGenerationResponse['toolCalls'],
): TextGenerationResponse => ({
  model: 'bounded',
  text,
  finishReason: toolCalls?.length ? 'tool_use' : 'stop',
  usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
  ...(toolCalls ? { toolCalls } : {}),
});
const callAnswer = (id: string, name: string, args: unknown) =>
  answer('', [{ id, name, arguments: JSON.stringify(args) }]);
function wireText(content: unknown): string {
  if (typeof content === 'string') return content;
  return Array.isArray(content)
    ? content
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('')
    : '';
}
function reviewInput(body: Record<string, unknown>) {
  const messages = body.messages as { role: string; content: unknown }[];
  for (const message of messages) {
    const text = wireText(message.content),
      index = text.indexOf('{"kind":"atlas-sync-review-input"');
    if (index >= 0)
      return JSON.parse(text.slice(index).trim()) as {
        proposal: {
          commandSha256: string;
          basisSha256: string;
          targets: { collection: 'objects'; id: string }[];
        };
        coverage: {
          coverageSha256: string;
          members: { chapterId: string; fileSha256: string; relativePath: string }[];
        };
      };
  }
  return undefined;
}
async function setup(kind: Case) {
  const f = await publishedOriginal(
    true,
    false,
    false,
    kind === 'sole-exit',
    kind === 'unsupported-carrier',
  );
  const native = await f.installAtlas(),
    signal = new AbortController().signal,
    base = mapInput(f.projectId),
    empty = await native.read();
  const { locationId: _locationId, ...objectBase } = base.objects.castle;
  const stairs: SpatialObject = {
    ...objectBase,
    objectId: 'stairs',
    title: 'Author stairs',
    kind: 'stairs',
    parentObjectId: 'castle',
  };
  const initial = makeAtlasCommand(
    empty,
    {
      projectId: f.projectId,
      operationId: 'sync-base',
      actor: { id: native.actorId, kind: 'author' },
    },
    [
      { collection: 'domains', id: 'd', op: 'put', value: base.domains.d },
      { collection: 'objects', id: 'castle', op: 'put', value: base.objects.castle },
      { collection: 'objects', id: 'stairs', op: 'put', value: stairs },
    ],
  );
  expect(await native.execute({ kind: 'edit', command: initial })).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' } },
  });
  const original = await native.openAuthoredRead(),
    catalog = await readAtlasBindingCatalog(original, signal);
  const location = catalog.items.find((m) => m.kind === 'location' && m.id === 'canonical-castle');
  if (!location) throw new Error('TEST actual location catalog member required');
  const events = await listAtlasStoryEvents({
    installation: native,
    readAcceptedPublication: f.host.readAtlasSourceUpdatePublication.bind(f.host),
    signal,
    targets: [
      {
        collection: 'objects',
        id: 'castle',
        version: original.workspace.objects.castle.version,
        locationObjectId: 'castle',
        locationId: location.id,
        locationRef: location.ref,
      },
    ],
    horizon: { kind: 'whole-book-author-plan' },
    limit: 32,
  });
  const event = events.items.find(
    (e) => e.selection.point === '3' && e.patch.subjectId === 'existing-location-castle',
  );
  if (!event) throw new Error('TEST actual accepted event required');
  const params: AtlasSyncProposeParams = {
    selection: {
      event: event.selection.event,
      ordinalDomainRef: event.selection.ordinalDomainRef,
      point: event.selection.point,
      expectedSource: event.selection.expectedSource,
      locationObjectId: 'castle',
      locationId: 'canonical-castle',
    },
    edit: {
      intent: 'design_revision',
      baseRevision: original.workspace.revision,
      preconditions: [{ collection: 'objects', id: 'backdoor', version: null }],
      deltas: [
        {
          collection: 'objects',
          id: 'backdoor',
          op: 'put',
          value: {
            ...base.objects.castle,
            objectId: 'backdoor',
            parentObjectId: 'castle',
            title: 'Back door',
            kind: 'door',
          },
        },
      ],
    },
  };
  if (kind === 'author-lock') {
    const locked = makeAtlasCommand(
      original.workspace,
      {
        projectId: f.projectId,
        operationId: 'author-lock-before-proposal',
        actor: { id: native.actorId, kind: 'author' },
      },
      [
        {
          collection: 'objects',
          id: 'castle',
          op: 'put',
          value: {
            ...original.workspace.objects.castle,
            locks: [{ ownerId: native.actorId, reason: 'Author locked this location.' }],
          },
        },
      ],
    );
    expect(await native.execute({ kind: 'edit', command: locked })).toMatchObject({
      status: 'settled',
      delivery: { receipt: { status: 'applied' } },
    });
    params.edit.baseRevision = (await native.read()).revision;
  }
  return {
    ...f,
    native,
    params,
    signal,
    initial: original.workspace,
    bytes: () => readFileSync(path.join(f.projectPath, 'maps/atlas.json'), 'utf8'),
    chapterBytes: () =>
      ['a', 'b'].map((id) =>
        readFileSync(path.join(f.projectPath, `chapters/chapter-${id}.md`), 'utf8'),
      ),
  };
}
type Fixture = Awaited<ReturnType<typeof setup>>;
function syncActions(f: Fixture) {
  return withNativeReadonlySnapshot(f.projectPath, (tx) =>
    tx.allSync<{
      record: string;
      status: string | null;
      evidence_json: string | null;
    }>(`SELECT e.record,o.status,o.evidence_json FROM entries e
    LEFT JOIN closure_pi_occurrences o ON o.occurrence_key=('atlas:'||json_extract(e.record,'$.conversationId')||':'||json_extract(e.record,'$.data.packet.operationId')||':leaf')
    WHERE json_extract(e.record,'$.kind')='closure.atlas-action' AND json_extract(e.record,'$.data.event.sync.kind')='native-atlas-sync-parent' ORDER BY e.id`),
  );
}
async function pipeline(f: Fixture, kind: Case) {
  const session = f.runtime.createSession({
    agentName: 'leader',
    projectPath: f.projectPath,
    mode: 'discussion',
  });
  const operation = {
    projectPath: f.projectPath,
    sessionId: session.id,
    originalRequestId: 'sync-original',
  };
  const tools = [
    'ask_author',
    'chapter_read',
    'atlas_sync_propose',
    'atlas_sync_review',
    'atlas_sync_apply',
  ].map((id) => {
    const tool = registry.get(id);
    if (!tool) throw new Error('TEST actual local tool missing: ' + id);
    return projectToolSpecForNative(tool);
  });
  const rootAbort = new AbortController(),
    observations: {
      name: string;
      output: string;
      error?: string;
      errorStack?: string;
      elapsedMs?: number;
    }[] = [];
  let proposed: AtlasSyncProposalSelection | undefined,
    reviewOccurrence: PiNativeLiveToolOccurrence | undefined;
  let rootStep = 0,
    childStep = 0,
    outcome: AtlasNativeDelivery | undefined,
    unknownRaw: string | undefined;
  let readSpy: ReturnType<typeof vi.spyOn> | undefined,
    observedDispatch = false,
    corruptedInstalled = false;
  let parentRevocation: Promise<unknown> | undefined, terminalError: unknown;
  const choices = [
    {
      episodeId: 'episode-a',
      selection: {
        version: 1 as const,
        hBoundary: 'whole-book-author-plan' as const,
        pov: 'author' as const,
      },
    },
  ];
  const ask = {
    question: 'Allow this bounded Atlas synchronization?',
    readContextChoices: choices,
  };
  f.respond((body) => {
    const input = reviewInput(body);
    if (input) {
      if (childStep++ === 0)
        return answer(
          '',
          input.coverage.members
            .filter((m) => kind !== 'incomplete-physical' || m.chapterId === 'chapter-a')
            .map((member, index) => ({
              id: `whole-${index}`,
              name: 'read_chapters',
              arguments: JSON.stringify({ mode: 'full_text', chapterId: member.chapterId }),
            })),
        );
      const impacted = kind === 'sole-exit';
      const bytes = readFileSync(path.join(f.projectPath, 'chapters/chapter-a.md')),
        quote = Buffer.from('The castle has only one exit, the front door.');
      const start = bytes.indexOf(quote);
      const findings: AtlasSyncRawReview['findings'] = impacted
        ? [
            {
              code: 'old-plot-conflict',
              target: {
                collection: input.proposal.targets[0].collection,
                id: input.proposal.targets[0].id,
              },
              message: 'The proposed back door contradicts the old sole-exit scene.',
              anchors: [
                {
                  chapterId: 'chapter-a',
                  sourceSha256: atlasSyncBytesHash(bytes),
                  startByte: start,
                  endByte: start + quote.length,
                  quoteSha256: atlasSyncBytesHash(quote),
                },
              ],
            },
          ]
        : [];
      const raw: AtlasSyncRawReview = {
        version: 1,
        commandSha256: input.proposal.commandSha256,
        basisSha256: input.proposal.basisSha256,
        coverageSha256: input.coverage.coverageSha256,
        verdict: impacted ? 'impact' : 'no-impact',
        degraded: false,
        reviewed: input.coverage.members.map((m) => ({
          chapterId: m.chapterId,
          sourceSha256: m.fileSha256,
          verdict: impacted && m.chapterId === 'chapter-a' ? 'impact' : 'no-impact',
        })),
        findings,
        summary: impacted
          ? 'Withheld: old prose conflict.'
          : 'No old plot impact in the actual supplied whole chapters.',
      };
      return kind === 'non-natural'
        ? { ...answer(JSON.stringify(raw)), finishReason: 'length' }
        : answer(JSON.stringify(raw));
    }
    switch (rootStep++) {
      case 0:
        return callAnswer('ask', 'ask_author', ask);
      case 1:
        return callAnswer('propose', 'atlas_sync_propose', f.params);
      case 2:
        if (!proposed) return answer('Proposal unavailable.');
        return callAnswer('review', 'atlas_sync_review', {
          proposal:
            kind === 'forged-parent'
              ? { ...proposed, operation: { ...proposed.operation, sessionId: 'forged-parent' } }
              : proposed,
        });
      case 3:
        if (!proposed || !reviewOccurrence) return answer('Review unavailable.');
        return callAnswer('apply', 'atlas_sync_apply', {
          proposal:
            kind === 'changed-params' ? { ...proposed, commandSha256: '0'.repeat(64) } : proposed,
          review: reviewOccurrence,
        });
      default:
        return answer('Controlled provider consumed the real retained outputs.');
    }
  });
  const reviewRoleToolIds = new Set<string>([
    'chapter_read',
    ...UNIFIED_RETRIEVAL_TOOL_IDS,
    'atlas_capabilities',
    'atlas_read',
    'atlas_scene_readback',
    'atlas_route',
    'atlas_check',
  ]);
  const reviewRoleTools = registry
    .all()
    .filter((t) => reviewRoleToolIds.has(t.id))
    .map(projectToolSpecForNative);
  const capture = captureNativeAuthorOperation(
    {
      projectPath: f.projectPath,
      permissionMode: 'discussion',
      tools,
      roleToolCandidates: { 'atlas-sync-review-agent': reviewRoleTools },
    },
    f.runPlan,
    f.store.resolve,
  );
  if (!capture) throw new Error('TEST actual Atlas S0 configured capture required');
  captureNativeOrdinarySource(capture, f.projectPath);
  const terminal = await f.host.ports
    .runNativeTurn(
      {
        ...operation,
        requestId: operation.originalRequestId,
        userContent:
          'Review a source-qualified local Atlas addition, then apply only if safe and approved.',
        modelRef: { keyId: 'owned', modelId: 'bounded' },
        permissionMode: 'discussion',
        tools,
        operationCapture: capture,
        runPlan: f.runPlan,
        maxRounds: 8,
        abort: rootAbort.signal,
        onEvent() {},
      },
      async (call: PiNativeToolCall) => {
        const occurrence: PiNativeLiveToolOccurrence = {
          kind: 'live-tool',
          sourceMessageId: call.sourceMessageId,
          callIndex: call.callIndex,
          callId: call.callId,
          toolName: call.toolName,
        };
        if (call.toolName === 'ask_author') {
          const question = await f.host.ports.publishNativeReadContextQuestion!({
            operation,
            toolOccurrence: occurrence,
            params: call.args,
            choices,
            questionId: 'sync-author-read',
          });
          const authorAnswer = {
            kind: 'candidate' as const,
            index: 0,
            text: question.candidates[0].headline,
          };
          await f.host.ports.answerNativeReadContextQuestion!({
            projectPath: f.projectPath,
            sessionId: session.id,
            ref: question.ref,
            answer: authorAnswer,
          });
          const current = await f.host.ports.readNativeWorkbench!({
            projectPath: f.projectPath,
            sessionId: session.id,
          });
          if (!current) throw new Error('TEST real workbench required');
          const scope = {
            taskId: operation.originalRequestId,
            goal: 'Only this reviewed Atlas addition',
            targets: [{ domain: 'file' as const, id: 'maps/atlas.json' }],
            toolIds: ['atlas_sync_apply'],
            termination: { kind: 'task' as const, taskId: operation.originalRequestId },
          };
          const requested = await f.host.ports.requestNativeWorkbenchExecution!({
            projectPath: f.projectPath,
            sessionId: session.id,
            id: 'sync-author-request',
            text: 'Review exact map synchronization.',
            scope,
            expectedRevision: current.revision,
          });
          await f.host.ports.answerNativeWorkbenchExecution!({
            projectPath: f.projectPath,
            sessionId: session.id,
            id: 'sync-author-answer',
            questionId: 'sync-author-request',
            text: 'Allow this bounded map synchronization.',
            allow: true,
            scope,
            expectedRevision: requested.revision,
          });
          return {
            output: 'Actual author read and execution answers committed.',
            metadata: { authorAnswer },
          };
        }
        if (call.toolName === 'atlas_sync_review') reviewOccurrence = occurrence;
        if (call.toolName === 'atlas_sync_apply') {
          if (kind === 'changed-prompt' || kind === 'changed-role') {
            // Corrupt a real retained binding only as a negative input. Do not
            // synthesize an answer, native read, physical request or receipt.
            const reviewed = observations.find((o) => o.name === 'atlas_sync_review');
            if (!reviewed)
              throw new Error('TEST actual retained review required before corruption');
            const child = JSON.parse(reviewed.output).child as {
              conversationId: string;
              requestId: string;
            };
            const selected =
              kind === 'changed-prompt'
                ? child
                : {
                    conversationId: withNativeReadonlySnapshot(
                      f.projectPath,
                      (tx) =>
                        tx.getSync<{ conversation_id: string }>(
                          'SELECT conversation_id FROM closure_pi_session_map WHERE business_id=?',
                          session.id,
                        )!.conversation_id,
                    ),
                    requestId: operation.originalRequestId,
                  };
            const file = withNativeReadonlySnapshot(f.projectPath, (_tx, storage) => storage.file),
              db = new Database(file, { fileMustExist: true });
            try {
              const row = db
                .prepare(
                  'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                )
                .get(selected.conversationId, selected.requestId) as { binding_json: string };
              const binding = JSON.parse(row.binding_json);
              if (kind === 'changed-prompt') {
                const recipe = JSON.parse(
                  binding.authority.revisions['closure.atlas-sync-review-recipe'],
                );
                recipe.systemSha256 = '0'.repeat(64);
                binding.authority.revisions['closure.atlas-sync-review-recipe'] =
                  JSON.stringify(recipe);
              } else {
                const snapshot = JSON.parse(binding.authority.revisions['closure.operation']);
                delete snapshot.roles['atlas-sync-review-agent'];
                binding.authority.revisions['closure.operation'] = JSON.stringify(snapshot);
              }
              expect(
                db
                  .prepare(
                    'UPDATE closure_pi_bindings SET binding_json=? WHERE conversation_id=? AND request_id=?',
                  )
                  .run(JSON.stringify(binding), selected.conversationId, selected.requestId)
                  .changes,
              ).toBe(1);
            } finally {
              db.close();
            }
          }
          if (kind === 'parent-after-review') {
            const state = await f.host.ports.readNativeWorkbench!({
              projectPath: f.projectPath,
              sessionId: session.id,
            });
            if (!state) throw new Error('TEST actual parent authority required');
            await f.host.ports.revokeNativeWorkbenchExecution!({
              projectPath: f.projectPath,
              sessionId: session.id,
              expectedRevision: state.revision,
            });
          }
          if (kind === 'stale-source')
            writeFileSync(
              path.join(f.projectPath, 'chapters/chapter-a.md'),
              'Actual source changed after the retained semantic review.',
            );
          if (kind === 'stale-map') {
            const current = await f.native.read(),
              castle = current.objects.castle;
            const command = makeAtlasCommand(
              current,
              {
                projectId: f.projectId,
                operationId: 'author-intervened',
                actor: { id: f.native.actorId, kind: 'author' },
              },
              [
                {
                  collection: 'objects',
                  id: 'castle',
                  op: 'put',
                  value: { ...castle, title: 'Author changed the map cut' },
                },
              ],
            );
            expect(await f.native.execute({ kind: 'edit', command })).toMatchObject({
              status: 'settled',
              delivery: { receipt: { status: 'applied' } },
            });
          }
          if (kind === 'unknown-reconcile' || kind.endsWith('-final-dispatch')) {
            const originalReadRaw = AtlasProjectStorage.prototype.readRaw;
            readSpy = vi
              .spyOn(AtlasProjectStorage.prototype, 'readRaw')
              .mockImplementation(async function (
                this: AtlasProjectStorage,
                ...args: Parameters<AtlasProjectStorage['readRaw']>
              ) {
                if (kind === 'unknown-reconcile' && !corruptedInstalled) {
                  const actual = f.bytes();
                  if (actual.includes('backdoor')) {
                    unknownRaw = actual;
                    corruptedInstalled = true;
                    writeFileSync(path.join(f.projectPath, 'maps/atlas.json'), actual + '\n');
                  }
                }
                if (
                  kind.endsWith('-final-dispatch') &&
                  !observedDispatch &&
                  syncActions(f).some((row) => row.status === 'dispatching')
                ) {
                  observedDispatch = true;
                  if (kind === 'cancel-final-dispatch')
                    rootAbort.abort(new Error('TEST actual cancellation after native dispatch'));
                  if (kind === 'source-final-dispatch')
                    writeFileSync(
                      path.join(f.projectPath, 'chapters/chapter-b.md'),
                      'Actual chapter changed at native dispatch.',
                    );
                  if (kind === 'map-final-dispatch')
                    writeFileSync(path.join(f.projectPath, 'maps/atlas.json'), f.bytes() + '\n');
                  if (kind === 'params-final-dispatch') {
                    const file = withNativeReadonlySnapshot(
                        f.projectPath,
                        (_tx, storage) => storage.file,
                      ),
                      db = new Database(file, { fileMustExist: true });
                    try {
                      const row = db
                        .prepare(
                          "SELECT id,record FROM tasks WHERE json_extract(record,'$.kind')='pi.tool' AND json_extract(record,'$.input.assistant')=? AND json_extract(record,'$.input.callId')=?",
                        )
                        .get(Number(occurrence.sourceMessageId.slice(3)), occurrence.callId) as {
                        id: number;
                        record: string;
                      };
                      const task = JSON.parse(row.record);
                      task.state.checkpoint.arguments.proposal.commandSha256 = '0'.repeat(64);
                      expect(
                        db
                          .prepare('UPDATE tasks SET record=? WHERE id=?')
                          .run(JSON.stringify(task), row.id).changes,
                      ).toBe(1);
                    } finally {
                      db.close();
                    }
                  }
                  if (kind === 'parent-final-dispatch') {
                    parentRevocation = (async () => {
                      const state = await f.host.ports.readNativeWorkbench!({
                        projectPath: f.projectPath,
                        sessionId: session.id,
                      });
                      if (!state)
                        throw new Error('TEST actual parent authority required at dispatch');
                      return f.host.ports.revokeNativeWorkbenchExecution!({
                        projectPath: f.projectPath,
                        sessionId: session.id,
                        expectedRevision: state.revision,
                      });
                    })();
                    await parentRevocation;
                  }
                }
                return originalReadRaw.apply(this, args);
              });
          }
        }
        const toolStarted = performance.now();
        try {
          const tool = registry.get(call.toolName);
          if (!tool) throw new Error('TEST production tool required');
          const result = await tool.execute(tool.parameters.parse(call.args), {
            projectPath: f.projectPath,
            sessionId: session.id,
            abort: rootAbort.signal,
            nativeTurnReference: {
              sessionId: session.id,
              originalRequestId: operation.originalRequestId,
              toolOccurrence: occurrence,
            },
            skillExecutor: f.runtime,
          });
          observations.push({ name: call.toolName, output: result.output });
          const parsed = JSON.parse(result.output);
          if (call.toolName === 'atlas_sync_propose') proposed = parsed.selection;
          if (call.toolName === 'atlas_sync_apply') outcome = parsed;
          return result;
        } catch (error) {
          observations.push({
            name: call.toolName,
            output: '',
            error: error instanceof Error ? error.message : String(error),
            errorStack: error instanceof Error ? error.stack : undefined,
            elapsedMs: performance.now() - toolStarted,
          });
          throw error;
        }
      },
    )
    .catch((error) => {
      if (kind !== 'cancel-final-dispatch' || !observedDispatch || !rootAbort.signal.aborted)
        throw error;
      terminalError = error;
      return undefined;
    })
    .finally(async () => {
      readSpy?.mockRestore();
      await parentRevocation;
    });
  return {
    operation,
    terminal,
    terminalError,
    observations,
    proposed,
    outcome,
    unknownRaw,
    observedDispatch,
    corruptedInstalled,
  };
}

describe('Atlas safe sync native', () => {
  for (const kind of cases)
    if (!selected || selected === kind)
      it(kind, async () => {
        const started = performance.now();
        console.info(
          'atlas-sync-boundary',
          JSON.stringify({ kind, boundary: 'setup', state: 'before', elapsedMs: 0 }),
        );
        const f = await setup(kind),
          chapters = f.chapterBytes(),
          before = f.bytes();
        console.info(
          'atlas-sync-boundary',
          JSON.stringify({
            kind,
            boundary: 'setup',
            state: 'after',
            elapsedMs: performance.now() - started,
            physicalCalls: f.physicalBodies.length,
          }),
        );
        if (kind === 'missing-parent') {
          const signal = new AbortController().signal;
          await expect(
            f.host.ports.prepareNativeAtlasSyncReviewChild({
              operation: {
                projectPath: f.projectPath,
                sessionId: 'absent',
                originalRequestId: 'absent',
              },
              toolOccurrence: {
                kind: 'live-tool',
                sourceMessageId: 'pi@1',
                callId: 'missing',
                callIndex: 0,
                toolName: 'atlas_sync_review',
              },
              selection: {
                operation: {
                  projectPath: f.projectPath,
                  sessionId: 'absent',
                  originalRequestId: 'absent',
                },
                occurrence: {
                  kind: 'live-tool',
                  sourceMessageId: 'pi@1',
                  callId: 'missing',
                  callIndex: 0,
                  toolName: 'atlas_sync_propose',
                },
                commandSha256: '0'.repeat(64),
                basisSha256: '0'.repeat(64),
              },
              childSessionId: 'not-dispatched',
              childRequestId: 'not-dispatched',
              signal,
            }),
          ).rejects.toThrow('native-original-request');
          expect(syncActions(f)).toEqual([]);
          expect(f.bytes()).toBe(before);
          expect(f.chapterBytes()).toEqual(chapters);
          return;
        }
        const result = await pipeline(f, kind);
        console.info(
          'atlas-sync-boundary',
          JSON.stringify({
            kind,
            boundary: 'native-parent',
            elapsedMs: performance.now() - started,
            terminal: result.terminal,
            physicalCalls: f.physicalBodies.length,
            actions: syncActions(f),
            observations: result.observations,
          }),
        );
        expect(f.providerCalls()).toBe(10);
        expect(f.physicalBodies.length).toBeLessThanOrEqual(22);
        if (kind !== 'cancel-final-dispatch')
          expect(
            result.observations
              .filter((o) => o.error)
              .map((o) =>
                o.error!.replace(
                  /revision closure\.operation \{[\s\S]*$/,
                  'revision closure.operation <snapshot>',
                ),
              )
              .join(';'),
          ).not.toMatch(
            /budget|timeout|deadline|aborted|TEST |not a function|Cannot read|ReferenceError/i,
          );
        if (kind === 'safe-undo') {
          expect(result.outcome).toMatchObject({
            status: 'settled',
            delivery: { receipt: { status: 'applied' } },
          });
          const now = await f.native.read();
          expect(now.objects.backdoor).toBeDefined();
          expect(now.objects.stairs).toEqual(f.initial.objects.stairs);
          const operationId =
            result.outcome?.status === 'settled' ? result.outcome.delivery.receipt.operationId : '';
          expect(
            await f.native.execute({
              kind: 'undo',
              targetOperationId: operationId,
              identity: {
                projectId: f.projectId,
                operationId: 'actual-native-sync-undo',
                baseRevision: now.revision,
                actor: { id: f.native.actorId, kind: 'author' },
              },
            }),
          ).toMatchObject({ status: 'settled', delivery: { receipt: { status: 'applied' } } });
          expect((await f.native.read()).objects.backdoor).toBeUndefined();
          expect(f.chapterBytes()).toEqual(chapters);
          expect(syncActions(f).filter((row) => row.status === 'confirmed')).toHaveLength(1);
          const physical = withNativeReadonlySnapshot(f.projectPath, (tx) =>
            tx.allSync<{ outcome_json: string }>(
              `SELECT outcome_json FROM closure_pi_attempts WHERE json_extract(outcome_json,'$.atlasSyncPhysicalInput.proposalVisible')=1`,
            ),
          );
          expect(physical.length).toBeGreaterThan(0);
          expect(
            physical.some(
              (row) => JSON.parse(row.outcome_json).atlasSyncPhysicalInput.members.length === 2,
            ),
          ).toBe(true);
        } else if (kind === 'unknown-reconcile') {
          expect(
            result.corruptedInstalled,
            'Actual filesystem interference must occur; no mocked write failure counts.',
          ).toBe(true);
          expect(result.outcome?.status).toBe('unknown');
          expect(result.unknownRaw).toBeTypeOf('string');
          const operationId =
            result.outcome?.status === 'unknown' ? result.outcome.operationId : '';
          expect((await f.native.reconcile(operationId)).status).toBe('unknown');
          writeFileSync(path.join(f.projectPath, 'maps/atlas.json'), result.unknownRaw!);
          expect(await f.native.reconcile(operationId)).toMatchObject({
            status: 'settled',
            delivery: { receipt: { status: 'applied' } },
          });
          expect(syncActions(f)).toHaveLength(1);
          expect(f.chapterBytes()).toEqual(chapters);
        } else {
          expect((await f.native.read()).objects.backdoor).toBeUndefined();
          expect(syncActions(f).filter((row) => row.status === 'confirmed')).toEqual([]);
          const proposed = result.observations.find((o) => o.name === 'atlas_sync_propose');
          const reviewed = result.observations.find((o) => o.name === 'atlas_sync_review');
          const applied = result.observations.find((o) => o.name === 'atlas_sync_apply');
          if (kind === 'author-lock') expect(proposed?.error).toContain('author-lock');
          else {
            expect(proposed?.error).toBeUndefined();
            expect(JSON.parse(proposed!.output).kind).toBe('atlas-sync-proposed');
            if (kind === 'forged-parent') expect(reviewed?.error).toContain('same-parent-required');
            else {
              expect(reviewed?.error).toBeUndefined();
              const expected =
                kind === 'sole-exit'
                  ? 'impact'
                  : ['incomplete-physical', 'non-natural', 'unsupported-carrier'].includes(kind)
                    ? 'unknown'
                    : 'qualified-no-impact';
              expect(JSON.parse(reviewed!.output).review.status).toBe(expected);
              // A failed native parent, fixture identity error or deadline is never
              // evidence that the requested apply guard ran.
              expect(applied, 'The actual apply occurrence must reach its guard.').toBeDefined();
              if (applied?.error) expect(applied.error).toMatch(/atlas-|native-|workbench-/);
              else {
                const actual = JSON.parse(applied!.output) as AtlasNativeDelivery;
                expect(
                  actual.status === 'unknown' ||
                    (actual.status === 'settled' && actual.delivery.receipt.status !== 'applied'),
                ).toBe(true);
              }
            }
          }
          if (kind.endsWith('-final-dispatch'))
            expect(
              result.observedDispatch,
              'Actual dispatch must precede the changed source, map, params, authority or cancellation.',
            ).toBe(true);
          if (kind === 'sole-exit')
            expect(
              result.observations.find((o) => o.name === 'atlas_sync_review')?.output,
            ).toContain('"status":"impact"');
          if (kind === 'incomplete-physical' || kind === 'unsupported-carrier')
            expect(
              result.observations.find((o) => o.name === 'atlas_sync_review')?.output,
            ).toContain('"status":"unknown"');
          if (kind !== 'stale-source' && kind !== 'source-final-dispatch')
            expect(f.chapterBytes()).toEqual(chapters);
        }
      }, 240_000);
});
