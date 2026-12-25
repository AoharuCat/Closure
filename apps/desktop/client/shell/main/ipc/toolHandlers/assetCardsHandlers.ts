/**
 * Bounded creative-field projection. Formal landing uses the native occurrence,
 * immutable source basis, actual author grant and held project lock. Model flags
 * select no authority; post-write failures remain possible partial effects.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import type { ToolHandler, ToolExecuteResponse } from './types';
import {
  PROTECTED_CORE_FIELD_PREFIXES,
  applyAssetCardActionsWithGuard,
  assertScenePlanStateUnchanged,
  assetCardActionSchema,
  assetCardsSchema,
  buildCascadeCleanupForCard,
  collectAssetCardStrippedFields,
  isAdultOnlyAssetCard,
  isAssetCardLocked,
  projectDocumentSchema,
  resolveAssetCardLockScope,
  scanDeleteImpactForCard,
  validateDetailsAgainstCardSchema,
  type AssetCard,
  type AssetCardAction,
  type BlockedAssetCardMutation,
  type CardDetailValidationIssue,
  type CardSchemaSpec,
  type CreativeFieldKey,
  type DeleteImpactProjectSnapshot,
  type DeleteImpactScanSummary,
  type IgnoredAssetCardUnknownFields,
  type NameAuditCardSummary,
  type NameAuditWarning,
  type NativeReadContext,
} from '@closure/shared-contracts';
import { auditCandidateCharacterName } from '@closure/shared-contracts/agent-tools';
import { isProjectLockHeld, withProjectLock } from '../../fs/projectWriteLock';
import { prepareAuthorDomainField } from '../../sync/authorDomainField';
import {
  assertNativeChapterSourceCurrent,
  nativeChapterCreativeMutations,
  nativeChapterSourceMutationSchema,
  readNativeChapterProjectDocumentWithSha,
} from '../../runtime/nativeChapterSourceReceipt';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '../../core/showcaseExecutionPolicy';
import { effectApplied } from './effectEvidence';
import { applyNativeCreativeField } from './nativeCreativeFieldApply';
import { readCardSchemaOptionalSync } from './cardSchemaAndGraphHandlers';
import {
  hasAdultRestrictedTextContent,
  isRestrictedJsonRecord,
} from '../../core/restrictedBlockSanitizer';
import { getLogger } from '../../logger';

const ADULT_PRUNE_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;
const DUAL_TRACK_DENIED_MESSAGE =
  '资产卡更新被拒 [dual-track-adult-write-denied]：当前全龄/公开轨道禁止访问或写入受限资产卡内容，整批操作已拦截且未做任何改动。';

function isExistingAdultCard(
  rec: Record<string, unknown>,
  cardSchema: CardSchemaSpec | null,
): boolean {
  return isAdultOnlyAssetCard(rec, cardSchema) || isRestrictedJsonRecord(rec, ADULT_PRUNE_OPTS);
}

function hasRestrictedAdultTextInValue(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || value === undefined) return false;
  if (typeof value === 'string') return hasAdultRestrictedTextContent(value);
  if (Array.isArray(value))
    return value.some((item) => hasRestrictedAdultTextInValue(item, depth + 1));
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (isRestrictedJsonRecord(rec, ADULT_PRUNE_OPTS)) return true;
    return Object.values(rec).some((v) => hasRestrictedAdultTextInValue(v, depth + 1));
  }
  return false;
}

function isNonEmptyAdultFieldVal(v: unknown): boolean {
  return v != null && v !== '' && !(Array.isArray(v) && v.length === 0);
}

function hasAdultCustomFieldInContainers(
  rec: Record<string, unknown>,
  adultKeys: readonly string[],
): boolean {
  const buckets: unknown[] = [rec.details, rec.customDetailOverrides, rec.fieldOverrides];
  if (Array.isArray(rec.evolutionStages)) {
    for (const st of rec.evolutionStages) {
      if (st && typeof st === 'object' && !Array.isArray(st)) {
        const s = st as Record<string, unknown>;
        buckets.push(s.details, s.customDetailOverrides, s.fieldOverrides);
      }
    }
  }
  return buckets.some((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const b = raw as Record<string, unknown>;
    const nested =
      b.details && typeof b.details === 'object' && !Array.isArray(b.details)
        ? (b.details as Record<string, unknown>)
        : undefined;
    return adultKeys.some(
      (k) =>
        isNonEmptyAdultFieldVal(b[k]) ||
        isNonEmptyAdultFieldVal(b[`details.${k}`]) ||
        Boolean(nested && isNonEmptyAdultFieldVal(nested[k])),
    );
  });
}

function isAdultCardOrPayload(value: unknown, cardSchema: CardSchemaSpec | null): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (isExistingAdultCard(rec, cardSchema)) return true;
  const adultKeys = Array.isArray(cardSchema?.customFields)
    ? cardSchema.customFields
        .filter((d) => d.adultOnly === true && typeof d.key === 'string' && d.key)
        .map((d) => d.key)
    : [];
  if (adultKeys.length > 0 && hasAdultCustomFieldInContainers(rec, adultKeys)) return true;
  return hasRestrictedAdultTextInValue(rec);
}

type AssetCardsReadResult =
  | {
      status: 'absent' | 'ok';
      cards: AssetCard[];
      hasNarrativeDomain: boolean;
      doc: Record<string, unknown>;
    }
  | { status: 'corrupt'; reason: string };

function normalizeRawAction(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  const cardIdOps = new Set([
    'update_card',
    'remove_card',
    'set_card_lock',
    'accept_ai_supplement',
    'revert_ai_supplement',
  ]);
  if (typeof obj.op !== 'string' || !cardIdOps.has(obj.op)) return raw;
  const next: Record<string, unknown> = { ...obj };
  if (typeof next.cardId !== 'string' && typeof next.id === 'string') next.cardId = next.id;
  if (
    obj.op === 'set_card_lock' &&
    typeof next.locked !== 'boolean' &&
    typeof next.lockScope === 'string'
  )
    next.locked = true;
  return next;
}

function parseRawActionList(rawActions: unknown): unknown[] {
  if (Array.isArray(rawActions)) return rawActions.map(normalizeRawAction);
  if (typeof rawActions === 'string' && rawActions.trim().startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(rawActions.trim());
      if (Array.isArray(parsed)) return parsed.map(normalizeRawAction);
    } catch {
      /* Leave non-JSON strings to fail cleanly downstream. */
    }
  }
  return [];
}

