import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { loadProject } from '../../../../sync';
import { authorApplicationLaneFor } from '../../../researchAuthor';
import {
  NATIVE_AUTHOR_PROPOSAL_KIND,
  nativeEnvelopeHash,
  nativeFieldEnvelopes,
  nativeProfileCallMatches,
  nativeProfileTarget,
  nativeSettingTarget,
  nativeTargetsOf,
  nativeToolSourceOf,
} from '@closure/pi-runtime-host/runtime/researchAuthor/nativeToolProposal';
import { parseNativeLiveToolOccurrence } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { PREPARATION_ORIGIN_MEMO } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  type NativeTurnControls,
  originalThinkingControl,
  type ProjectHostState,
} from '../types/internalHostState';
import {
  applyAssetCardActions,
  assetCardActionSchema,
  assetCardsSchema,
  type AuthorApplyTarget,
  type Json,
  type NativeAuthorToolSourceRef,
  type PiNativeToolCall,
  type PiNativeToolExecutionResult,
} from '@closure/shared-contracts';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { createAuthorSourceQualification } from './authorSourceQualification';

export function createToolProposalStaging(
  kernel: HostKernel,
  authorQual: ReturnType<typeof createAuthorSourceQualification>,
) {
  const { actor, now, projectPath, readOneShotOriginInTx, toolOriginalRequests } = kernel;
  const { nativeAuthorMappingInTx, qualifyNativeAuthorSourceInTx } = authorQual;
  const stageNativeToolProposal = async (
    host: ProjectHostState,
    conversationId: string,
    call: PiNativeToolCall,
    originalResult: PiNativeToolExecutionResult,
    basis: Record<string, unknown>,
  ): Promise<PiNativeToolExecutionResult> =>
    withProjectLock(projectPath, async () => {
      const lane = authorApplicationLaneFor(projectPath);
      if (!lane) throw new Error('native-author-lane-unavailable');
      let metadata = originalResult.metadata;
      const settingTarget = nativeSettingTarget(metadata, projectPath);
      const profileTarget = nativeProfileTarget(metadata);
      if (
        profileTarget?.targetKind === 'author-profile-note' &&
        !nativeProfileCallMatches(profileTarget.note, call)
      )
        throw new Error('native-author-profile-producer-mismatch');
      if (profileTarget && nativeFieldEnvelopes(metadata).length)
        throw new Error('native-author-mixed-profile-envelope-unsupported');
      if (settingTarget && nativeFieldEnvelopes(metadata).length)
        throw new Error('native-author-mixed-setting-envelope-unsupported');
      let targets = settingTarget
        ? [settingTarget]
        : profileTarget
          ? [profileTarget]
          : nativeTargetsOf(nativeFieldEnvelopes(metadata), basis);
      const originalRequestId = toolOriginalRequests.get(conversationId);
      if (!originalRequestId) throw new Error('native-author-original-request-unavailable');
      const source = await host.runtime.adapter.transactionSyncQueued(
        (tx): NativeAuthorToolSourceRef => {
          const mapping = nativeAuthorMappingInTx(tx, conversationId);
          const row = tx.getSync<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
            conversationId,
            originalRequestId,
          );
          const binding = JSON.parse(row?.binding_json ?? '') as {
            authority?: { revisions?: Record<string, string> };
          };
          const controls = JSON.parse(
            binding.authority?.revisions?.['closure.turn-controls'] ?? '',
          ) as NativeTurnControls;
          const occurrence = parseNativeLiveToolOccurrence({
            kind: 'live-tool',
            sourceMessageId: call.sourceMessageId,
            callId: call.callId,
            callIndex: call.callIndex,
            toolName: call.toolName,
          });
          const witness = readOneShotOriginInTx(host, tx, {
            sessionId: mapping.producerSessionId,
            originalRequestId,
            modelRef: controls.modelRef,
            fallbacks: controls.fallbacks,
            thinkingLevel: originalThinkingControl(controls),
            generation: controls.generation ?? undefined,
            toolOccurrence: occurrence,
            configuredRoleWitness: true,
            nativeAuthorParamsHash: canonicalJsonHash(call.args as Json),
          });
          const producer = witness.liveProducer;
          if (
            !producer?.paramsHash ||
            !producer.callArgumentsHash ||
            producer.paramsHash !== canonicalJsonHash(call.args as Json)
          )
            throw new Error('native-author-tool-arguments-mismatch');
          const submission = JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM submissions WHERE id = ?',
              producer.submissionId,
            )?.record ?? '',
          );
          return {
            kind: 'native-tool',
            projectPath,
            ...mapping,
            conversationId,
            originalRequestId,
            ...(witness.block.source === 'ordinary-run-plan'
              ? { planId: witness.block.sourceRef }
              : {}),
            submissionId: producer.submissionId,
            inputEntryId: submission.entry,
            taskId: producer.taskId,
            toolTaskId: producer.toolTaskId,
            preparedOrigin: JSON.parse(
              JSON.stringify(
                JSON.parse(
                  tx.getSync<{ record: string }>(
                    'SELECT record FROM tasks WHERE id = ?',
                    producer.taskId,
                  )?.record ?? '',
                ).memos[PREPARATION_ORIGIN_MEMO],
              ),
            ),
            occurrence,
            originalBindingHash: canonicalJsonHash(binding as Json),
            paramsHash: producer.paramsHash,
            callArgumentsHash: producer.callArgumentsHash,
            resultHash: nativeEnvelopeHash(metadata),
          };
        },
      );
      const pending = await lane.sessionPending(projectPath, source.ownerSessionId);
      if (pending.status !== 'accepted') throw new Error(pending.reason);
      const related = pending.candidates.filter(
        (candidate) =>
          !profileTarget &&
          candidate.proposal.targets.some((target) =>
            targets.some(
              (next) => target.targetKind === next.targetKind && target.targetId === next.targetId,
            ),
          ) &&
          candidate.proposal.sourceRefs.some(
            (ref) =>
              ref.kind === 'native-tool' &&
              ref.conversationId === source.conversationId &&
              ref.originalRequestId === source.originalRequestId,
          ),
      );
      if (
        related.length > 1 ||
        related.some((candidate) => candidate.targets.some((target) => target.state !== 'pending'))
      )
        throw new Error(
          'native-author-competing-continuation: settle the exact outstanding candidate; propose all desired unapplied cards in one complete ordered proposal',
        );
      const previous = related[0];
      if (settingTarget && previous)
        throw new Error(
          'native-author-setting-competing-proposal: decide the outstanding file proposal before requesting another',
        );
      if (previous) {
        const prior = nativeToolSourceOf(previous.proposal.sourceRefs)!;
        await host.runtime.adapter.transactionSyncQueued((tx) => {
          qualifyNativeAuthorSourceInTx(host, tx, prior, {
            proposalId: previous.proposal.proposalId,
            version: prior.publicationVersion!,
            manifestHash:
              tx.getSync<{ manifest_hash: string }>(
                'SELECT manifest_hash FROM closure_research_author_proposals WHERE project_path = ? AND proposal_id = ? AND version = ?',
                projectPath,
                previous.proposal.proposalId,
                prior.publicationVersion ?? 0,
              )?.manifest_hash ?? '',
          });
          const records = tx.allSync<{ record: string }>(
            `SELECT record FROM entries WHERE conversation_id = ? AND id >= ? AND id <= ? LIMIT 513`,
            Number(conversationId),
            source.inputEntryId,
            Number(source.occurrence.sourceMessageId.slice(3)),
          );
          if (
            records.length > 512 ||
            records.some((row) => {
              const entry = JSON.parse(row.record);
              return entry.kind === 'pi.user' && entry.id !== source.inputEntryId;
            })
          )
            throw new Error('native-author-continuation-history-unsupported');
          const tool = JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM tasks WHERE id = ?',
              prior.toolTaskId,
            )?.record ?? '',
          );
          if (
            tool.state.outcome.result.entryId >= Number(source.occurrence.sourceMessageId.slice(3))
          )
            throw new Error('native-author-continuation-not-causal');
        });
        if (
          call.toolName === 'asset_cards_update' &&
          isPlainObject(call.args) &&
          Array.isArray(call.args.actions)
        ) {
          const priorTarget = previous.proposal.targets.find(
            (target) => target.targetId === 'asset_cards',
          );
          if (
            !priorTarget ||
            priorTarget.targetKind !== 'creative-field' ||
            priorTarget.ops.length !== 1 ||
            priorTarget.ops[0].action !== 'set' ||
            !isPlainObject(metadata) ||
            metadata.field !== 'asset_cards' ||
            metadata.action !== 'set'
          )
            throw new Error('native-author-asset-continuation-unsupported');
          const cards = assetCardsSchema.parse(priorTarget.ops[0].data);
          const actions = call.args.actions.map((action) => assetCardActionSchema.parse(action));
          const complete = assetCardsSchema.parse(metadata.data);
          const completeIds = new Set(complete.map((card) => card.id));
          const replacesCompleteCandidate = cards.every((card) => completeIds.has(card.id));
          const available = new Set(cards.map((card) => card.id));
          for (const action of actions) {
            if (action.op === 'add_card') {
              if (available.has(action.card.id) && !replacesCompleteCandidate)
                throw new Error(
                  'native-author-asset-continuation-duplicate: propose all desired unapplied cards in one complete ordered proposal',
                );
              available.add(action.card.id);
            } else if (action.op === 'update_card' && !available.has(action.cardId))
              throw new Error('native-author-asset-continuation-target-missing');
            else if (action.op === 'remove_card') available.delete(action.cardId);
          }
          metadata = {
            ...metadata,
            data: replacesCompleteCandidate
              ? complete
              : assetCardsSchema.parse(applyAssetCardActions(cards, actions)),
          };
          targets = nativeTargetsOf(nativeFieldEnvelopes(metadata), basis);
        }
        for (const target of targets) {
          const old = previous.proposal.targets.find((entry) => entry.targetId === target.targetId);
          if (
            old &&
            canonicalJsonHash(old.baseline as unknown as Json) !==
              canonicalJsonHash(target.baseline as unknown as Json)
          )
            throw new Error('native-author-continuation-baseline-mismatch');
        }
        const revised = new Map<string, AuthorApplyTarget>(
          previous.proposal.targets.map((target) => [target.targetId, target]),
        );
        for (const target of targets) {
          const old = revised.get(target.targetId);
          if (
            target.targetId === 'world_setting' &&
            call.toolName === 'genre_contract_update' &&
            isPlainObject(call.args) &&
            call.args.world_constitution !== undefined &&
            old
          ) {
            if (
              old.targetKind !== 'creative-field' ||
              target.targetKind !== 'creative-field' ||
              old.ops.length !== 1 ||
              target.ops.length !== 1 ||
              old.ops[0].action !== 'set' ||
              target.ops[0].action !== 'set' ||
              !isPlainObject(old.ops[0].data) ||
              !isPlainObject(target.ops[0].data) ||
              !Array.isArray(target.ops[0].data.world_constitution) ||
              canonicalJsonHash(target.ops[0].data.world_constitution as Json) !==
                canonicalJsonHash(call.args.world_constitution as Json)
            ) {
              throw new Error('native-author-world-constitution-continuation-unsupported');
            }
            revised.set(target.targetId, {
              ...target,
              ops: [
                {
                  action: 'set',
                  data: {
                    ...old.ops[0].data,
                    world_constitution: target.ops[0].data.world_constitution,
                  },
                },
              ],
            });
          } else revised.set(target.targetId, target);
        }
        targets = [...revised.values()];
      }
      const fresh = loadProject(projectPath);
      if (fresh === null) throw new Error('native-author-current-baseline-unavailable');
      const checkTargets = settingTarget
        ? [nativeSettingTarget(metadata, projectPath)!]
        : profileTarget
          ? [nativeProfileTarget(metadata)!]
          : nativeTargetsOf(
              targets.flatMap((target) =>
                target.targetKind === 'creative-field'
                  ? target.ops.map((op) => ({ field: target.targetId, ...op }))
                  : nativeFieldEnvelopes(metadata).filter((env) => env.field === target.targetId),
              ),
              fresh as unknown as Record<string, unknown>,
            );
      if (
        targets.some(
          (target) =>
            canonicalJsonHash(target.baseline as unknown as Json) !==
            canonicalJsonHash(
              checkTargets.find((current) => current.targetId === target.targetId)
                ?.baseline as unknown as Json,
            ),
        )
      )
        throw new Error('native-author-producer-baseline-changed');
      const staged = await lane.stageNative({
        projectPath,
        payload: {
          proposalKind: NATIVE_AUTHOR_PROPOSAL_KIND,
          ...(previous
            ? {
                proposalId: previous.proposal.proposalId,
                parent: {
                  version: previous.proposal.version,
                  manifestHash: previous.proposal.manifestHash,
                  reason: 'native-continuation' as const,
                },
              }
            : {}),
          ...(previous
            ? {
                draftChoices: {
                  parentVersion: previous.proposal.version,
                  selectedTargetIds: targets
                    .filter(
                      (target) =>
                        previous.targets.find((old) => old.targetId === target.targetId)
                          ?.selected ?? true,
                    )
                    .map((target) => target.targetId)
                    .sort(),
                },
              }
            : {}),
          sourceRefs: [
            ...(previous?.proposal.sourceRefs ?? []),
            { ...source, resultHash: nativeEnvelopeHash(metadata) },
          ],
          targets,
          summaryText: originalResult.output,
          generatedBy: call.toolName,
        },
      });
      if (staged.status !== 'accepted') throw new Error(staged.reason);
      return {
        ...originalResult,
        metadata: {
          ...metadata,
          authorProposal: {
            proposalId: staged.proposalId,
            version: staged.version,
            manifestHash: staged.manifestHash,
          },
        },
      };
    });
  return stageNativeToolProposal;
}
