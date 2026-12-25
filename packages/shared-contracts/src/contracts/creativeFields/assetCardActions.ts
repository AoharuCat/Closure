import { preserveTypedLegacyFields } from '../legacy-fields';
import {
  type ApplyAssetCardActionsGuardResult,
  type ApplyAssetCardActionsOptions,
  type BlockedAssetCardMutation,
  type IgnoredAssetCardUnknownFields,
  type StrippedAssetCardMutation,
  buildFieldUpdateAiSupplement,
  collectAssetCardStrippedFields,
} from './assetCardActionsHelpers';
import {
  checkLockedCardMutation,
  isAssetCardLocked,
  resolveAssetCardLockScope,
} from './assetCardLockGuard';
import { applySecondaryAssetCardAction } from './assetCardSecondaryActions';
import {
  assetCardSchema,
  type AssetCard,
  type AssetCardAction,
  type AssetCardAiSupplement,
  type AssetCardAiSupplementSource,
  type AssetCardLockScope,
  type AssetCardMutationActor,
} from './assetCardUnionSchema';

export {
  type ApplyAssetCardActionsGuardResult,
  type ApplyAssetCardActionsOptions,
  type BlockedAssetCardMutation,
  type IgnoredAssetCardUnknownFields,
  type StrippedAssetCardMutation,
  collectAssetCardStrippedFields,
} from './assetCardActionsHelpers';

/**
 * 带单卡锁守卫与 `[AI 补充]` 自动溯源打标的资产卡动作投影器（纯函数）。
 */