/** Read current asset_cards: `absent` -> [], `corrupt` -> refuse incremental edits. */
async function readAssetCards(projectDir: string): Promise<AssetCardsReadResult> {
  let doc: Record<string, unknown> | null;
  try {
    const { loadProject } = await import('../../sync');
    doc = loadProject(projectDir) as Record<string, unknown> | null;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: reason, projectDir }, '[asset_cards] loadProject threw');
    return { status: 'corrupt', reason: `项目设定文件加载失败：${reason}` };
  }

  if (doc === null) {
    return {
      status: 'corrupt',
      reason: '项目设定文件无法读取（可能损坏或缺失）；为安全起见拒绝暂存资产卡的增量编辑',
    };
  }

  const hasNarrativeDomain = doc.narrative_domain != null;
  const raw = doc.asset_cards;
  if (raw == null) return { status: 'absent', cards: [], hasNarrativeDomain, doc };

  const validated = assetCardsSchema.safeParse(raw);
  if (!validated.success) {
    const reason = validated.error.message;
    getLogger().warn({ err: reason, projectDir }, '[asset_cards] field is schema-invalid');
    return { status: 'corrupt', reason: `资产卡字段数据校验失败：${reason}` };
  }
  return { status: 'ok', cards: validated.data, hasNarrativeDomain, doc };
}

type ProjectedCardsFailure = {
  ok: false;
  message: string;
  code?:
    | 'LOCKED_CARD_PROTECTED'
    | 'CUSTOM_DETAILS_SCHEMA_INVALID'
    | 'DUAL_TRACK_ADULT_WRITE_DENIED';
  blocked?: BlockedAssetCardMutation[];
  validationIssues?: CardDetailValidationIssue[];
};

function buildCardErrorResult(
  failure: ProjectedCardsFailure,
  opts?: { forceIsError?: boolean; failedNoEffect?: boolean },
): ToolExecuteResponse {
  const isDualTrack = failure.code === 'DUAL_TRACK_ADULT_WRITE_DENIED';
  const isError = opts?.forceIsError || isDualTrack;
  return {
    title: 'asset_cards_update',
    output: failure.message,
    ...(isError ? { isError: true } : {}),
    ...(failure.code || opts?.failedNoEffect
      ? {
          metadata: {
            ok: false,
            applied: false,
            ...(opts?.failedNoEffect
              ? { nativeLeafDisposition: { status: 'failed-no-effect' } }
              : { isError: true }),
            ...(failure.code ? { code: failure.code } : {}),
            ...(isDualTrack ? { reason: 'dual-track-adult-write-denied' } : {}),
            ...(failure.blocked ? { blocked: failure.blocked } : {}),
            ...(failure.validationIssues ? { issues: failure.validationIssues } : {}),
          },
        }
      : {}),
  };
}

function collectRawYamlHiddenAdultCardIds(
  projectDir: string,
  cardSchema: CardSchemaSpec | null,
): Set<string> {
  const ids = new Set<string>();
  try {
    const yamlPath = path.resolve(projectDir, 'project.yaml');
    if (!existsSync(yamlPath)) return ids;
    const rawDoc = yaml.parse(readFileSync(yamlPath, 'utf-8').replace(/^\uFEFF/, '')) as Record<
      string,
      unknown
    > | null;
    for (const raw of Array.isArray(rawDoc?.asset_cards) ? rawDoc.asset_cards : []) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const rec = raw as Record<string, unknown>;
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      if (id && isExistingAdultCard(rec, cardSchema)) ids.add(id);
    }
  } catch {
    /* unreadable/mocked project */
  }
  return ids;
}

function isRawActionAdultPayload(rawAction: unknown, cardSchema: CardSchemaSpec | null): boolean {
  if (!rawAction || typeof rawAction !== 'object' || Array.isArray(rawAction)) return false;
  const obj = rawAction as Record<string, unknown>;
  return (
    (obj.op === 'add_card' && isAdultCardOrPayload(obj.card, cardSchema)) ||
    (obj.op === 'update_card' && isAdultCardOrPayload(obj.patch, cardSchema)) ||
    (obj.op === 'upsert_evolution_stage' && isAdultCardOrPayload(obj.stage, cardSchema))
  );
}

export interface AssetCardNamingWarningEntry extends NameAuditWarning {
  cardId: string;
  cardName: string;
}

function toCharacterNameAuditSummary(
  card: Extract<AssetCard, { type: 'character' }>,
): NameAuditCardSummary {
  const aliases = [
    ...new Set(
      [...(card.basics?.aliases ?? []), ...(card.namingProfile?.deprecatedNames ?? [])]
        .filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
        .map((a) => a.trim()),
    ),
  ];
  const tier = card.namingProfile?.tier ?? card.characterTier;
  const etymology = card.namingProfile?.etymology;
  return {
    id: card.id,
    name: card.name,
    ...(aliases.length > 0 ? { aliases } : {}),
    ...(tier ? { tier } : {}),
    ...(etymology ? { etymology } : {}),
  };
}

