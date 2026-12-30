import { getSession, loadSession } from '../../agent/session';
import {
  NATIVE_CHAPTER_OPERATION,
  type NativeChapterOperationInput,
} from '../../nodes/native-chapter-operation';
import { type NativeEnhancedChapterDescriptor } from '../../nodes/native-chapter-enhanced';
import { enhancedHash } from '../enhancedGeneration/value';
import {
  autoCreatedChapterFileContent,
  type ChapterAcceptArtifact,
  type PiNativeEnhancedGoalConsumer,
  type PiNativeEnhancedGoalRestorer,
  type planAutoCreateChapter,
} from '@closure/shared-contracts';
import { CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY } from '../../tool/chain-consultation-tools';
import { NATIVE_CHAIN_EXECUTION_KEY } from '../chainRunner';
import { chapterSegmentCandidate } from './chapterEnhancedHelpers';
import type { ChapterCheckpointPersistence } from './chapterCheckpointPersistence';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';
import type { RunSnapshot } from '../../contracts/run';
import type { createChapterEnhancedConsumerFactory } from './chapterEnhancedConsumer';

export function registerChapterAndSyncGoalRestorers(
  ctx: WorkflowRuntimeContext,
  bridge: Pick<NativeDialogueBridge, 'requireNativeDialogue'>,
  persistence: Pick<ChapterCheckpointPersistence, 'loadChapterSnapshot' | 'claimChapterSnapshot'>,
  deps: {
    chapterRevisionInputs: (
      original: Record<string, unknown>,
      snapshot: RunSnapshot,
      descriptor: NativeEnhancedChapterDescriptor,
    ) => Promise<Record<string, unknown>>;
    chapterEnhancedConsumer: ReturnType<typeof createChapterEnhancedConsumerFactory>;
  },
  registerRestorerSafe: (restorer: PiNativeEnhancedGoalRestorer) => void,
): void {
  const { runState, runtimeEventPump, nativeDialogue, chapterOperations, runtime } = ctx;
  const { requireNativeDialogue } = bridge;
  const { loadChapterSnapshot, claimChapterSnapshot } = persistence;
  const { chapterRevisionInputs, chapterEnhancedConsumer } = deps;

  for (const family of ['write', 'revise'] as const)
    registerRestorerSafe({
      family,
      async restore(input, signal) {
        if (!input.ref.goalKey.startsWith('chapter:'))
          throw new Error('native-enhanced-chapter-locator-unavailable');
        const locator = JSON.parse(input.ref.goalKey.slice(8)) as {
          sessionId: string;
          runId: string;
        };
        const snapshot = await loadChapterSnapshot(
          locator.sessionId,
          input.ref.operation.projectPath,
          locator.runId,
          true,
        );
        const descriptor = snapshot?.artifacts.native_enhanced_chapter as
          | NativeEnhancedChapterDescriptor
          | undefined;
        if (
          !snapshot ||
          !descriptor ||
          descriptor.version !== 1 ||
          enhancedHash(descriptor.input) !== enhancedHash(input)
        )
          throw new Error('native-enhanced-chapter-restore-mismatch');
        if (!getSession(locator.sessionId))
          loadSession(locator.sessionId, input.ref.operation.projectPath);
        const validator = await nativeDialogue!.createNativeChapterSourceValidator!({
          projectPath: input.ref.operation.projectPath,
          operation: input.ref.operation,
        });
        const validateSource = async () => {
          signal.throwIfAborted();
          await validator.validateSource();
          signal.throwIfAborted();
        };
        const control: NativeChapterOperationInput = {
          ...('kind' in descriptor.author
            ? { manual: descriptor.author }
            : { original: descriptor.author }),
          abort: signal,
          validateSource,
        };
        await runtime.prepareChapterOperation(locator.sessionId, snapshot.artifacts, control);
        const draftFallback = snapshot.artifacts['draft.initial'] as
          | { title?: string; text?: string }
          | undefined;
        const fixed: ChapterAcceptArtifact = (snapshot.artifacts.chapter_accept as
          | ChapterAcceptArtifact
          | undefined) ?? {
          chapterId: descriptor.chapterId,
          runId: descriptor.runId,
          candidate: { title: draftFallback?.title ?? '', content: draftFallback?.text ?? '' },
        };
        const consumer = chapterEnhancedConsumer(
          snapshot,
          locator.sessionId,
          descriptor,
          signal,
          async () => {
            const original = snapshot!.artifacts.native_enhanced_chapter_normal_inputs as
              | Record<string, unknown>
              | undefined;
            if (!original) throw new Error('native-enhanced-chapter-normal-inputs-unavailable');
            const revisionInputs = await chapterRevisionInputs(original, snapshot!, descriptor);
            await claimChapterSnapshot(
              locator.sessionId,
              input.ref.operation.projectPath,
              locator.runId,
            );
            const current = runState.getChainSnapshot(locator.sessionId)!;
            revisionInputs[NATIVE_CHAPTER_OPERATION] = current.artifacts[NATIVE_CHAPTER_OPERATION];
            revisionInputs[NATIVE_CHAIN_EXECUTION_KEY] = structuredClone(
              current.artifacts[NATIVE_CHAIN_EXECUTION_KEY],
            );
            if (current.artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] !== undefined) {
              revisionInputs[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] = structuredClone(
                current.artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY],
              );
            }
            revisionInputs.native_enhanced_chapter = descriptor;
            revisionInputs.native_enhanced_chapter_normal_inputs = original;
            // The consumed original cursor owns the restart. Keep original inputs,
            // never feed failed normal/TVD work back into this normal prefix.
            current.artifacts = revisionInputs;
            current.completedNodes = [];
            runState.setChainSnapshot(locator.sessionId, current);
            await runtime.runChapterChain(locator.sessionId, revisionInputs, {
              requirement: descriptor.requirement,
              abort: signal,
              nativeOperation: control,
              nowISO: descriptor.nowISO,
              resume: { fromSnapshot: true, redoFrom: 'brief-compiler-node' },
              enhancedCandidateOnly: true,
              enhancedOriginalRunId: locator.runId,
              onAccept: (run) => {
                const draft = run.artifacts['draft.initial'] as
                  | { title?: string; text?: string; wordCount?: number }
                  | undefined;
                if (!draft?.text) return undefined;
                const plan = run.artifacts.chapter_creation_plan as
                  | NonNullable<ReturnType<typeof planAutoCreateChapter>>
                  | undefined;
                return {
                  ...fixed,
                  runId: locator.runId,
                  candidate: {
                    title: draft.title ?? fixed.candidate.title,
                    content: plan ? autoCreatedChapterFileContent(plan, draft.text) : draft.text,
                    wordCount: draft.wordCount,
                  },
                };
              },
            });
            chapterOperations.get(locator.sessionId)?.assertNoNativeFailure();
            Object.assign(snapshot!, runState.getChainSnapshot(locator.sessionId)!);
            return chapterSegmentCandidate(snapshot!);
          },
        );
        return { validateSource, consumer };
      },
    });

  registerRestorerSafe({
    family: 'world-extraction',
    async restore(input, signal) {
      signal.throwIfAborted();
      const ports = await requireNativeDialogue(input.ref.operation.projectPath, []);
      if (!input.ref.goalKey.startsWith('world:')) {
        throw new Error('native-source-update-enhanced-restore-locator-invalid');
      }
      const chapterId = input.ref.goalKey.slice('world:'.length);
      if (!chapterId) throw new Error('native-source-update-enhanced-restore-locator-invalid');
      const validateSource = async () => {
        signal.throwIfAborted();
        if (ports.readNativeSourceUpdate) {
          await ports.readNativeSourceUpdate({ operation: input.ref.operation });
        }
        signal.throwIfAborted();
      };
      let lastPublishedSha: string | undefined;
      const consumer: PiNativeEnhancedGoalConsumer = {
        executeTool: async () => {
          throw new Error('native-source-update-original-tool-manifest-empty');
        },
        async normal() {
          await validateSource();
          return { kind: 'failed' };
        },
        async publish({ candidateSha256 }) {
          await validateSource();
          lastPublishedSha = candidateSha256;
          return { kind: 'world-extraction-restored', chapterId, candidateSha256 };
        },
        async validatePublished({ data, receipt }) {
          const rec = receipt as { candidateSha256?: unknown } | undefined;
          return (
            rec?.candidateSha256 === enhancedHash(data) &&
            (lastPublishedSha === undefined || lastPublishedSha === rec.candidateSha256)
          );
        },
        async continueAfterCompleted() {
          signal.throwIfAborted();
          if (ports.readNativeSourceUpdate && ports.startNativeSourceUpdate) {
            const view = await ports.readNativeSourceUpdate({ operation: input.ref.operation });
            if (view?.state === 'recovery' && view.packetHash) {
              await ports.startNativeSourceUpdate({
                operation: input.ref.operation,
                expectedPacketHash: view.packetHash,
                resumeActionId: `enhanced-world-restore:${chapterId}:${Date.now()}`,
              });
            }
          }
          runtimeEventPump?.(input.ref.operation.sessionId, {
            type: 'done',
            data: { status: 'idle' },
          });
        },
      };
      return { validateSource, consumer };
    },
  });

  registerRestorerSafe({
    family: 'setting-summary',
    async restore(input, signal) {
      signal.throwIfAborted();
      if (input.role !== 'setting-summary') {
        throw new Error('native-summary-restore-input-unavailable');
      }
      const ports = await requireNativeDialogue(input.ref.operation.projectPath, []);
      const validateSource = async () => {
        signal.throwIfAborted();
        if (ports.readNativeOperation) {
          await ports
            .readNativeOperation({
              projectPath: input.ref.operation.projectPath,
              source: 'setting-summary',
              invocationKey: input.ref.goalKey,
              attempt: 1,
            })
            .catch(() => undefined);
        }
        signal.throwIfAborted();
      };
      let lastSummarySha: string | undefined;
      const consumer: PiNativeEnhancedGoalConsumer = {
        executeTool: async () => {
          throw new Error('native-summary-original-tool-manifest-empty');
        },
        async normal(attempt) {
          await validateSource();
          if (!ports.runNativeOperationOneShot) return { kind: 'failed' };
          const body = input.materials
            .map((m) => m.text)
            .join('\n\n')
            .trim();
          const answer = await ports.runNativeOperationOneShot({
            operation: input.ref.operation,
            source: 'doc-summary',
            role: 'setting-summary',
            invocationKey: `${input.ref.goalKey}:restore:${attempt.strategy}`,
            attempt: 1,
            userContent: body || input.ref.goalKey,
            abort: signal,
            validateSource,
            ...(attempt.attempt ? { enhancedAttempt: attempt.attempt } : {}),
            ...(input.toolOccurrence ? { toolOccurrence: input.toolOccurrence } : {}),
          });
          const summary = answer.content.replace(/\s*\n+\s*/g, ' ').trim();
          return summary
            ? {
                kind: 'candidate',
                data: { summary },
                ...(answer.operation ? { operation: answer.operation } : {}),
              }
            : { kind: 'failed' };
        },
        async publish({ data, candidateSha256 }) {
          await validateSource();
          if (
            typeof data.summary !== 'string' ||
            !data.summary.trim() ||
            enhancedHash(data) !== candidateSha256
          ) {
            throw new Error('native-summary-publication-invalid');
          }
          lastSummarySha = candidateSha256;
          runtimeEventPump?.(input.ref.operation.sessionId, {
            type: 'done',
            data: { status: 'idle' },
          });
          return {
            kind: 'setting-summary-restored',
            goalKey: input.ref.goalKey,
            candidateSha256,
          };
        },
        async validatePublished({ data, receipt }) {
          const rec = receipt as { candidateSha256?: unknown } | undefined;
          return (
            rec?.candidateSha256 === enhancedHash(data) &&
            (lastSummarySha === undefined || lastSummarySha === rec.candidateSha256)
          );
        },
      };
      return { validateSource, consumer };
    },
  });
}