export function applyAssetCardActionsWithGuard(
  current: AssetCard[],
  actions: AssetCardAction[],
  options: ApplyAssetCardActionsOptions = {},
): ApplyAssetCardActionsGuardResult {
  const actor: AssetCardMutationActor = options.actor ?? 'author_ui';
  const timestamp = options.now ?? new Date().toISOString();
  let cards = [...current];
  const blocked: BlockedAssetCardMutation[] = [];
  const stripped: StrippedAssetCardMutation[] = [];
  const ignoredUnknownFields: IgnoredAssetCardUnknownFields[] = [];
  const pushBlocked = (
    op: AssetCardAction['op'],
    card: AssetCard,
    lockScope: AssetCardLockScope,
    blockedPaths: string[],
    reason: string,
  ) =>
    blocked.push({
      blocked: true,
      code: 'LOCKED_CARD_PROTECTED',
      op,
      cardId: card.id,
      cardName: card.name,
      lockScope,
      blockedPaths,
      reason,
    });
  const pushIgnored = (cardId: string, cardName: string, ignoredPaths: string[]) => {
    if (ignoredPaths.length > 0) ignoredUnknownFields.push({ cardId, cardName, ignoredPaths });
  };
  const makeAiStamp = (source: AssetCardAiSupplementSource): AssetCardAiSupplement => ({
    pendingReview: true,
    kind: 'new_card',
    source,
    ...(options.sourceChapterRef !== undefined
      ? { sourceChapterRef: options.sourceChapterRef }
      : {}),
    ...(options.sourceChapterDisplayNumber !== undefined
      ? { sourceChapterDisplayNumber: options.sourceChapterDisplayNumber }
      : {}),
    updatedAt: timestamp,
  });

  for (const action of actions) {
    switch (action.op) {
      case 'add_card': {
        const idx = cards.findIndex((c) => c.id === action.card.id);
        if (idx !== -1) break;
        if (actor === 'agent_tool' || actor === 'story_sync') {
          const rawCard = action.card as unknown as Record<string, unknown>;
          const hadLegacy =
            Object.hasOwn(rawCard, 'legacyFields') && rawCard.legacyFields !== undefined;
          const { legacyFields: _lf, ...cardWithoutLegacy } = rawCard;
          const parsedAdd = assetCardSchema.safeParse(cardWithoutLegacy);
          const strippedAdd = parsedAdd.success
            ? collectAssetCardStrippedFields(cardWithoutLegacy, parsedAdd.data)
            : [];
          pushIgnored(action.card.id, action.card.name, [
            ...new Set([...(hadLegacy ? ['legacyFields'] : []), ...strippedAdd]),
          ]);
          const baseCard = (parsedAdd.success ? parsedAdd.data : cardWithoutLegacy) as AssetCard;
          cards.push({ ...baseCard, aiSupplement: makeAiStamp(actor) });
        } else {
          cards.push(action.card);
        }
        break;
      }
      case 'update_card': {
        const idx = cards.findIndex((c) => c.id === action.cardId);
        if (idx === -1) break;
        const existing = cards[idx];
        const check = checkLockedCardMutation(existing, action.patch, actor, {
          cardSchema: options.cardSchema,
        });
        if (check.blocked) {
          pushBlocked(
            'update_card',
            existing,
            check.lockScope ?? resolveAssetCardLockScope(existing),
            check.blockedPaths,
            check.reason ?? '受锁定保护',
          );
          break;
        }
        if (check.strippedPaths.length > 0) {
          stripped.push({
            cardId: existing.id,
            cardName: existing.name,
            lockScope: check.lockScope ?? 'core_identity',
            strippedPaths: check.strippedPaths,
            appliedPaths: check.allowedPaths,
          });
        }
        const patchHadLegacy =
          Object.hasOwn(action.patch, 'legacyFields') && action.patch.legacyFields !== undefined;
        const { id: _id, type: _type, ...rawCleanPatch } = action.patch;
        const effectivePatch = actor === 'author_ui' ? rawCleanPatch : check.sanitizedPatch;
        if (actor !== 'author_ui' && Object.keys(effectivePatch).length === 0) {
          if (patchHadLegacy) pushIgnored(existing.id, existing.name, ['legacyFields']);
          break;
        }
        let mergedRaw: Record<string, unknown> = { ...existing, ...effectivePatch };
        if (actor !== 'author_ui') {
          // Keep existing.legacyFields strictly read-only for AI mutations so extra non-schema
          // patch keys never trigger authorDomainField's card-legacyFields-readonly guard.
          if (existing.legacyFields !== undefined) {
            mergedRaw.legacyFields = structuredClone(existing.legacyFields);
          } else {
            delete mergedRaw.legacyFields;
          }
          const parsedUpdate = assetCardSchema.safeParse(mergedRaw);
          const strippedPaths = parsedUpdate.success
            ? collectAssetCardStrippedFields(mergedRaw, parsedUpdate.data)
            : [];
          const ignoredPaths = [
            ...new Set([...(patchHadLegacy ? ['legacyFields'] : []), ...strippedPaths]),
          ];
          pushIgnored(existing.id, existing.name, ignoredPaths);
          const appliedPaths =
            ignoredPaths.length > 0
              ? check.allowedPaths.filter(
                  (p) =>
                    !ignoredPaths.some(
                      (ig) => p === ig || p.startsWith(`${ig}.`) || p.startsWith(`${ig}[`),
                    ),
                )
              : check.allowedPaths;
          const nextSup =
            appliedPaths.length > 0
              ? buildFieldUpdateAiSupplement(existing, appliedPaths, actor, options, timestamp)
              : existing.aiSupplement;
          cards[idx] = {
            ...(parsedUpdate.success ? parsedUpdate.data : mergedRaw),
            ...(nextSup !== undefined ? { aiSupplement: nextSup } : {}),
          } as AssetCard;
          break;
        }
        if (existing.aiSupplement?.pendingReview && existing.aiSupplement.kind === 'field_update') {
          const editedSet = new Set(check.allowedPaths);
          const remaining = (existing.aiSupplement.updatedPaths ?? []).filter(
            (p) => !editedSet.has(p),
          );
          mergedRaw = {
            ...mergedRaw,
            aiSupplement:
              remaining.length === 0
                ? {
                    ...existing.aiSupplement,
                    pendingReview: false,
                    updatedPaths: [],
                    previousSnapshot: undefined,
                  }
                : { ...existing.aiSupplement, updatedPaths: remaining },
          };
        }
        cards[idx] = preserveTypedLegacyFields(mergedRaw, assetCardSchema) as AssetCard;
        break;
      }
      case 'remove_card': {
        const idx = cards.findIndex((c) => c.id === action.cardId);
        if (idx === -1) break;
        const existing = cards[idx];
        if (actor !== 'author_ui' && isAssetCardLocked(existing)) {
          const lockScope = resolveAssetCardLockScope(existing);
          pushBlocked(
            'remove_card',
            existing,
            lockScope,
            ['<card_removal>'],
            `卡片「${existing.name}」（${existing.id}）已加锁（${lockScope}），禁止 AI 删除。`,
          );
          break;
        }
        cards = cards.filter((c) => c.id !== action.cardId);
        break;
      }
      default:
        cards = applySecondaryAssetCardAction(cards, action, { actor, options, pushBlocked });
        break;
    }
  }

  return {
    cards,
    blocked,
    stripped,
    hasBlocked: blocked.length > 0,
    ...(ignoredUnknownFields.length > 0 ? { ignoredUnknownFields } : {}),
  };
}

/**
 * 把 bounded actions 投影到当前 asset_cards → 新 full cards。纯函数（无副作用，mirror
 * applySceneGraphActions / applyPromiseActions）。
 *
 * 默认 `actor: 'author_ui'` 与原 2 参数调用 100% 向后兼容；支持可选 `options` 转发至
 * `applyAssetCardActionsWithGuard`。
 */
export function applyAssetCardActions(
  current: AssetCard[],
  actions: AssetCardAction[],
  options?: ApplyAssetCardActionsOptions,
): AssetCard[] {
  return applyAssetCardActionsWithGuard(current, actions, options).cards;
}