function collectCharacterNamingWarnings(
  beforeCards: readonly AssetCard[],
  afterCards: readonly AssetCard[],
  actions: readonly AssetCardAction[],
  hiddenAdultCardIds: ReadonlySet<string>,
): AssetCardNamingWarningEntry[] {
  const beforeById = new Map<string, AssetCard>(beforeCards.map((c) => [c.id, c]));
  const afterById = new Map<string, AssetCard>(afterCards.map((c) => [c.id, c]));
  const candidateIds = new Set<string>();
  for (const action of actions) {
    if (action.op === 'add_card' && action.card.type === 'character') {
      candidateIds.add(action.card.id);
    } else if (action.op === 'update_card' && typeof action.patch.name === 'string') {
      const before = beforeById.get(action.cardId);
      const after = afterById.get(action.cardId);
      if (after?.type === 'character' && (!before || before.name.trim() !== after.name.trim())) {
        candidateIds.add(action.cardId);
      }
    }
  }
  if (candidateIds.size === 0) return [];
  const visibleCharacterSummaries = afterCards
    .filter(
      (c): c is Extract<AssetCard, { type: 'character' }> =>
        c.type === 'character' && !hiddenAdultCardIds.has(c.id),
    )
    .map(toCharacterNameAuditSummary);
  const allWarnings: AssetCardNamingWarningEntry[] = [];
  for (const cardId of candidateIds) {
    if (hiddenAdultCardIds.has(cardId)) continue;
    const card = afterById.get(cardId);
    if (!card || card.type !== 'character') continue;
    const audit = auditCandidateCharacterName(card.name, visibleCharacterSummaries, {
      selfCardId: card.id,
      etymology: card.namingProfile?.etymology,
      tier: card.namingProfile?.tier ?? card.characterTier,
    });
    for (const warning of audit.warnings) {
      allWarnings.push({ ...warning, cardId: card.id, cardName: card.name });
    }
  }
  return allWarnings;
}

function formatNamingWarnings(warnings: readonly AssetCardNamingWarningEntry[]): string {
  if (warnings.length === 0) return '';
  const lines = warnings.map((w) => `- [${w.severity}/${w.code}] 「${w.cardName}」：${w.message}`);
  return `\n[命名体检提示]（非阻断软提醒，角色卡已保留）：\n${lines.join('\n')}`;
}

function formatIgnoredUnknownFields(entries: readonly IgnoredAssetCardUnknownFields[]): string {
  if (entries.length === 0) return '';
  const detail = entries
    .map((e) => `「${e.cardName}」(${e.cardId})：${e.ignoredPaths.join(', ')}`)
    .join('；');
  return `\n注：已忽略以下非 schema 字段（未写入 legacyFields）：${detail}。如需保留可改写至合法字段（如 details / isolationAnchors）。`;
}

function mergeIgnoredUnknownFields(
  fromGuard: readonly IgnoredAssetCardUnknownFields[],
  actions: readonly AssetCardAction[],
  rawActionList?: readonly unknown[],
): IgnoredAssetCardUnknownFields[] {
  const byCard = new Map<string, { cardName: string; paths: Set<string> }>();
  const add = (cardId: string, cardName: string, paths: readonly string[]) => {
    if (paths.length === 0) return;
    const entry = byCard.get(cardId) ?? { cardName, paths: new Set<string>() };
    for (const p of paths) entry.paths.add(p);
    byCard.set(cardId, entry);
  };
  for (const item of fromGuard) add(item.cardId, item.cardName, item.ignoredPaths);
  if (rawActionList) {
    actions.forEach((action, index) => {
      if (action.op !== 'add_card') return;
      const raw = rawActionList[index];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const rawCard = (raw as Record<string, unknown>).card;
      add(action.card.id, action.card.name, collectAssetCardStrippedFields(rawCard, action.card));
    });
  }
  return [...byCard.entries()].map(([cardId, v]) => ({
    cardId,
    cardName: v.cardName,
    ignoredPaths: [...v.paths],
  }));
}

type ProjectedCardsOk = {
  ok: true;
  cards: AssetCard[];
  strippedRelationshipCards: string[];
  deleteImpacts: DeleteImpactScanSummary[];
  removedCardIds: string[];
  namingWarnings: AssetCardNamingWarningEntry[];
  ignoredUnknownFields: IgnoredAssetCardUnknownFields[];
  doc: Record<string, unknown>;
};

