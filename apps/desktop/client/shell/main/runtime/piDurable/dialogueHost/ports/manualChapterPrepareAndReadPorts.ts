import { getProject } from '@closure/storage-engine/db/projectRepository';
import {
  createNativeChapterSourceValidator,
  readNativeChapterWorldSource,
} from '../../../nativeChapterSourceReceipt';
import { bindNativeEnhancedBudget } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedBudget';
import {
  assertNativeManualChapterCurrentInTx,
  consumeNativeManualChapterCapture,
  MANUAL_CHAPTER_REVISION,
  manualChapterOperation,
  readNativeManualChapterInTx,
} from '../../nativeManualChapterAction';
import { readNativeManualChapterLandingInTx } from '../../nativeManualChapterLanding';
import {
  projectNativeManualChapterInTx,
  readNativeMentionByteAssemblyDetached,
} from '../../nativeManualChapterRead';
import { type NativeOperationSnapshot, OPERATION_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash, nativeSourceJson } from '../../nativeOperationTool';
import { sessionRefusal } from '../types/ownerGuards';
import type { PiRunBudgetBindingBlock } from '@closure/shared-contracts';
import { resolve } from 'node:path';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { DialogueHostAllPorts } from '../types/publicContracts';

export function createManualChapterPrepareAndReadPorts(
  deps: DomainPortsDeps,
): Pick<
  DialogueHostAllPorts,
  | 'prepareNativeManualChapter'
  | 'readNativeManualChapter'
  | 'publishNativeReadContextQuestion'
  | 'observeNativeChapterWorldSource'
  | 'answerNativeReadContextQuestion'
  | 'readNativeReadContext'
  | 'readNativeMentionByteAssembly'
  | 'readNativeManualChapterLanding'
