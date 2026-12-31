import { isPlainRecord } from '../../utils/pureHelpers';
import { preserveTypedLegacyFields } from '../legacy-fields';
import {
  type ApplyAssetCardActionsOptions,
  revertCardAiSupplement,
} from './assetCardActionsHelpers';
import {
  PROTECTED_CORE_FIELD_PREFIXES,
  collectProtectedCustomDetailPrefixes,
  isAssetCardLocked,
  matchesProtectedPrefix,
  resolveAssetCardLockScope,
} from './assetCardLockGuard';
import {
  assetCardSchema,
  type AssetCard,
  type AssetCardAction,
  type AssetCardAiSupplement,
  type AssetCardLockScope,
  type AssetCardMutationActor,
} from './assetCardUnionSchema';

export type PushBlockedFn = (
  op: AssetCardAction['op'],
  card: AssetCard,
  lockScope: AssetCardLockScope,
  blockedPaths: string[],
  reason: string,
) => void;

export interface SecondaryActionContext {
  actor: AssetCardMutationActor;
  options: ApplyAssetCardActionsOptions;
  pushBlocked: PushBlockedFn;
}

export type SecondaryAssetCardAction = Extract<
  AssetCardAction,
  {
    op:
      | 'set_card_lock'
      | 'accept_ai_supplement'
      | 'revert_ai_supplement'
      | 'upsert_evolution_stage'
      | 'remove_evolution_stage';
  }
>;

