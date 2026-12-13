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
  assetCardActionSchema,
  assetCardsSchema,
  buildCascadeCleanupForCard,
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
  type NameAuditCardSummary,
  type NameAuditWarning,
  type NativeReadContext,
} from '@closure/shared-contracts';
import { auditCandidateCharacterName } from '@closure/shared-contracts/agent-tools';
import { isProjectLockHeld, withProjectLock } from '../../fs/projectWriteLock';
import {
  assertNativeChapterSourceCurrent,
  nativeChapterCreativeMutations,
  nativeChapterSourceMutationSchema,
  readNativeChapterProjectDocumentWithSha,
} from '../../runtime/nativeChapterSourceReceipt';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '../showcaseExecutionPolicy';
import { effectApplied } from './effectEvidence';
import { applyNativeCreativeField } from './nativeCreativeFieldApply';
import { readCardSchemaOptionalSync } from './cardSchemaAndGraphHandlers';
import { hasAdultRestrictedTextContent, isRestrictedJsonRecord } from './restrictedBlockSanitizer';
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
  for (const raw of buckets) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const b = raw as Record<string, unknown>;
    const nested =
      b.details && typeof b.details === 'object' && !Array.isArray(b.details)
        ? (b.details as Record<string, unknown>)
        : undefined;
    for (const k of adultKeys) {
      if (
        isNonEmptyAdultFieldVal(b[k]) ||
        isNonEmptyAdultFieldVal(b[`details.${k}`]) ||
        (nested && isNonEmptyAdultFieldVal(nested[k]))
      )
        return true;
    }
  }
  return false;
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
      status: 'absent';
      cards: AssetCard[];
      hasNarrativeDomain: boolean;
      doc: Record<string, unknown>;
    }
  | { status: 'ok'; cards: AssetCard[]; hasNarrativeDomain: boolean; doc: Record<string, unknown> }
  | { status: 'corrupt'; reason: string };

function normalizeRawAction(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  const op = obj.op;
  if (
    op === 'update_card' ||
    op === 'remove_card' ||
    op === 'set_card_lock' ||
    op === 'accept_ai_supplement' ||
    op === 'revert_ai_supplement'
  ) {
    const next: Record<string, unknown> = { ...obj };
    if (typeof next.cardId !== 'string' && typeof next.id === 'string') next.cardId = next.id;
    if (
      op === 'set_card_lock' &&
      typeof next.locked !== 'boolean' &&
      typeof next.lockScope === 'string'
    )
      next.locked = true;
    return next;
  }
  return raw;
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

/**
 * Read the current asset_cards (mirror readSceneGraph): `absent` = project
 * loads but has no asset_cards field (fresh [] is the correct base);
 * `corrupt` = field present but schema-invalid, OR loadProject returned null
 * (whole document corrupt/missing) — refuse incremental edits so a projection
 * + `action:'set'` can never overwrite real unreadable data.
 */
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
  if (raw == null) {
    return { status: 'absent', cards: [], hasNarrativeDomain, doc };
  }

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
  const aliases: string[] = [];
  if (Array.isArray(card.basics?.aliases)) {
    for (const alias of card.basics.aliases) {
      if (typeof alias === 'string' && alias.trim()) aliases.push(alias.trim());
    }
  }
  if (Array.isArray(card.namingProfile?.deprecatedNames)) {
    for (const dep of card.namingProfile.deprecatedNames) {
      if (typeof dep === 'string' && dep.trim() && !aliases.includes(dep.trim())) {
        aliases.push(dep.trim());
      }
    }
  }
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

  const candidateIds: string[] = [];
  const seenCandidateIds = new Set<string>();
  for (const action of actions) {
    if (action.op === 'add_card') {
      if (action.card.type === 'character' && !seenCandidateIds.has(action.card.id)) {
        seenCandidateIds.add(action.card.id);
        candidateIds.push(action.card.id);
      }
    } else if (action.op === 'update_card') {
      if (typeof action.patch.name === 'string' && !seenCandidateIds.has(action.cardId)) {
        const before = beforeById.get(action.cardId);
        const after = afterById.get(action.cardId);
        if (after?.type === 'character' && (!before || before.name.trim() !== after.name.trim())) {
          seenCandidateIds.add(action.cardId);
          candidateIds.push(action.cardId);
        }
      }
    }
  }

  if (candidateIds.length === 0) return [];

  const visibleCharacterSummaries: NameAuditCardSummary[] = [];
  for (const card of afterCards) {
    if (card.type !== 'character') continue;
    if (hiddenAdultCardIds.has(card.id)) continue;
    visibleCharacterSummaries.push(toCharacterNameAuditSummary(card));
  }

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
      allWarnings.push({
        ...warning,
        cardId: card.id,
        cardName: card.name,
      });
    }
  }
  return allWarnings;
}

