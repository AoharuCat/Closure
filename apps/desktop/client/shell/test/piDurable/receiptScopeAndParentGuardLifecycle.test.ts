import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import '../../main/ipc/modelGatewayIpc';
import { SHELL_EFFECT_EVIDENCE_ADAPTER } from '@closure/desktop-agent';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type { PiNativeOperationRef } from '@closure/shared-contracts';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { revokePath } from '@closure/shell-core/core/pathGuard';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import {
  createNativeChapterSourceValidator,
  nativeChapterCandidateMutation,
  nativeChapterCreativeMutations,
  readNativeChapterProjectDocumentWithSha,
} from '../../main/runtime/nativeChapterSourceReceipt';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { currentNativeToolOccurrence } from '../../main/runtime/piDurable/nativeOperationTool';
import {
  captureNativeOrdinarySource,
  captureNativeSourceBasis,
} from '../../main/runtime/piDurable/nativeOrdinarySource';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { createChapterResumabilityTempProject } from './chapterCheckpointResumabilityFixture';
import { finiteHttpModelResolver } from './finiteModelResolver';
import { rmBestEffort } from './piDurableFixture';

const tempProjects: string[] = [];
const hostClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  _setModelConfigDirForTest(null);
  while (hostClosers.length > 0) await hostClosers.pop()!();
  for (const dir of tempProjects.splice(0)) {
    revokePath(dir);
    rmBestEffort(dir);
  }
});