async function computeProjectedCards(
  projectDir: string,
  actions: AssetCardAction[],
  readContext?: NativeReadContext,
  rawActionList?: readonly unknown[],
): Promise<ProjectedCardsOk | ProjectedCardsFailure> {
  const readResult = await readAssetCards(projectDir);
  if (readResult.status === 'corrupt') {
    return {
      ok: false,
      message: `资产卡更新被拒：${readResult.reason}。请先在项目设定文件中修复或移除损坏的 asset_cards，再重新提交增量编辑。`,
    };
  }
  const current = readResult.cards; // 'absent' -> fresh empty; 'ok' -> loaded cards
  let cardSchema: CardSchemaSpec | null = null;
  try {
    cardSchema = readCardSchemaOptionalSync(projectDir);
  } catch {
    /* absent/unreadable */
  }
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir }) &&
    resolveProjectEffectiveRatingTrack(projectDir, { readContext }).allowAdult;
  const dualTrackDenied: ProjectedCardsFailure = {
    ok: false,
    code: 'DUAL_TRACK_ADULT_WRITE_DENIED',
    message: DUAL_TRACK_DENIED_MESSAGE,
  };
  const hiddenAdultCardIds = new Set<string>();
  if (!allowAdult) {
    for (const id of collectRawYamlHiddenAdultCardIds(projectDir, cardSchema))
      hiddenAdultCardIds.add(id);
    for (const card of current) {
      if (isExistingAdultCard(card as Record<string, unknown>, cardSchema))
        hiddenAdultCardIds.add(card.id);
    }
    if (rawActionList?.some((raw) => isRawActionAdultPayload(raw, cardSchema))) {
      return dualTrackDenied;
    }
    for (const action of actions) {
      const targetId = action.op === 'add_card' ? action.card.id : action.cardId;
      if (
        hiddenAdultCardIds.has(targetId) ||
        (action.op === 'add_card' && isAdultCardOrPayload(action.card, cardSchema)) ||
        (action.op === 'update_card' && isAdultCardOrPayload(action.patch, cardSchema)) ||
        (action.op === 'upsert_evolution_stage' && isAdultCardOrPayload(action.stage, cardSchema))
      ) {
        return dualTrackDenied;
      }
    }
  }

  const availableState = new Map(
    current.map((card) => [
      card.id,
      {
        locked: isAssetCardLocked(card),
        isNewAiCard: card.aiSupplement?.kind === 'new_card',
        name: card.name,
        lockScope: resolveAssetCardLockScope(card),
      },
    ]),
  );
  const unlockBlocked: BlockedAssetCardMutation[] = [];
  for (const action of actions) {
    if (action.op === 'add_card') {
      if (current.some((c) => c.id === action.card.id) || availableState.has(action.card.id)) {
        return {
          ok: false,
          message: `资产卡更新被拒：add_card 的 id "${action.card.id}" 已存在。请改用 update_card（cardId + patch）修改它，或另选一个新 id。`,
        };
      }
      availableState.set(action.card.id, {
        locked: isAssetCardLocked(action.card),
        isNewAiCard: true,
        name: action.card.name,
        lockScope: resolveAssetCardLockScope(action.card),
      });
    } else if (action.op === 'remove_card') {
      const state = availableState.get(action.cardId);
      if (state && !state.locked) {
        availableState.delete(action.cardId);
      }
    } else {
      const state = availableState.get(action.cardId);
      if (!state) {
        return {
          ok: false,
          message: `资产卡更新被拒：${action.op} 的目标 "${action.cardId}" 在已接纳的项目卡及本批前序操作后的卡列表中不存在。整批未做改动，也未生成替换提议。尚未接纳的卡请将全部卡的完整内容和本次细节放进同一批完整提议：先 add_card，需要补充时再依次 update_card，交由作者审阅。`,
        };
      }
      if (action.op === 'set_card_lock') {
        if (action.locked === false) {
          // P0-03 hard invariant: `agent_tool` is NEVER allowed to unlock a card via
          // `set_card_lock(locked: false)` — prevents single-batch unlock + mutate/remove bypass.
          unlockBlocked.push({
            blocked: true,
            code: 'LOCKED_CARD_PROTECTED',
            op: 'set_card_lock',
            cardId: action.cardId,
            cardName: state.name,
            lockScope: state.lockScope,
            blockedPaths: ['locked'],
            reason: `AI 工具（agent_tool）禁止解除设定卡「${state.name}」的防改锁；解锁操作仅允许作者在设定界面手动执行。`,
          });
        } else {
          state.locked = true;
          state.lockScope = action.lockScope ?? state.lockScope;
        }
      } else if (action.op === 'accept_ai_supplement') {
        state.isNewAiCard = false;
      } else if (action.op === 'revert_ai_supplement' && state.isNewAiCard && !state.locked) {
        availableState.delete(action.cardId);
      }
    }
  }

  const formatBlocked = (list: readonly BlockedAssetCardMutation[]) =>
    list
      .map(
        (b) =>
          `- 卡片「${b.cardName}」（id: ${b.cardId}，锁定范围: ${b.lockScope}，受保护路径: ${b.blockedPaths.join(', ')}）：${b.reason}`,
      )
      .join('\n');
  if (unlockBlocked.length > 0) {
    return {
      ok: false,
      code: 'LOCKED_CARD_PROTECTED',
      blocked: unlockBlocked,
      message:
        `资产卡更新被拒 [LOCKED_CARD_PROTECTED]：AI 工具禁止调用 set_card_lock(locked: false) 解除设定卡锁定，整批操作已拦截且未做任何改动。\n` +
        `${formatBlocked(unlockBlocked)}\n` +
        `指引：设定卡解锁只能由作者在设定面板中手动操作；AI 严禁在同批或单独请求中先解锁再修改/删除已锁定的设定卡。`,
    };
  }

  const guardResult = applyAssetCardActionsWithGuard(current, actions, {
    actor: 'agent_tool',
    cardSchema,
  });
  if (guardResult.hasBlocked) {
    return {
      ok: false,
      code: 'LOCKED_CARD_PROTECTED',
      blocked: guardResult.blocked,
      message:
        `资产卡更新被拒 [LOCKED_CARD_PROTECTED]：命中已锁定的受保护设定卡，整批操作已拦截且未做任何改动。\n` +
        `${formatBlocked(guardResult.blocked)}\n` +
        `指引：核心锚点锁（core_identity）下禁止删卡或改动核心字段（${PROTECTED_CORE_FIELD_PREFIXES.character.join(', ')}），仅允许用 update_card 补充 details / tags 等动态备注字段；整卡锁（full_card）下禁止任何修改或删除。AI 严禁调用 set_card_lock(locked: false) 解锁设定卡，仅允许作者在设定面板手动解锁。`,
    };
  }

  const rawProjected = guardResult.cards;
  const strippedRelationshipCards: string[] = [];
  const projected = readResult.hasNarrativeDomain
    ? rawProjected.map((card) => {
        if (Array.isArray(card.relationships) && card.relationships.length > 0) {
          strippedRelationshipCards.push(card.name || card.id);
          return { ...card, relationships: [] };
        }
        return card;
      })
    : rawProjected;

  // Trust-boundary defense: a patch can merge into a schema-INVALID card (e.g.
  // name: '' or a malformed typed sub-object). Surface the rejection to the LLM
  // rather than letting an invalid card enter the patch flow (UI parse would
  // swallow it → persist invalid data → loadProject corrupt-backup trap).
  const validated = assetCardsSchema.safeParse(projected);
  if (!validated.success) {
    return {
      ok: false,
      message: `资产卡更新被拒：投影后的卡数据校验失败（${validated.error.message}）。add_card 须携带完整卡（id + type + name 必填），update_card 的 patch 须可合并进合法卡。`,
    };
  }

  // Validate touched cards' dual-track compliance and custom `details` against active card-schema.yaml
  const touchedCardIds = new Set<string>();
  for (const action of actions) {
    if (action.op === 'add_card') touchedCardIds.add(action.card.id);
    else if (
      action.op === 'update_card' ||
      action.op === 'upsert_evolution_stage' ||
      action.op === 'remove_evolution_stage'
    ) {
      touchedCardIds.add(action.cardId);
    }
  }
  if (!allowAdult) {
    for (const card of validated.data) {
      if (touchedCardIds.has(card.id) && isAdultCardOrPayload(card, cardSchema)) {
        return dualTrackDenied;
      }
    }
  }
  const allIssues: Array<{ cardId: string; cardName: string; issue: CardDetailValidationIssue }> =
    [];
  for (const card of validated.data) {
    if (!touchedCardIds.has(card.id)) continue;
    const detailCheck = validateDetailsAgainstCardSchema(cardSchema, card, validated.data);
    if (!detailCheck.valid) {
      for (const issue of detailCheck.issues) {
        allIssues.push({ cardId: card.id, cardName: card.name, issue });
      }
    }
  }
  if (allIssues.length > 0) {
    return {
      ok: false,
      code: 'CUSTOM_DETAILS_SCHEMA_INVALID',
      validationIssues: allIssues.map((x) => x.issue),
      message:
        `资产卡更新被拒 [CUSTOM_DETAILS_SCHEMA_INVALID]：自定义字段校验未通过（整批未改动）：\n` +
        allIssues
          .map(
            (x) =>
              `- 「${x.cardName}」(${x.cardId}) details.${x.issue.key} [${x.issue.code}]: ${x.issue.message}`,
          )
          .join('\n'),
    };
  }

  const removedCardIds = [
    ...new Set(
      actions
        .filter((a): a is Extract<AssetCardAction, { op: 'remove_card' }> => a.op === 'remove_card')
        .map((a) => a.cardId)
        .filter((id) => current.some((c) => c.id === id)),
    ),
  ];
  const impactDoc: DeleteImpactProjectSnapshot =
    !allowAdult && hiddenAdultCardIds.size > 0
      ? ({
          ...readResult.doc,
          asset_cards: current.filter((c) => !hiddenAdultCardIds.has(c.id)),
        } as DeleteImpactProjectSnapshot)
      : (readResult.doc as DeleteImpactProjectSnapshot);
  const deleteImpacts: DeleteImpactScanSummary[] = [];
  for (const cardId of removedCardIds) {
    const impact = scanDeleteImpactForCard(impactDoc, cardId);
    if (impact.totalCount > 0) deleteImpacts.push(impact);
  }

  const namingWarnings = collectCharacterNamingWarnings(
    current,
    validated.data,
    actions,
    hiddenAdultCardIds,
  );
  const ignoredUnknownFields = mergeIgnoredUnknownFields(
    guardResult.ignoredUnknownFields ?? [],
    actions,
    rawActionList,
  );

  return {
    ok: true,
    cards: validated.data,
    strippedRelationshipCards,
    deleteImpacts,
    removedCardIds,
    namingWarnings,
    ignoredUnknownFields,
    doc: readResult.doc,
  };
}