export function applySecondaryAssetCardAction(
  cards: AssetCard[],
  action: SecondaryAssetCardAction,
  ctx: SecondaryActionContext,
): AssetCard[] {
  const { actor, options, pushBlocked } = ctx;
  switch (action.op) {
    case 'set_card_lock': {
      const idx = cards.findIndex((c) => c.id === action.cardId);
      if (idx === -1) break;
      const existing = cards[idx];
      if (actor === 'story_sync') {
        pushBlocked(
          'set_card_lock',
          existing,
          resolveAssetCardLockScope(existing),
          ['locked'],
          `章节后台同步不允许变更卡片「${existing.name}」的防改锁状态。`,
        );
        break;
      }
      if (actor !== 'author_ui' && isAssetCardLocked(existing)) {
        const currentLockScope = resolveAssetCardLockScope(existing);
        if (!action.locked) {
          pushBlocked(
            'set_card_lock',
            existing,
            currentLockScope,
            ['locked'],
            `卡片「${existing.name}」（${existing.id}）已加锁（${currentLockScope}），禁止 AI（${actor}）解锁；仅允许作者在界面手动解锁。`,
          );
          break;
        }
        if (currentLockScope === 'full_card' && action.lockScope === 'core_identity') {
          pushBlocked(
            'set_card_lock',
            existing,
            currentLockScope,
            ['lockScope'],
            `卡片「${existing.name}」（${existing.id}）已设为整卡冻结（full_card），禁止 AI（${actor}）降级锁范围；仅允许作者在界面手动调整。`,
          );
          break;
        }
      }
      const nextCard = { ...existing } as Record<string, unknown>;
      if (action.locked) {
        nextCard.locked = true;
        nextCard.lockScope = action.lockScope ?? existing.lockScope ?? 'core_identity';
      } else {
        nextCard.locked = false;
        delete nextCard.lockScope;
        if (existing.status === 'locked') {
          nextCard.status = 'active';
        }
      }
      cards[idx] = preserveTypedLegacyFields(nextCard, assetCardSchema) as AssetCard;
      break;
    }
    case 'accept_ai_supplement': {
      const idx = cards.findIndex((c) => c.id === action.cardId);
      if (idx === -1 || actor === 'story_sync') break;
      const existing = cards[idx];
      if (existing.aiSupplement) {
        const acceptedSup: AssetCardAiSupplement = {
          ...existing.aiSupplement,
          pendingReview: false,
        };
        delete acceptedSup.previousSnapshot;
        cards[idx] = { ...existing, aiSupplement: acceptedSup };
      }
      break;
    }
    case 'revert_ai_supplement': {
      const idx = cards.findIndex((c) => c.id === action.cardId);
      if (idx === -1) break;
      const existing = cards[idx];
      if (!existing.aiSupplement) break;
      if (actor !== 'author_ui') {
        const snapshot = isPlainRecord(existing.aiSupplement.previousSnapshot)
          ? existing.aiSupplement.previousSnapshot
          : {};
        const pathsToRevert = Array.from(
          new Set<string>([
            ...(existing.aiSupplement.updatedPaths ?? []),
            ...Object.keys(snapshot),
          ]),
        );
        if (isAssetCardLocked(existing)) {
          const lockScope = resolveAssetCardLockScope(existing);
          if (existing.aiSupplement.kind === 'new_card') {
            pushBlocked(
              'revert_ai_supplement',
              existing,
              lockScope,
              ['<card_removal>'],
              `卡片「${existing.name}」（${existing.id}）已被作者加锁保护，禁止 AI（${actor}）撤回删除。`,
            );
            break;
          }
          if (lockScope === 'full_card') {
            pushBlocked(
              'revert_ai_supplement',
              existing,
              'full_card',
              pathsToRevert.length > 0 ? pathsToRevert : ['<full_card>'],
              `卡片「${existing.name}」（${existing.id}）已设为整卡冻结（full_card），禁止 AI（${actor}）撤回补充改写卡片。`,
            );
            break;
          }
          const staticPrefixes = PROTECTED_CORE_FIELD_PREFIXES[existing.type] ?? ['name'];
          const customCorePrefixes = collectProtectedCustomDetailPrefixes(
            existing,
            options.cardSchema ?? null,
            true,
          );
          const prefixes =
            customCorePrefixes.length > 0
              ? [...staticPrefixes, ...customCorePrefixes]
              : staticPrefixes;
          const blockedPaths = pathsToRevert.filter((p) => matchesProtectedPrefix(p, prefixes));
          if (blockedPaths.length > 0) {
            pushBlocked(
              'revert_ai_supplement',
              existing,
              'core_identity',
              blockedPaths,
              `卡片「${existing.name}」（${existing.id}）已锁定核心设定（core_identity），禁止 AI（${actor}）撤回受保护字段：${blockedPaths.join(', ')}。`,
            );
            break;
          }
        } else {
          const alwaysProtected = collectProtectedCustomDetailPrefixes(
            existing,
            options.cardSchema ?? null,
            false,
          );
          if (alwaysProtected.length > 0) {
            const blockedAlways = pathsToRevert.filter((p) =>
              matchesProtectedPrefix(p, alwaysProtected),
            );
            if (blockedAlways.length > 0) {
              pushBlocked(
                'revert_ai_supplement',
                existing,
                'full_card',
                blockedAlways,
                `卡片「${existing.name}」（${existing.id}）含冻结自定义字段，禁止 AI（${actor}）撤回：${blockedAlways.join(', ')}。`,
              );
              break;
            }
          }
        }
        if (actor === 'story_sync') break;
      }
      const reverted = revertCardAiSupplement(existing);
      if (reverted.kind === 'remove') return cards.filter((c) => c.id !== action.cardId);
      cards[idx] = reverted.card;
      break;
    }
    case 'upsert_evolution_stage': {
      const idx = cards.findIndex((c) => c.id === action.cardId);
      if (idx === -1) break;
      const existing = cards[idx];
      if (
        actor !== 'author_ui' &&
        isAssetCardLocked(existing) &&
        resolveAssetCardLockScope(existing) === 'full_card'
      ) {
        pushBlocked(
          'upsert_evolution_stage',
          existing,
          'full_card',
          ['evolutionStages'],
          `卡片「${existing.name}」（${existing.id}）已整卡冻结（full_card），拒绝 AI 写入阶段演化。`,
        );
        break;
      }
      const prevStages = [...(existing.evolutionStages ?? [])];
      const sIdx = prevStages.findIndex((s) => s.stageId === action.stage.stageId);
      if (
        sIdx >= 0 &&
        actor === 'story_sync' &&
        prevStages[sIdx].source === 'author' &&
        isAssetCardLocked(existing)
      ) {
        pushBlocked(
          'upsert_evolution_stage',
          existing,
          resolveAssetCardLockScope(existing),
          [`evolutionStages.${action.stage.stageId}`],
          `卡片「${existing.name}」的阶段「${action.stage.label}」由作者创建且卡片已锁定，拒绝后台同步覆写。`,
        );
        break;
      }
      if (sIdx >= 0) prevStages[sIdx] = action.stage;
      else prevStages.push(action.stage);
      cards[idx] = { ...existing, evolutionStages: prevStages };
      break;
    }
    case 'remove_evolution_stage': {
      const idx = cards.findIndex((c) => c.id === action.cardId);
      if (idx === -1) break;
      const existing = cards[idx];
      if (
        actor !== 'author_ui' &&
        isAssetCardLocked(existing) &&
        resolveAssetCardLockScope(existing) === 'full_card'
      ) {
        pushBlocked(
          'remove_evolution_stage',
          existing,
          'full_card',
          ['evolutionStages'],
          `卡片「${existing.name}」（${existing.id}）已整卡冻结（full_card），拒绝 AI 删除阶段演化。`,
        );
        break;
      }
      if (existing.evolutionStages) {
        const targetStage = existing.evolutionStages.find((s) => s.stageId === action.stageId);
        if (targetStage && actor === 'story_sync' && targetStage.source === 'author') {
          pushBlocked(
            'remove_evolution_stage',
            existing,
            resolveAssetCardLockScope(existing),
            [`evolutionStages.${action.stageId}`],
            `禁止后台同步删除作者手建阶段「${targetStage.label}」。`,
          );
          break;
        }
        cards[idx] = {
          ...existing,
          evolutionStages: existing.evolutionStages.filter((s) => s.stageId !== action.stageId),
        };
      }
      break;
    }
  }
  return cards;
}
