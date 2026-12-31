import {
  buildNativeReadContext,
  readContextSelectionSchema,
  type ReadContextSelection,
  type SdkNwmViewBinding,
  type PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import type { Context } from '@earendil-works/chord/context';
import { getProjectById } from '@closure/storage-engine/db/projectRepository';
import { NarrativeReadScope } from '../../db/narrativeReadQualification';
import { resolveProjectWorkIdentity } from '../../fs/sourceObserver';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { readPackageBOrdinalDomainRegistrations } from '../../narrativeTime/packageBOrdinalDomains';
import type { SdkNwmRecipes } from '../../graphRag/scopeView';
import type { SdkNwmOperationAuthority } from '@closure/storage-engine/graphRag/embeddedSqliteRuntime';
import { captureSdkNwmProjectBasis } from '../../graphRag/nativeAuthorityBasis';
import {
  readNativeChapterProjectDocumentWithSha,
  readNativeChapterProjectDocumentWithShaReadonly,
} from '../nativeChapterSourceReceipt';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { createNativeAuthorActionWriter } from './nativeAuthorActionWrite';
import { nativeSourceHash, nativeSourceJson } from '@closure/shell-core/core/storeRuntimeCore';
import { readQualifiedReadContextFacts as readReadContextProjectFacts } from '@closure/pi-runtime-host/runtime/piDurable/readQualifiedReadContextFacts';
import type { RunBudgetPlanStore } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import {
  captureSdkNwmEmbedding,
  createSdkNwmNativeAuthority,
  type SdkNwmNativeAuthority,
  type SdkNwmNativeEmbedding,
} from './sdkNwmNative';
import { createSdkNwmRemoteAdmission } from '@closure/pi-runtime-host/runtime/piDurable/sdkNwmRemote';
import type { GatewayModelsHandle } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';

export const SDK_NWM_INDEX_ACTION = 'closure.sdk-nwm-index-action';
export interface SdkNwmNativeIndexInput {
  readonly projectPath: string;
  readonly projectId: string;
  readonly actionId: string;
  readonly selection: ReadContextSelection;
  readonly targetEpisodeId?: string;
  readonly branchId: string;
  readonly recipes: SdkNwmRecipes;
  readonly embedding: SdkNwmNativeEmbedding;
  readonly signal?: AbortSignal;
  /** Main-only live sender/project association. This is not native authority. */
  readonly assertCurrent?: () => void;
}
export interface SdkNwmNativeIndexAction {
  readonly operationId: string;
  readonly scope: NarrativeReadScope;
  operationAuthority(binding: SdkNwmViewBinding): SdkNwmOperationAuthority;
}

/** A genuine explicit author write on the existing native owner/store. The
 * original is a closed-purpose index action, not an LLM-shaped root request. */
export async function runSdkNwmNativeIndex<T>(
  options: {
    runtime: ClosurePiDurableRuntime;
    actor: string;
    context: Context;
    gateway: GatewayModelsHandle;
    plans: Pick<RunBudgetPlanStore, 'resolve'>;
    runPlan: { readonly planId: string };
    signal: AbortSignal;
    assertCurrent(): void;
  },
  supplied: SdkNwmNativeIndexInput,
  execute: (action: SdkNwmNativeIndexAction) => Promise<T>,
): Promise<T> {
  const { runtime, actor, context, plans } = options;
  const input = {
    ...supplied,
    selection: readContextSelectionSchema.parse(supplied.selection),
    recipes: { ...supplied.recipes },
  };
  if (
    !input.actionId ||
    input.actionId.length > 256 ||
    !input.branchId ||
    !input.recipes.extraction ||
    input.recipes.embedding !== input.embedding.recipeId
  ) {
    throw new Error('sdk-nwm/native-index-input-invalid');
  }
  const signal = AbortSignal.any([options.signal, ...(input.signal ? [input.signal] : [])]);
  const physical = captureSdkNwmEmbedding(input.embedding);
  const branch = captureSdkNwmProjectBasis({
    projectId: input.projectId,
    projectPath: input.projectPath,
    embeddingRecipeId: input.embedding.recipeId,
  });
  if (
    input.branchId !== branch.branchId ||
    nativeSourceHash(input.recipes) !== nativeSourceHash(branch.recipes)
  ) {
    throw new Error('sdk-nwm/native-index-host-recipe-mismatch');
  }
  const planId = options.runPlan.planId,
    plan = plans.resolve(planId);
  if (!plan) throw new Error('sdk-nwm/native-index-plan-unavailable');
  const current = () => {
    signal.throwIfAborted();
    input.assertCurrent?.();
    options.assertCurrent();
    physical.assertCurrent();
    branch.assertCurrent();
    if (runtime.services.isLatched()) throw new Error('sdk-nwm/native-index-admission-latched');
    if (plans.resolve(planId)?.ceilingTokens !== plan.ceilingTokens)
      throw new Error('sdk-nwm/native-index-plan-changed');
    const project = getProjectById(input.projectId),
      identity = resolveProjectWorkIdentity(input.projectPath);
    if (
      !project ||
      project.deletedAt ||
      project.path !== input.projectPath ||
      !identity.ok ||
      identity.identity.registryId !== input.projectId
    )
      throw new Error('sdk-nwm/native-index-project-changed');
    return identity.identity;
  };
  current();
  const authorities = new Set<SdkNwmNativeAuthority>();
  let conversationId: string | undefined;
  let writer: ReturnType<typeof createNativeAuthorActionWriter> | undefined;
  let outcome: { value: T } | { error: unknown };
  try {
    const admitted = await withProjectLock(input.projectPath, async () => {
      const identity = current(),
        source = readNativeChapterProjectDocumentWithSha(input.projectPath);
      const facts = readReadContextProjectFacts(input.projectPath);
      if (!facts || facts.workId !== identity.workId)
        throw new Error('sdk-nwm/native-index-facts-unavailable');
      const domains = readPackageBOrdinalDomainRegistrations(input.projectPath, signal);
      const operationId = `sdk-nwm-index:${input.actionId}`;
      const artifact = {
        version: 1,
        packet: {
          purpose: 'sdk-nwm-index',
          projectPath: input.projectPath,
          projectId: input.projectId,
          workId: identity.workId,
          operationId,
          selection: input.selection,
          targetEpisodeId: input.targetEpisodeId ?? null,
          branchId: input.branchId,
          recipes: input.recipes,
          source: source.source,
          factsHash: nativeSourceHash(facts),
          embedding: {
            descriptor: physical.owner.provider.descriptor,
            selectionRevision: input.embedding.selectionRevision,
          },
          budget: { planId, ceilingTokens: plan.ceilingTokens },
        },
      };
      const hash = nativeSourceHash(artifact);
      const expectedSourceHash = nativeSourceHash(source.source);
      const cachedFacts = facts;
      const cachedSubjectsKey = JSON.stringify(facts.characterSubjects ?? null);
      const assertSource = () => {
        current();
        domains.assertSourcesCurrent();
        if (
          nativeSourceHash(
            readNativeChapterProjectDocumentWithShaReadonly(input.projectPath).source,
          ) !== expectedSourceHash
        ) {
          throw new Error('sdk-nwm/native-index-source-changed');
        }
        const liveFacts = readReadContextProjectFacts(input.projectPath);
        if (!liveFacts) throw new Error('sdk-nwm/native-index-source-changed');
        const liveSubjectsKey = JSON.stringify(liveFacts.characterSubjects ?? null);
        const factsIdentical =
          liveSubjectsKey === cachedSubjectsKey &&
          (liveFacts === cachedFacts ||
            (liveFacts.workId === cachedFacts.workId &&
              liveFacts.episodeOutlines === cachedFacts.episodeOutlines &&
              liveFacts.novelChapters === cachedFacts.novelChapters &&
              liveFacts.characterCardIds === cachedFacts.characterCardIds));
        if (!factsIdentical && nativeSourceHash(liveFacts) !== artifact.packet.factsHash) {
          throw new Error('sdk-nwm/native-index-source-changed');
        }
      };
      writer = createNativeAuthorActionWriter({
        adapter: runtime.adapter,
        authority: runtime.authority,
        gate: runtime.gate,
        services: runtime.services,
        actor,
        projectPath: input.projectPath,
        qualifySdkNwmIndex(_tx, value) {
          assertSource();
          if (nativeSourceHash(value) !== hash)
            throw new Error('sdk-nwm/native-index-action-mismatch');
        },
      });
      const conversation = await runtime.harness.createConversation(
        { ownership: { kind: 'ownerless' } },
        context,
      );
      conversationId = String(conversation.id);
      const expectedAuthority = await runtime.authority.issueTurnAuthorityQueued(
        {
          scope: 'conversation',
          scopeId: conversationId,
          actor,
          projectPath: input.projectPath,
          role: 'sdk-nwm-index',
          permissions: ['discussion'],
          revisions: { [SDK_NWM_INDEX_ACTION]: hash },
        },
        assertSource,
      );
      if (!expectedAuthority) throw new Error('sdk-nwm/native-index-authority-unavailable');
      const runBudget: PiRunBudgetBindingBlock = {
        version: 1,
        budgetRef: operationId,
        unit: 'total-tokens',
        ceilingTokens: plan.ceilingTokens,
        source: 'ordinary-run-plan',
        sourceRef: planId,
        boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
      };
      const receipt = await writer.write(
        {
          purpose: 'sdk-nwm-index',
          conversation,
          requestId: operationId,
          artifact: nativeSourceJson(artifact),
          expectedAuthority,
          runBudget,
        },
        context,
      );
      const assertAction = () => {
        assertSource();
        runtime.adapter.transactionSync((tx) => {
          runtime.owner.guard(tx);
          const verdict = runtime.authority.adjudicateInTx(
            tx,
            'conversation',
            String(conversation.id),
            {
              actor,
              expectedProjectPath: input.projectPath,
              expectedRole: 'sdk-nwm-index',
              expectedInputRevision: expectedAuthority.inputRevision,
              expectedRevisions: expectedAuthority.revisions,
            },
          );
          const entry = tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=?',
            Number(receipt.entryId),
          );
          const binding = tx.getSync<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            String(conversation.id),
            operationId,
          );
          if (
            !verdict.ok ||
            nativeSourceHash(verdict.binding) !== nativeSourceHash(expectedAuthority) ||
            !entry ||
            !binding ||
            JSON.parse(entry.record).kind !== SDK_NWM_INDEX_ACTION ||
            nativeSourceHash(JSON.parse(entry.record).data) !== hash ||
            nativeSourceHash(JSON.parse(binding.binding_json)) !== nativeSourceHash(receipt.binding)
          ) {
            throw new Error('sdk-nwm/native-index-original-changed');
          }
        });
      };
      const built = buildNativeReadContext({
        selection: input.selection,
        projectPath: input.projectPath,
        sessionId: `sdk-nwm-index:${conversation.id}`,
        workId: identity.workId,
        originalRequestId: operationId,
        targetEpisodeId: input.targetEpisodeId,
        episodeOutlines: facts.episodeOutlines,
        novelChapters: facts.novelChapters,
        characterCardIds: facts.characterCardIds,
        characterSubjects: facts.characterSubjects,
        ordinalDomainRegistrations: domains.registrations,
        storyTimeEndByEpisode: [],
        hash: nativeSourceHash,
        provenance: {
          source: 'sdk-nwm-index',
          conversationId: String(conversation.id),
          actionEntryId: receipt.entryId,
        },
      });
      if (!built.ok) throw new Error(`sdk-nwm/native-index-read-context:${built.reason}`);
      assertAction();
      return {
        operationId,
        assertAction,
        assertSource,
        readContext: built.context,
        conversationId: String(conversation.id),
        expectedAuthority,
        block: runBudget,
      };
    });
    const scope = await NarrativeReadScope.open(input.projectId, {
      projectDir: input.projectPath,
      sessionId: admitted.readContext.sessionId,
      params: {},
      abort: signal,
      readContext: admitted.readContext,
      async validateReadContext() {
        admitted.assertAction();
      },
    });
    const result = await execute({
      operationId: admitted.operationId,
      scope,
      operationAuthority(binding) {
        admitted.assertAction();
        if (
          binding.projectId !== input.projectId ||
          binding.extractionRecipeId !== input.recipes.extraction ||
          binding.embeddingRecipeId !== input.recipes.embedding
        )
          throw new Error('sdk-nwm/native-index-recipe-mismatch');
        const authority = createSdkNwmNativeAuthority({
          kind: 'index',
          binding,
          scope,
          embedding: input.embedding,
          signal,
          assertCurrent: admitted.assertAction,
          async revalidate() {
            admitted.assertAction();
          },
          remote:
            physical.owner.provider.descriptor.mode === 'remote'
              ? createSdkNwmRemoteAdmission({
                  services: runtime.services,
                  gateway: options.gateway,
                  assertCurrent: admitted.assertAction,
                  async revalidate() {
                    await scope.revalidate();
                    admitted.assertAction();
                  },
                  original: {
                    kind: 'index',
                    conversationId: admitted.conversationId,
                    originalRequestId: admitted.operationId,
                    role: 'sdk-nwm-index',
                    expectedAuthority: admitted.expectedAuthority,
                    block: admitted.block,
                    view: binding,
                    contextSha256: scope.context.contextSha256,
                    qualify() {
                      admitted.assertSource();
                      scope.assertSourcesCurrent();
                    },
                  },
                })
              : undefined,
        });
        authorities.add(authority);
        return authority;
      },
    });
    await scope.revalidate();
    scope.assertSourcesCurrent();
    admitted.assertAction();
    outcome = { value: result };
  } catch (error) {
    outcome = { error };
  }
  // Cancel this dedicated action only; never cancel another query/writer root.
  const settled = await Promise.allSettled([
    ...(conversationId
      ? [runtime.authority.cancelAuthorityQueued('conversation', conversationId)]
      : []),
    ...[...authorities].map((authority) => authority.close()),
  ]);
  writer?.release();
  const errors = settled.filter(
    (item): item is PromiseRejectedResult => item.status === 'rejected',
  );
  if (errors.length)
    throw new AggregateError(
      [...('error' in outcome ? [outcome.error] : []), ...errors.map((item) => item.reason)],
      'sdk-nwm/native-index-close-failed',
      { cause: 'error' in outcome ? outcome.error : errors[0].reason },
    );
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}