const CARD_CASCADE_SIBLING_FIELDS: readonly CreativeFieldKey[] = [
  'scene_graph',
  'relationship_graph',
  'emotion_curve',
  'growth_curve',
  'promise_registry',
  'episode_outlines',
];

function formatCardDeleteImpacts(impacts: readonly DeleteImpactScanSummary[]): string {
  if (impacts.length === 0) return '';
  const labels: Array<[keyof DeleteImpactScanSummary['counts'], string, string]> = [
    ['scene_graph', 'scene_graph', '处'],
    ['relationshipGraph', 'relationship_graph', '处'],
    ['emotionCurvePoints', 'emotion_curve.points', '个'],
    ['growthCurve', 'growth_curve', '条'],
    ['promiseArrangements', 'promise_registry.arrangements', '条'],
    ['promiseBeats', 'promise_registry.beats', '条'],
    ['episodeOutlines', 'episode_outlines', '处'],
    ['assetCards', 'asset_cards', '处'],
  ];
  const lines = impacts.map((impact) => {
    const parts = labels
      .filter(([k]) => impact.counts[k] > 0)
      .map(([k, label, unit]) => `${label} ${impact.counts[k]} ${unit}`);
    return `- 设定卡 ${impact.targetId}（共 ${impact.totalCount} 处引用）：${parts.join('、') || '关联引用'}`;
  });
  return `\n受影响下游引用清单：\n${lines.join('\n')}`;
}