describe('receiptScope isolation & pre-effect parent source validator rollback', () => {
  it('isolates child anchor receiptScope from prior same-turn sync_chapter_state and rolls back pre-effect parent source validator', async () => {
    const projectPath = createChapterResumabilityTempProject(
      tempProjects,
      'chapter-receipt-scope-p0-1-',
    );
    const cfgDir = join(projectPath, '.model-cfg');
    mkdirSync(join(cfgDir, 'keys'), { recursive: true });
    writeFileSync(
      join(cfgDir, 'keys', 'k.yaml'),
      'id: k\nname: k\nprotocol: openai-compatible\nlocalService: true\nbaseUrl: http://127.0.0.1:11434/v1\nmodels.0.id: m\nmodels.0.alias: m\nmodels.0.capability: text\nmodels.0.enabled: true\n',
      'utf8',
    );
    _setModelConfigDirForTest(cfgDir);

    const doc = createEmptyProjectDocument('Receipt Scope P0-1');
    doc.meta.id = 'work-p0-1';
    Object.assign(doc, {
      promise_registry: { promises: [], beats: [], version: 0 },
      arc_registry: { arcs: [], version: 0 },
      field_metadata: {
        promise_registry: { version: 0, source: 'sync', locked: false },
        arc_registry: { version: 0, source: 'sync', locked: false },
      },
      novel: {
        chapters: [
          {
            id: 'ch1',
            title: 'Ch1',
            sort_order: 0,
            episodeRefs: ['ep1'],
            sections: [{ id: 'ch1-sec', sort_order: 0, content_file: 'chapters/ch1.md' }],
          },
        ],
        story_decisions: [],
      },
    });
    mkdirSync(join(projectPath, 'chapters'), { recursive: true });
    writeFileSync(join(projectPath, 'chapters', 'ch1.md'), '# Ch1\n\nOpening.', 'utf8');
    saveProject(projectPath, doc);

    let parentRound = 0;
    const usage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 };
    const models = createGatewayModels({
      gatewayDispatch: async (call) => {
        const isChildRole = call.payload.request.messages.some(
          (m) => typeof m.content === 'string' && m.content.includes('Bind child anchor'),
        );
        if (isChildRole) {
          return { model: 'm', finishReason: 'stop', text: 'child-bound', usage };
        }
        parentRound++;
        if (parentRound === 1) {
          return {
            model: 'm',
            finishReason: 'tool_use',
            text: '',
            usage,
            toolCalls: [
              {
                id: 'call-sync-1',
                name: 'sync_chapter_state',
                arguments: JSON.stringify({ chapterId: 'ch1' }),
              },
            ],
          };
        }
        if (parentRound === 2) {
          return {
            model: 'm',
            finishReason: 'tool_use',
            text: '',
            usage,
            toolCalls: [
              {
                id: 'call-write-2',
                name: 'write_chapter',
                arguments: JSON.stringify({ episodeId: 'ep2', chapterId: 'ch2' }),
              },
            ],
          };
        }
        return {
          model: 'm',
          finishReason: 'stop',
          text: 'Parent turn completed cleanly.',
          usage,
        };
      },
    });
    models.setModelHardLimits('k', 'm', {
      version: 1,
      provenance: 'test-p0-1',
      contextWindow: 16384,
      maxOutputTokens: 2048,
    });
    const host = await openClosureDialogueHost({
      projectPath,
      gateway: models,
      resolveExternalModel: finiteHttpModelResolver([{ keyId: 'k', modelId: 'm' }]),
      qualifyExternalTurn: async () => undefined,
    });
    hostClosers.push(() => host.close());

    const syncToolSpec = {
      id: 'sync_chapter_state',
      description: 'Sync state',
      parametersJson: { type: 'object' },
    };
    const writeToolSpec = {
      id: 'write_chapter',
      description: 'Write chapter',
      parametersJson: { type: 'object' },
    };
    const acceptToolSpec = {
      id: 'accept_chapter_candidate',
      description: 'Accept chapter',
      parametersJson: { type: 'object' },
    };
    const opCapture = captureNativeOperation(
      {
        projectPath,
        runPlan: { planId: 'p0-1-plan' },
        roles: {
          dispatch: {
            slot: 'dispatch',
            explicitModelRef: { keyId: 'k', modelId: 'm' },
            toolCandidates: [syncToolSpec, writeToolSpec],
            permissionMode: 'discussion',
            maxRounds: 8,
          },
          'plan-review': {
            slot: 'plan-review',
            explicitModelRef: { keyId: 'k', modelId: 'm' },
            toolCandidates: [],
            permissionMode: 'discussion',
            maxRounds: 8,
          },
          'chain-mutation': {
            slot: 'dispatch',
            explicitModelRef: { keyId: 'k', modelId: 'm' },
            toolCandidates: [syncToolSpec, acceptToolSpec],
            permissionMode: 'discussion',
            maxRounds: 8,
          },
        },
      },
      () => ({ ceilingTokens: 500_000 }),
    );
    captureNativeOrdinarySource(opCapture, projectPath);
    const parentBasis = captureNativeSourceBasis(projectPath);
    const parentOp: PiNativeOperationRef = {
      projectPath,
      sessionId: 'leader-p0-1',
      originalRequestId: 'req-p0-1',
    };
    const parentValidator = await createNativeChapterSourceValidator({
      projectPath,
      basis: parentBasis,
      readReceipts: (req) => host.ports.readNativeOperationSourceReceipts!(req),
    });
    parentValidator.bindOperation(parentOp);

    let failedChildValidateCalls = 0;
    let boundAnchor: PiNativeOperationRef | undefined;
    const toolErrors: string[] = [];

    const turnResult = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: parentOp.sessionId,
        requestId: parentOp.originalRequestId,
        modelRef: { keyId: 'k', modelId: 'm' },
        systemPrompt: 'Parent P0-1 turn',
        userContent: 'First sync ch1 state, then write ch2',
        operationCapture: opCapture,
        permissionMode: 'discussion',
        tools: [syncToolSpec, writeToolSpec],
        maxRounds: 6,
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async (call) => {
        try {
          const liveOcc = {
            kind: 'live-tool' as const,
            sourceMessageId: call.sourceMessageId!,
            callId: call.callId,
            callIndex: call.callIndex!,
            toolName: call.toolName,
          };
          if (call.toolName === 'sync_chapter_state') {
            const live = currentNativeToolOccurrence()!;
            expect(live).toBeDefined();
            await live.assertCurrent();
            const beforeDoc = readNativeChapterProjectDocumentWithSha(projectPath);
            live.markEffectStarted();
            const nextDoc = structuredClone(beforeDoc.doc) as Record<string, unknown>;
            const prevFm =
              (nextDoc.field_metadata as Record<string, Record<string, unknown>>) ?? {};
            nextDoc.field_metadata = {
              ...prevFm,
              promise_registry: {
                ...(prevFm.promise_registry ?? {}),
                version: Number(prevFm.promise_registry?.version ?? 0) + 1,
                source: 'sync',
                locked: false,
              },
              arc_registry: {
                ...(prevFm.arc_registry ?? {}),
                version: Number(prevFm.arc_registry?.version ?? 0) + 1,
                source: 'sync',
                locked: false,
              },
            };
            nextDoc.promise_registry = { promises: [], beats: [], version: 1 };
            nextDoc.arc_registry = { arcs: [], version: 1 };
            saveProject(projectPath, nextDoc as ReturnType<typeof createEmptyProjectDocument>);
            const afterDoc = readNativeChapterProjectDocumentWithSha(projectPath);
            const mutation = nativeChapterCreativeMutations(
              'promise_registry',
              beforeDoc.doc,
              afterDoc.doc,
              { before: beforeDoc, after: afterDoc },
            );
            await live.recordSourceMutation(mutation);
            return {
              output: 'sync_chapter_state ok',
              effectEvidence: {
                adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
                applied: true,
                verifiedBy: 'sync_chapter_state',
              },
              metadata: {
                nativeChapterSourceMutation: mutation,
                nativeLeafDisposition: {
                  status: 'confirmed',
                  evidence: {
                    kind: 'native-chapter-source-mutation',
                    version: 1,
                    operation: live.operation,
                    occurrenceKey: live.occurrenceKey,
                    toolId: live.toolId,
                    paramsHash: live.paramsHash,
                    manifestRevision: live.manifestRevision,
                    mutation,
                  },
                },
              },
            };
          }

          // Call 2: write_chapter freezes child basis AFTER sync_chapter_state (promise_registry v1).
          const childBasis = captureNativeSourceBasis(projectPath);
          const childValidator = await createNativeChapterSourceValidator({
            projectPath,
            basis: childBasis,
            readReceipts: (req) => host.ports.readNativeOperationSourceReceipts!(req),
          });
          const executionKey = `chapter:${parentOp.sessionId}:leaf:${liveOcc.sourceMessageId}:${liveOcc.callIndex}:${liveOcc.callId}`;
          const bound = await host.ports.runNativeOperationOneShot!({
            operation: parentOp,
            source: 'chapter-chain',
            invocationKey: `chain:${executionKey}:node:brief-reviewer-node:revision:1:node:brief-reviewer-node:brief-reviewer-agent:revision:0`,
            attempt: 1,
            role: 'plan-review',
            systemPrompt: 'Child anchor',
            userContent: 'Bind child anchor',
            toolOccurrence: liveOcc,
            sourceRevisions: childValidator.sourceRevisions,
            validateSource: () => childValidator.validateSource(),
            abort: new AbortController().signal,
            onOperationBound: async (ref) => {
              boundAnchor = ref;
              childValidator.bindOperation(ref);
            },
          });
          boundAnchor ??= bound.operation;
          expect(boundAnchor).toBeDefined();

          // Sub-test 2a: Pre-effect refusal on accept_chapter_candidate MUST roll back
          // chapterParentSourceGuards & prior sourceValidator on the active parent conversation.
          await expect(
            host.ports.runNativeOperationTool!(
              {
                operation: boundAnchor!,
                role: 'chain-mutation',
                invocationKey: 'accept-pre-effect-fail',
                toolId: 'accept_chapter_candidate',
                params: { chapterId: 'ch2', runId: 'run-pre-fail' },
                validateSource: async () => {
                  failedChildValidateCalls++;
                  await childValidator.validateSource();
                },
              },
              async () => {
                throw new Error('simulated-pre-effect-refusal');
              },
            ),
          ).rejects.toThrow('simulated-pre-effect-refusal');
          const callsAfterPreFail = failedChildValidateCalls;

          // Sub-test 2b: Subsequent real accept_chapter_candidate on child anchor MUST succeed
          // without replaying Call 1's sync_chapter_state receipt against child's post-sync basis.
          const acceptParams = { chapterId: 'ch2', runId: 'run-land-ok' };
          await host.ports.runNativeOperationTool!(
            {
              operation: boundAnchor!,
              role: 'chain-mutation',
              invocationKey: 'accept-land-ok',
              toolId: 'accept_chapter_candidate',
              params: acceptParams,
              validateSource: () => childValidator.validateSource(),
            },
            async (occurrence) => {
              const live = currentNativeToolOccurrence()!;
              await occurrence.assertCurrent();
              const beforeDoc = readNativeChapterProjectDocumentWithSha(projectPath);
              const target = join(projectPath, 'chapters', 'ch2.md');
              const beforeFile = readNativeConsumedFile(target, projectPath);
              live.markEffectStarted();
              writeFileSync(target, '# Ch2\n\nNew landed chapter.', 'utf8');
              const nextDoc = structuredClone(beforeDoc.doc);
              ((nextDoc as { novel: { chapters: unknown[] } }).novel.chapters as unknown[]).push({
                id: 'ch2',
                title: 'Ch2',
                sort_order: 1,
                episodeRefs: ['ep2'],
                sections: [{ id: 'ch2-sec', sort_order: 0, content_file: 'chapters/ch2.md' }],
              });
              saveProject(projectPath, nextDoc as ReturnType<typeof createEmptyProjectDocument>);
              const afterDoc = readNativeChapterProjectDocumentWithSha(projectPath);
              const afterFile = readNativeConsumedFile(target, projectPath);
              const mutation = nativeChapterCandidateMutation({
                chapterId: 'ch2',
                relativePath: 'chapters/ch2.md',
                before: {
                  project: beforeDoc.doc,
                  fileBytes: beforeFile.bytes,
                  fileSource: beforeFile.source,
                },
                after: {
                  project: afterDoc.doc,
                  fileBytes: afterFile.bytes!,
                  fileSource: afterFile.source,
                },
                document: { before: beforeDoc, after: afterDoc },
              });
              await live.recordSourceMutation(mutation);
              return {
                output: 'landed',
                effectEvidence: {
                  adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
                  applied: true,
                  verifiedBy: 'accept_chapter_candidate',
                },
                metadata: {
                  nativeChapterSourceMutation: mutation,
                  nativeLeafDisposition: {
                    status: 'confirmed',
                    evidence: {
                      kind: 'native-chapter-source-mutation',
                      version: 1,
                      operation: occurrence.operation,
                      occurrenceKey: occurrence.occurrenceKey,
                      toolId: occurrence.toolId,
                      paramsHash: occurrence.paramsHash,
                      manifestRevision: occurrence.manifestRevision,
                      mutation,
                    },
                  },
                },
              };
            },
          );
          expect(failedChildValidateCalls).toBe(callsAfterPreFail);
          return { output: 'write_chapter landed cleanly' };
        } catch (err) {
          toolErrors.push(`${call.toolName}: ${err instanceof Error ? err.message : String(err)}`);
          throw err;
        }
      },
    );

    expect(toolErrors).toEqual([]);
    expect(turnResult.status, JSON.stringify(turnResult)).toBe('completed');
    await parentValidator.validateSource();
    expect(readFileSync(join(projectPath, 'chapters', 'ch2.md'), 'utf8')).toContain(
      'New landed chapter.',
    );

    // Child anchor only sees its own accept_chapter_candidate receipt; parent family sees BOTH.
    const anchorReceipts = await host.ports.readNativeOperationSourceReceipts!({
      operation: boundAnchor!,
    });
    const familyReceipts = await host.ports.readNativeOperationSourceReceipts!({
      operation: parentOp,
    });
    expect(anchorReceipts.map((r) => r.toolId)).toEqual(['accept_chapter_candidate']);
    expect(familyReceipts.map((r) => r.toolId)).toEqual(
      expect.arrayContaining(['sync_chapter_state', 'accept_chapter_candidate']),
    );
  });
});