function formatNamingWarnings(warnings: readonly AssetCardNamingWarningEntry[]): string {
  if (warnings.length === 0) return '';
  const lines = warnings.map((w) => `- [${w.severity}/${w.code}] 「${w.cardName}」：${w.message}`);
  return `\n[命名体检提示]（非阻断软提醒，角色卡已保留）：\n${lines.join('\n')}`;
}

async function computeProjectedCards(
  projectDir: string,
  actions: AssetCardAction[],
  readContext?: NativeReadContext,
  rawActionList?: readonly unknown[],
): Promise<
  | {
      ok: true;
      cards: AssetCard[];
      strippedRelationshipCards: string[];
      deleteImpacts: DeleteImpactScanSummary[];
      removedCardIds: string[];
      namingWarnings: AssetCardNamingWarningEntry[];
      doc: Record<string, unknown>;
    }
  | ProjectedCardsFailure
> {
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
  const hiddenAdultCardIds = new Set<string>();
  if (!allowAdult) {
    for (const id of collectRawYamlHiddenAdultCardIds(projectDir, cardSchema))
      hiddenAdultCardIds.add(id);
    for (const card of current) {
      if (isExistingAdultCard(card as Record<string, unknown>, cardSchema))
        hiddenAdultCardIds.add(card.id);
    }
    if (rawActionList?.some((raw) => isRawActionAdultPayload(raw, cardSchema))) {
      return {
        ok: false,
        code: 'DUAL_TRACK_ADULT_WRITE_DENIED',
        message: DUAL_TRACK_DENIED_MESSAGE,
      };
    }
    for (const action of actions) {
      const targetId = action.op === 'add_card' ? action.card.id : action.cardId;
      if (
        hiddenAdultCardIds.has(targetId) ||
        (action.op === 'add_card' && isAdultCardOrPayload(action.card, cardSchema)) ||
        (action.op === 'update_card' && isAdultCardOrPayload(action.patch, cardSchema)) ||
        (action.op === 'upsert_evolution_stage' && isAdultCardOrPayload(action.stage, cardSchema))
      ) {
        return {
          ok: false,
          code: 'DUAL_TRACK_ADULT_WRITE_DENIED',
          message: DUAL_TRACK_DENIED_MESSAGE,
        };
      }
    }
  }

  // Pending proposals are not accepted project data. Track availability in
  // action order so an earlier add can be updated, and an earlier remove cannot.
  const availableState = new Map<
    string,
    {
      locked: boolean;
      isNewAiCard: boolean;
      name: string;
      lockScope: ReturnType<typeof resolveAssetCardLockScope>;
    }
  >(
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

  if (unlockBlocked.length > 0) {
    const details = unlockBlocked
      .map(
        (b) =>
          `- 卡片「${b.cardName}」（id: ${b.cardId}，锁定范围: ${b.lockScope}，受保护路径: ${b.blockedPaths.join(', ')}）：${b.reason}`,
      )
      .join('\n');
    return {
      ok: false,
      code: 'LOCKED_CARD_PROTECTED',
      blocked: unlockBlocked,
      message:
        `资产卡更新被拒 [LOCKED_CARD_PROTECTED]：AI 工具禁止调用 set_card_lock(locked: false) 解除设定卡锁定，整批操作已拦截且未做任何改动。\n` +
        `${details}\n` +
        `指引：设定卡解锁只能由作者在设定面板中手动操作；AI 严禁在同批或单独请求中先解锁再修改/删除已锁定的设定卡。`,
    };
  }

  const guardResult = applyAssetCardActionsWithGuard(current, actions, {
    actor: 'agent_tool',
    cardSchema,
  });
  if (guardResult.hasBlocked) {
    const details = guardResult.blocked
      .map(
        (b) =>
          `- 卡片「${b.cardName}」（id: ${b.cardId}，锁定范围: ${b.lockScope}，受保护路径: ${b.blockedPaths.join(', ')}）：${b.reason}`,
      )
      .join('\n');
    return {
      ok: false,
      code: 'LOCKED_CARD_PROTECTED',
      blocked: guardResult.blocked,
      message:
        `资产卡更新被拒 [LOCKED_CARD_PROTECTED]：命中已锁定的受保护设定卡，整批操作已拦截且未做任何改动。\n` +
        `${details}\n` +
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
      if (!touchedCardIds.has(card.id)) continue;
      if (isAdultCardOrPayload(card, cardSchema)) {
        return {
          ok: false,
          code: 'DUAL_TRACK_ADULT_WRITE_DENIED',
          message: DUAL_TRACK_DENIED_MESSAGE,
        };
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

  return {
    ok: true,
    cards: validated.data,
    strippedRelationshipCards,
    deleteImpacts,
    removedCardIds,
    namingWarnings,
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
  const lines = impacts.map((impact) => {
    const c = impact.counts;
    const parts: string[] = [];
    if (c.scene_graph > 0) parts.push(`scene_graph ${c.scene_graph} 处`);
    if (c.relationshipGraph > 0) parts.push(`relationship_graph ${c.relationshipGraph} 处`);
    if (c.emotionCurvePoints > 0) parts.push(`emotion_curve.points ${c.emotionCurvePoints} 个`);
    if (c.growthCurve > 0) parts.push(`growth_curve ${c.growthCurve} 条`);
    if (c.promiseArrangements > 0)
      parts.push(`promise_registry.arrangements ${c.promiseArrangements} 条`);
    if (c.promiseBeats > 0) parts.push(`promise_registry.beats ${c.promiseBeats} 条`);
    if (c.episodeOutlines > 0) parts.push(`episode_outlines ${c.episodeOutlines} 处`);
    if (c.assetCards > 0) parts.push(`asset_cards ${c.assetCards} 处`);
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
  // CR-008（8.5 BMad CR 顺手同病）：宽松 provider / 畸形 arguments 可送达 null/undefined params——
  // 裸 (params as …).actions 会以 TypeError 击穿 never-throws 契约，头部归一守卫友好降级。
  const p = (params ?? {}) as {
    actions?: unknown;
    autoApply?: unknown;
    previewDeleteImpact?: unknown;
    cascadeCleanup?: unknown;
  };
  const rawActions = p.actions;
  const actionList = parseRawActionList(rawActions);
  // Story 2.2 WP-D：leader 在 auto 档传 autoApply:true → 直接落盘（见上）。缺省 false →
  // field_patch envelope 走 PatchReview（3.6 行为不变）。
  const autoApply = p.autoApply === true;
  const previewDeleteImpact = p.previewDeleteImpact === true;
  const cascadeCleanup = p.cascadeCleanup === true;

  // P16 (CR 2026-08-15): an EMPTY action list is a caller bug — return a
  // friendly no-op WITHOUT staging a patch (a zero-change patch would land in
  // the human-review panel as noise). The agent-side zod (.min(1)) rejects it
  // first; this guard covers lenient providers that bypass the schema.
  if (actionList.length === 0) {
    return {
      title: 'asset_cards_update',
      output:
        '资产卡更新已跳过：操作列表为空。请至少提供一条操作——add_card / update_card / remove_card / set_card_lock / accept_ai_supplement / revert_ai_supplement。',
      ...(autoApply ? { isError: true } : {}),
    };
  }

  // Trust-boundary: parse each action through the discriminated-union schema.
  // An invalid action shape is surfaced to the LLM via the tool output rather
  // than silently dropping or persisting a malformed card set.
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

  // P0-08: delete impact preview mode — zero writes, respects lock & dual-track protection.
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
        const runAtomicCascade = async () => {
          const native = await assertNativeChapterSourceCurrent(projectDir);
          const beforeDocument = readNativeChapterProjectDocumentWithSha(projectDir);
          const before = beforeDocument.doc;
          const fieldMeta = (before.field_metadata ?? {}) as Record<
            string,
            { locked?: boolean; version?: number } | undefined
          >;
          if (fieldMeta.asset_cards?.locked) {
            return {
              title: 'asset_cards_update',
              output: '资产卡自动生效被拒：asset_cards 字段已被锁定，未写入任何字段。',
              isError: true,
              metadata: {
                ok: false,
                applied: false,
                reason: 'field-locked:asset_cards',
                nativeLeafDisposition: { status: 'failed-no-effect' },
              },
            };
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
            return {
              title: 'asset_cards_update',
              output: `资产卡级联写入被拒（项目设定整体契约校验未通过，未修改文件）：${docCheck.error.message}`,
              isError: true,
              metadata: {
                ok: false,
                applied: false,
                reason: 'document-schema-invalid',
                nativeLeafDisposition: { status: 'failed-no-effect' },
              },
            };
          }
          const { applyFieldPatchesWithSkipped } = await import('../../sync');
          writerStarted = true;
          native?.markEffectStarted();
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

          const relationshipNote =
            result.strippedRelationshipCards.length > 0
              ? `\n注：当前作品已启用叙事域，卡片（${result.strippedRelationshipCards.join('、')}）内联 relationships 已自动归零；角色间关系请通过人物关系图（relationship_graph）维护。`
              : '';
          const cascadeNote =
            cascadeAppliedFields.length > 0
              ? `\n已同步级联清理下游引用字段：${cascadeAppliedFields.join('、')}。`
              : '';
          const lockedNote =
            cascadeSkippedLockedFields.length > 0
              ? `\n注意：以下已锁定字段已跳过级联清理：${cascadeSkippedLockedFields.join('、')}。`
              : '';
          const namingNote = formatNamingWarnings(result.namingWarnings);
          return {
            title: 'asset_cards_update',
            output:
              `资产卡已生效（${actions.length} 项操作 → 调整后共 ${cascade.cleanedCards.length} 张卡，已写入项目设定）。\n` +
              summarizeCardActions(actions) +
              relationshipNote +
              cascadeNote +
              lockedNote +
              namingNote,
            metadata: {
              ok: true,
              applied: true,
              actionCount: actions.length,
              cardCount: cascade.cleanedCards.length,
              nativeChapterSourceMutation: mutation,
              ...(result.deleteImpacts.length > 0 ? { deleteImpacts: result.deleteImpacts } : {}),
              ...(result.namingWarnings.length > 0
                ? { namingWarnings: result.namingWarnings }
                : {}),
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
      const relationshipNote =
        result.strippedRelationshipCards.length > 0
          ? `\n注：当前作品已启用叙事域，卡片（${result.strippedRelationshipCards.join('、')}）内联 relationships 已自动归零；角色间关系请通过人物关系图（relationship_graph）维护。`
          : '';
      const impactNote =
        !cascadeCleanup && result.deleteImpacts.length > 0
          ? formatCardDeleteImpacts(result.deleteImpacts)
          : '';
      const namingNote = formatNamingWarnings(result.namingWarnings);
      return {
        ok: true,
        data,
        output:
          `资产卡已生效（${actions.length} 项操作 → 调整后共 ${data.length} 张卡，已写入项目设定）。\n` +
          summarizeCardActions(actions) +
          relationshipNote +
          impactNote +
          namingNote,
        metadata: {
          actionCount: actions.length,
          cardCount: data.length,
          ...(result.deleteImpacts.length > 0 ? { deleteImpacts: result.deleteImpacts } : {}),
          ...(result.namingWarnings.length > 0 ? { namingWarnings: result.namingWarnings } : {}),
          summary: `资产卡 · ${actions.length} 项操作已生效`,
        },
      };
    });
  }

  // ── leader PatchReview 路径（默认）：field_patch envelope → UI patch-review → syncField ──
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
  const relationshipNote =
    result.strippedRelationshipCards.length > 0
      ? `（注：当前作品已启用叙事域，${result.strippedRelationshipCards.join('、')} 的内联 relationships 已自动归零，请通过人物关系图维护关系。）`
      : '';
  const namingNote = formatNamingWarnings(result.namingWarnings);

  return {
    title: 'asset_cards_update',
    output:
      `资产卡更新已备好：调整后共 ${projectedCards.length} 张卡。请在补丁面板审阅——确认后写入项目设定，并同步更新检索。${relationshipNote}` +
      (result.deleteImpacts.length > 0 ? formatCardDeleteImpacts(result.deleteImpacts) : '') +
      (cascadeFieldPatches.length > 0
        ? `\n已附带 ${cascadeFieldPatches.length} 项级联清理补丁（${cascadeFieldPatches.map((p) => p.field).join('、')}）。`
        : '') +
      namingNote,
    metadata: {
      type: 'field_patch',
      field: 'asset_cards',
      action: 'set',
      data: projectedCards,
      ...(result.deleteImpacts.length > 0 ? { deleteImpacts: result.deleteImpacts } : {}),
      ...(result.namingWarnings.length > 0 ? { namingWarnings: result.namingWarnings } : {}),
      ...(cascadeFieldPatches.length > 0 ? { cascadeFieldPatches } : {}),
    },
  };
};