function buildCardCascadeCleanupResult(
  doc: Record<string, unknown>,
  projectedCards: AssetCard[],
  removedCardIds: readonly string[],
): {
  cleanedCards: AssetCard[];
  siblingPatches: Array<{ field: CreativeFieldKey; data: unknown }>;
} {
  if (removedCardIds.length === 0) return { cleanedCards: projectedCards, siblingPatches: [] };
  const working: Record<string, unknown> = structuredClone(doc);
  working.asset_cards = structuredClone(projectedCards);
  const touched = new Set<CreativeFieldKey>();
  for (const cardId of removedCardIds) {
    const cleanup = buildCascadeCleanupForCard(working as DeleteImpactProjectSnapshot, cardId);
    if (cleanup.changedFields.asset_cards !== undefined)
      working.asset_cards = cleanup.changedFields.asset_cards;
    for (const field of CARD_CASCADE_SIBLING_FIELDS) {
      if (cleanup.changedFields[field as keyof DeleteImpactProjectSnapshot] !== undefined) {
        working[field] = cleanup.changedFields[field as keyof DeleteImpactProjectSnapshot];
        touched.add(field);
      }
    }
  }
  const validatedCleaned = assetCardsSchema.safeParse(working.asset_cards);
  return {
    cleanedCards: validatedCleaned.success ? validatedCleaned.data : projectedCards,
    siblingPatches: [...touched].map((field) => ({ field, data: working[field] })),
  };
}

function buildSharedNotes(result: ProjectedCardsOk, compactRelationship = false): string {
  const relationshipNote =
    result.strippedRelationshipCards.length > 0
      ? compactRelationship
        ? `（注：当前作品已启用叙事域，${result.strippedRelationshipCards.join('、')} 的内联 relationships 已自动归零，请通过人物关系图维护关系。）`
        : `\n注：当前作品已启用叙事域，卡片（${result.strippedRelationshipCards.join('、')}）内联 relationships 已自动归零；角色间关系请通过人物关系图（relationship_graph）维护。`
      : '';
  return (
    relationshipNote +
    formatNamingWarnings(result.namingWarnings) +
    formatIgnoredUnknownFields(result.ignoredUnknownFields)
  );
}

function optionalCardResultMetadata(result: ProjectedCardsOk): Record<string, unknown> {
  return {
    ...(result.deleteImpacts.length > 0 ? { deleteImpacts: result.deleteImpacts } : {}),
    ...(result.namingWarnings.length > 0 ? { namingWarnings: result.namingWarnings } : {}),
    ...(result.ignoredUnknownFields.length > 0
      ? { ignoredUnknownFields: result.ignoredUnknownFields }
      : {}),
  };
}

/** One line per action for the autoApply landing summary (机械汇编，不判语义；op 与 id 保留原样). */
function summarizeCardActions(actions: readonly AssetCardAction[]): string {
  return actions
    .map((a) => {
      if (a.op === 'add_card') return `+ 新增 ${a.card.type}「${a.card.name}」（${a.card.id}）`;
      if (a.op === 'update_card') {
        const fields = Object.keys(a.patch).join(', ') || '无字段';
        return `~ 更新 ${a.cardId}（${fields}）`;
      }
      if (a.op === 'set_card_lock') {
        return a.locked
          ? `🔒 锁定 ${a.cardId}（${a.lockScope ?? 'core_identity'}）`
          : `🔓 解锁 ${a.cardId}`;
      }
      if (a.op === 'accept_ai_supplement') return `✓ 采纳 AI 补充 ${a.cardId}`;
      if (a.op === 'revert_ai_supplement') return `↺ 撤回 AI 补充 ${a.cardId}`;
      return `- 移除 ${a.cardId}`;
    })
    .join('\n');
}