> {
  const {
    actor,
    assertProject,
    completedRootReadPurpose,
    ensureHost,
    exactOperationBindingInTx,
    late,
    projectPath,
    resolveConversation,
  } = deps.kernel;
  const { readContextQuestions } = deps.workflow;
  return {
    async prepareNativeManualChapter(envelope) {
      const input = envelope.request;
      assertProject(input.projectPath);
      const artifact = consumeNativeManualChapterCapture(input);
      const operation = manualChapterOperation(projectPath, input.actionId);
      const host = await ensureHost();
      const conversation = await resolveConversation(host, 'session', operation.sessionId);
      const conversationId = String(conversation.id);
      const prior = await host.runtime.adapter.get(
        'SELECT 1 FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        conversationId,
        operation.originalRequestId,
      );
      if (prior)
        return host.runtime.adapter.transactionSyncQueued((tx) => {
          const original = readNativeManualChapterInTx(tx, operation, actor);
          const incoming = {
            ...artifact,
            packet: { ...artifact.packet, capturedAtMs: original.artifact.packet.capturedAtMs },
          };
          if (nativeSourceHash(incoming) !== original.author.packetSha256)
            return sessionRefusal('native-manual-chapter-action-conflict');
          return projectNativeManualChapterInTx(tx, operation, actor);
        });
      const source = await createNativeChapterSourceValidator({
        projectPath,
        basis: artifact.basis,
        readReceipts: async () => [],
      });
      await source.validateSource();
      const model = artifact.modelCapture;
      const snapshot: NativeOperationSnapshot = {
        version: 1,
        ...model,
        sessionId: operation.sessionId,
        originalRequestId: operation.originalRequestId,
        rootKind: 'manual-chapter',
        rootRole: 'chain-mutation',
        rootCallKey: 'manual-author-action#1',
        rootSource: 'chapter-chain',
        rootInvocationKey: `chapter:${operation.sessionId}`,
        rootAttempt: 1,
      };
      if (nativeSourceHash(source.sourceRevisions) !== nativeSourceHash(artifact.sourceRevisions))
        return sessionRefusal('native-manual-chapter-source-projection-mismatch');
      const revisions = {
        ...artifact.sourceRevisions,
        [MANUAL_CHAPTER_REVISION]: nativeSourceHash(artifact),
        ...(snapshot.enhancedGeneration
          ? {
              'closure.enhanced-original-input': JSON.stringify({
                systemPrompt:
                  'Author action: generate the requested chapter and save it through the original chapter publication workflow.',
                content: JSON.stringify({
                  request: artifact.packet.request,
                  chapterId: artifact.packet.chapterId,
                  ...(artifact.packet.createPlan ? { createPlan: artifact.packet.createPlan } : {}),
                }),
                history: [],
              }),
            }
          : {}),
        'closure.operation-source-validation': 'required',
        [OPERATION_REVISION]: JSON.stringify(snapshot),
      };
      const issued = await host.runtime.authority.issueTurnAuthorityQueued(
        {
          scope: 'conversation',
          scopeId: conversationId,
          actor,
          projectPath,
          permissions: ['discussion'],
          role: 'manual-chapter',
          revisions,
        },
        (tx) => {
          const existing = tx.getSync<{
            actor: string;
            project_path: string;
            input_revision: number;
            cancel_generation: number;
            cancelled: number;
            permissions_json: string;
            revisions_json: string;
            role: string | null;
            model_json: string | null;
            media_json: string | null;
            workbench_json: string | null;
            policy_ceiling: string | null;
          }>(
            "SELECT * FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
            conversationId,
          );
          if (
            existing &&
            (existing.actor !== actor ||
              existing.project_path !== projectPath ||
              existing.cancelled ||
              existing.input_revision !== 1 ||
              existing.cancel_generation !== 0 ||
              existing.revisions_json !== '{}' ||
              existing.permissions_json !== '[]' ||
              existing.role !== null ||
              existing.model_json !== null ||
              existing.media_json !== null ||
              existing.workbench_json !== null ||
              existing.policy_ceiling !== null)
          )
            return sessionRefusal('native-manual-chapter-uncommitted-authority-conflict');
          if (
            tx.getSync(
              'SELECT 1 FROM entries WHERE conversation_id=? LIMIT 1',
              Number(conversationId),
            ) ||
            tx.getSync(
              'SELECT 1 FROM submissions WHERE conversation_id=? LIMIT 1',
              Number(conversationId),
            ) ||
            tx.getSync(
              'SELECT 1 FROM tasks WHERE conversation_id=? LIMIT 1',
              Number(conversationId),
            ) ||
            tx.getSync(
              'SELECT 1 FROM closure_pi_bindings WHERE conversation_id=? LIMIT 1',
              conversationId,
            ) ||
            tx.getSync(
              'SELECT 1 FROM closure_pi_attempts WHERE conversation_id=? LIMIT 1',
              conversationId,
            )
          )
            return sessionRefusal('native-manual-chapter-original-unavailable');
        },
      );
      if (!issued) return sessionRefusal('native-manual-chapter-authority-unavailable');
      const block: PiRunBudgetBindingBlock = {
        version: 1,
        unit: 'total-tokens',
        budgetRef: `run-budget:${conversationId}:${operation.originalRequestId}`,
        ceilingTokens: model.ceilingTokens,
        source: 'ordinary-run-plan',
        sourceRef: model.planId,
        boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
        ...(() => {
          const id = `run-budget:${conversationId}:${operation.originalRequestId}`;
          const multiUnit = bindNativeEnhancedBudget(model.multiUnitLimits, {
            rootOperationId: id,
            operationId: id,
            cancelGeneration: issued.cancelGeneration,
          });
          return multiUnit ? { multiUnit } : {};
        })(),
      };
      await source.validateSource();
      await host.authorActionWriter.write(
        {
          purpose: 'manual-chapter',
          conversation,
          requestId: operation.originalRequestId,
          artifact: nativeSourceJson(artifact),
          expectedAuthority: issued,
          runBudget: block,
        },
        host.context,
      );
      return host.runtime.adapter.transactionSyncQueued((tx) =>
        projectNativeManualChapterInTx(tx, operation, actor),
      );
    },
    async readNativeManualChapter(input) {
      const operation = 'author' in input ? input.author.operation : input.operation;
      assertProject(operation.projectPath);
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) =>
        projectNativeManualChapterInTx(
          tx,
          operation,
          actor,
          'author' in input ? input.author : undefined,
        ),
      );
    },
    async publishNativeReadContextQuestion(input) {
      return readContextQuestions.publish(input);
    },
    async observeNativeChapterWorldSource(input) {
      assertProject(input.operation.projectPath);
      const host = await ensureHost();
      await host.runtime.adapter.transactionSyncQueued((tx) => {
        if (input.author)
          assertNativeManualChapterCurrentInTx(tx, input.operation, actor, input.author);
        else exactOperationBindingInTx(host, tx, input.operation, false, input.toolOccurrence);
      });
      const registry = getProject(resolve(projectPath));
      // A fingerprint observation exposes no narrative patches or T/POV facts.
      return registry
        ? {
            state: 'present',
            projectId: registry.projectId,
            ...readNativeChapterWorldSource(registry.projectId),
          }
        : { state: 'absent' };
    },
    async answerNativeReadContextQuestion(input) {
      return readContextQuestions.answer(input);
    },
    async readNativeReadContext(input) {
      if (!('author' in input)) {
        if (input.sessionId.startsWith('manual-chapter-')) {
          try {
            assertProject(input.projectPath);
            const host = await ensureHost();
            const manual = await host.runtime.adapter.transactionSyncQueued((tx) =>
              assertNativeManualChapterCurrentInTx(
                tx,
                {
                  projectPath: input.projectPath,
                  sessionId: input.sessionId,
                  originalRequestId: input.originalRequestId,
                },
                actor,
              ),
            );
            const resolved = await late.ports.readNativeReadContext!({
              projectPath: input.projectPath,
              sessionId: input.sessionId,
              source: 'manual',
              episodeId: input.episodeId ?? manual.artifact.packet.request.episodeId,
              author: manual.author,
            });
            if (
              resolved.status === 'qualified' &&
              input.expectedContextSha256 &&
              resolved.context.contextSha256 !== input.expectedContextSha256
            )
              return { status: 'unavailable', reason: 'source-changed' };
            return resolved;
          } catch {
            return { status: 'unavailable', reason: 'manual-not-current' };
          }
        }
        const resolve = () =>
          readContextQuestions.resolve({
            operation: {
              projectPath: input.projectPath,
              sessionId: input.sessionId,
              originalRequestId: input.originalRequestId,
            },
            toolOccurrence: input.toolOccurrence,
            episodeId: input.episodeId,
            expectedContextSha256: input.expectedContextSha256,
          });
        if (input.toolOccurrence) return resolve();
        const purpose = {
          operationKey: nativeSourceHash({
            projectPath: input.projectPath,
            sessionId: input.sessionId,
            originalRequestId: input.originalRequestId,
          }),
          active: true,
        };
        try {
          return await completedRootReadPurpose.run(purpose, resolve);
        } finally {
          purpose.active = false;
        }
      }
      assertProject(input.projectPath);
      return readContextQuestions.resolveManual({
        author: input.author,
        episodeId: input.episodeId,
        expectedContextSha256: input.expectedContextSha256,
      });
    },
    async readNativeMentionByteAssembly(input) {
      assertProject(input.operation.projectPath);
      return readNativeMentionByteAssemblyDetached(input, actor);
    },
    async readNativeManualChapterLanding(input) {
      assertProject(input.author.operation.projectPath);
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) =>
        readNativeManualChapterLandingInTx(tx, input, actor),
      );
    },
  };
}