/** Current projections are retained; the native adapter owns formal persistence. */
export const assetCardsUpdateHandler: ToolHandler = async (ctx) => {
  const { params, projectDir } = ctx;
  const p = (params ?? {}) as {
    actions?: unknown;
    autoApply?: unknown;
    previewDeleteImpact?: unknown;
    cascadeCleanup?: unknown;
  };
  const actionList = parseRawActionList(p.actions);
  const autoApply = p.autoApply === true;
  const previewDeleteImpact = p.previewDeleteImpact === true;
  const cascadeCleanup = p.cascadeCleanup === true;

  if (actionList.length === 0) {
    return {
      title: 'asset_cards_update',
      output:
        '资产卡更新已跳过：操作列表为空。请至少提供一条操作——add_card / update_card / remove_card / set_card_lock / accept_ai_supplement / revert_ai_supplement。',
      ...(autoApply ? { isError: true } : {}),
    };
  }

  let actions: AssetCardAction[];
  try {
    actions = actionList.map((a) => assetCardActionSchema.parse(a));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      title: 'asset_cards_update',
      output: `资产卡更新被拒：操作格式无效（${reason}）。可用操作为 add_card（card：完整分型卡，id+type+name 必填）/ update_card（cardId + patch）/ remove_card（cardId）/ set_card_lock（cardId + locked + lockScope?）/ accept_ai_supplement（cardId）/ revert_ai_supplement（cardId）。`,
      ...(autoApply ? { isError: true } : {}),
    };
  }

  if (previewDeleteImpact) {
    const preview = await computeProjectedCards(projectDir, actions, ctx.readContext, actionList);
    if (!preview.ok) return buildCardErrorResult(preview, { forceIsError: true });
    const impactText = formatCardDeleteImpacts(preview.deleteImpacts);
    return {
      title: 'asset_cards_update',
      output:
        preview.deleteImpacts.length > 0
          ? `设定卡删除影响预览（未写入磁盘）：待删卡片存在下游引用，可由作者确认后传 cascadeCleanup: true 执行级联清理。${impactText}`
          : '设定卡删除影响预览（未写入磁盘）：未检出任何下游悬空引用，可安全删除。',
      metadata: {
        type: 'delete_impact_preview',
        ok: true,
        applied: false,
        deleteImpacts: preview.deleteImpacts,
      },
    };
  }

  // Native formal landing; the central shell path selects this branch after authorization.
  if (autoApply) {
    const precheck = await computeProjectedCards(projectDir, actions, ctx.readContext, actionList);
    if (!precheck.ok && precheck.code) return buildCardErrorResult(precheck);
    if (precheck.ok && cascadeCleanup && precheck.removedCardIds.length > 0) {
      const preCascade = buildCardCascadeCleanupResult(
        precheck.doc,
        precheck.cards,
        precheck.removedCardIds,
      );
      if (preCascade.siblingPatches.length > 0) {
        let writerStarted = false;
        const cascadeRefused = (output: string, reason: string) => ({
          title: 'asset_cards_update',
          output,
          isError: true,
          metadata: {
            ok: false,
            applied: false,
            reason,
            nativeLeafDisposition: { status: 'failed-no-effect' },
          },
        });
        const runAtomicCascade = async () => {
          const native = await assertNativeChapterSourceCurrent(projectDir);
          const beforeDocument = readNativeChapterProjectDocumentWithSha(projectDir);
          const before = beforeDocument.doc;
          const fieldMeta = (before.field_metadata ?? {}) as Record<
            string,
            { locked?: boolean; version?: number } | undefined
          >;
          if (fieldMeta.asset_cards?.locked) {
            return cascadeRefused(
              '资产卡自动生效被拒：asset_cards 字段已被锁定，未写入任何字段。',
              'field-locked:asset_cards',
            );
          }
          const result = await computeProjectedCards(
            projectDir,
            actions,
            ctx.readContext,
            actionList,
          );
          if (!result.ok)
            return buildCardErrorResult(result, { forceIsError: true, failedNoEffect: true });
          const cascade = buildCardCascadeCleanupResult(
            before,
            result.cards,
            result.removedCardIds,
          );
          const cascadeAppliedFields: CreativeFieldKey[] = [];
          const cascadeSkippedLockedFields: CreativeFieldKey[] = [];
          const patches: Array<{
            field: CreativeFieldKey;
            action: 'set';
            data: unknown;
            fieldVersion: number;
            generatedBy: string;
          }> = [];
          const primaryPatch = {
            field: 'asset_cards' as CreativeFieldKey,
            action: 'set' as const,
            data: cascade.cleanedCards,
            fieldVersion: (fieldMeta.asset_cards?.version ?? 0) + 1,
            generatedBy: 'asset_cards_update',
          };
          const nextDoc: Record<string, unknown> = { ...before, asset_cards: cascade.cleanedCards };
          // Order `relationship_graph` before `asset_cards` so removing a card never trips
          // `prepareAuthorDomainField`'s dangling relationship-node check inside the same batch.
          const prePrimaryPatches: typeof patches = [];
          const postPrimaryPatches: typeof patches = [];
          for (const sp of cascade.siblingPatches) {
            if (fieldMeta[sp.field]?.locked) {
              cascadeSkippedLockedFields.push(sp.field);
              continue;
            }
            cascadeAppliedFields.push(sp.field);
            const entry = {
              field: sp.field,
              action: 'set' as const,
              data: sp.data,
              fieldVersion: (fieldMeta[sp.field]?.version ?? 0) + 1,
              generatedBy: 'asset_cards_update',
            };
            (sp.field === 'relationship_graph' ? prePrimaryPatches : postPrimaryPatches).push(
              entry,
            );
            nextDoc[sp.field === 'outline' ? 'outline_v2' : sp.field] = sp.data;
          }
          patches.push(...prePrimaryPatches, primaryPatch, ...postPrimaryPatches);
          const docCheck = projectDocumentSchema.safeParse(nextDoc);
          if (!docCheck.success) {
            return cascadeRefused(
              `资产卡级联写入被拒（项目设定整体契约校验未通过，未修改文件）：${docCheck.error.message}`,
              'document-schema-invalid',
            );
          }
          const { applyFieldPatchesWithSkipped, loadProjectReadonly } = await import('../../sync');
          const parsedBefore = loadProjectReadonly(projectDir);
          if (!parsedBefore) {
            return cascadeRefused(
              '资产卡级联写入被拒：项目设定文件无法读取，未修改文件。',
              'project-unreadable',
            );
          }
          // Run pure in-memory domain/plan preflight on the Zod-normalized snapshot before marking effect started.
          const preflightDomain: Record<string, unknown> = {
            asset_cards: structuredClone(parsedBefore.asset_cards),
            relationship_graph: structuredClone(parsedBefore.relationship_graph),
            field_metadata: structuredClone(parsedBefore.field_metadata),
          };
          for (const patch of patches) {
            if (patch.field === 'scene_graph')
              assertScenePlanStateUnchanged(parsedBefore.scene_graph, patch.data);
            else if (patch.field === 'asset_cards' || patch.field === 'relationship_graph') {
              preflightDomain[patch.field] = prepareAuthorDomainField(
                preflightDomain as Parameters<typeof prepareAuthorDomainField>[0],
                patch.field,
                patch.data,
              );
            }
          }
          native?.markEffectStarted();
          writerStarted = true;
          const applied = applyFieldPatchesWithSkipped(projectDir, {
            runId: native
              ? `workbench:${native.occurrenceKey}`
              : `asset-cards-cascade:${Date.now()}`,
            createdAt: new Date().toISOString(),
            patches,
          });
          if (applied.skipped.length > 0) {
            throw new Error(
              `asset-cards-cascade-skipped:${applied.skipped.map((s) => s.field).join(',')}`,
            );
          }
          const afterDocument = readNativeChapterProjectDocumentWithSha(projectDir);
          const targets = new Map<
            string,
            ReturnType<typeof nativeChapterCreativeMutations>['targets'][number]
          >();
          for (const patch of patches) {
            for (const target of nativeChapterCreativeMutations(
              patch.field,
              before,
              afterDocument.doc,
              { before: beforeDocument, after: afterDocument },
            ).targets) {
              const key =
                target.kind === 'creative-field' ? `field:${target.field}` : JSON.stringify(target);
              targets.set(key, target);
            }
          }
          const mutation = nativeChapterSourceMutationSchema.parse({
            version: 1,
            targets: [...targets.values()],
          });
          await native?.recordSourceMutation(mutation);

          const cascadeNote =
            cascadeAppliedFields.length > 0
              ? `\n已同步级联清理下游引用字段：${cascadeAppliedFields.join('、')}。`
              : '';
          const lockedNote =
            cascadeSkippedLockedFields.length > 0
              ? `\n注意：以下已锁定字段已跳过级联清理：${cascadeSkippedLockedFields.join('、')}。`
              : '';
          return {
            title: 'asset_cards_update',
            output:
              `资产卡已生效（${actions.length} 项操作 → 调整后共 ${cascade.cleanedCards.length} 张卡，已写入项目设定）。\n` +
              summarizeCardActions(actions) +
              cascadeNote +
              lockedNote +
              buildSharedNotes(result),
            metadata: {
              ok: true,
              applied: true,
              actionCount: actions.length,
              cardCount: cascade.cleanedCards.length,
              nativeChapterSourceMutation: mutation,
              ...optionalCardResultMetadata(result),
              cascadeCleanedFields: cascadeAppliedFields,
              ...(cascadeSkippedLockedFields.length > 0 ? { cascadeSkippedLockedFields } : {}),
              summary: `资产卡 · ${actions.length} 项操作已生效`,
            },
            ...effectApplied('asset_cards_update:autoApply'),
          };
        };
        try {
          return isProjectLockHeld(projectDir)
            ? await runAtomicCascade()
            : await withProjectLock(projectDir, runAtomicCascade);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          getLogger().warn(
            { err: reason, projectDir },
            '[asset_cards] atomic cascade autoApply failed',
          );
          return {
            title: 'asset_cards_update',
            output: `资产卡级联自动生效失败：${reason}。${writerStarted ? '落盘结果无法确认，需先核对本次操作。' : '操作未落盘。'}`,
            isError: true,
            metadata: {
              ok: false,
              ...(writerStarted
                ? { nativeChapterSourceMutationUncertain: true }
                : { applied: false, nativeLeafDisposition: { status: 'failed-no-effect' } }),
            },
          };
        }
      }
    }
    return applyNativeCreativeField(ctx, 'asset_cards_update', async () => {
      const result = await computeProjectedCards(projectDir, actions, ctx.readContext, actionList);
      if (!result.ok) return { ok: false, output: result.message };
      const data =
        cascadeCleanup && result.removedCardIds.length > 0
          ? buildCardCascadeCleanupResult(result.doc, result.cards, result.removedCardIds)
              .cleanedCards
          : result.cards;
      const impactNote =
        !cascadeCleanup && result.deleteImpacts.length > 0
          ? formatCardDeleteImpacts(result.deleteImpacts)
          : '';
      return {
        ok: true,
        data,
        output:
          `资产卡已生效（${actions.length} 项操作 → 调整后共 ${data.length} 张卡，已写入项目设定）。\n` +
          summarizeCardActions(actions) +
          impactNote +
          buildSharedNotes(result),
        metadata: {
          actionCount: actions.length,
          cardCount: data.length,
          ...optionalCardResultMetadata(result),
          summary: `资产卡 · ${actions.length} 项操作已生效`,
        },
      };
    });
  }

  const result = await computeProjectedCards(projectDir, actions, ctx.readContext, actionList);
  if (!result.ok) return buildCardErrorResult(result);
  const cascade =
    cascadeCleanup && result.removedCardIds.length > 0
      ? buildCardCascadeCleanupResult(result.doc, result.cards, result.removedCardIds)
      : { cleanedCards: result.cards, siblingPatches: [] };
  const projectedCards = cascade.cleanedCards;
  const cascadeFieldPatches = cascade.siblingPatches.map((sp) => ({
    type: 'field_patch',
    field: sp.field,
    action: 'set' as const,
    data: sp.data,
  }));
  return {
    title: 'asset_cards_update',
    output:
      `资产卡更新已备好：调整后共 ${projectedCards.length} 张卡。请在补丁面板审阅——确认后写入项目设定，并同步更新检索。` +
      (result.deleteImpacts.length > 0 ? formatCardDeleteImpacts(result.deleteImpacts) : '') +
      (cascadeFieldPatches.length > 0
        ? `\n已附带 ${cascadeFieldPatches.length} 项级联清理补丁（${cascadeFieldPatches.map((p) => p.field).join('、')}）。`
        : '') +
      buildSharedNotes(result, true),
    metadata: {
      type: 'field_patch',
      field: 'asset_cards',
      action: 'set',
      data: projectedCards,
      ...optionalCardResultMetadata(result),
      ...(cascadeFieldPatches.length > 0 ? { cascadeFieldPatches } : {}),
    },
  };
};
