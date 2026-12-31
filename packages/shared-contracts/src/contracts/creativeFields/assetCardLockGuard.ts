import type { z } from 'zod';
import { isPlainRecord as isPlainRecordGuard } from '../../utils/pureHelpers';
import type { CardSchemaSpec } from '../card-schema';
import type { assetCardTypeSchema } from './assetCardDomainFields';
import type { AssetCard, AssetCardLockScope, AssetCardMutationActor } from './assetCardUnionSchema';
export {
  PROJECT_EDIT_LOCK_ERROR_CODES,
  findLockedEpisodesTouchedByActions,
  type DomainMutationActor,
  type ProjectEditLockErrorCode,
} from './projectEditLockErrors';

type AssetCardTypeLiteral = z.infer<typeof assetCardTypeSchema>;

/**
 * 各卡型在 `lockScope = 'core_identity'`（默认锁档）下禁止 AI（`agent_tool` / `story_sync`）
 * 静默覆写的核心根骨字段路径前缀表；关系、标签、阶段演化追加与未锁动态备注（details/notes）允许安全追加。
 */
export const PROTECTED_CORE_FIELD_PREFIXES: Record<AssetCardTypeLiteral, readonly string[]> = {
  character: [
    'name',
    'identity',
    'customCategory',
    'characterTier',
    'basics.gender',
    'basics.orientation',
    'basics.age',
    'basics.race',
    'basics.occupation',
    'basics.faction',
    'basics.functionalRole',
    'personality',
    'appearance',
    'desireAndBottomline',
    'dramaticBone',
    'designSchoolOverride',
    'soulCraft',
    'abilities.core',
    'voice',
    'fanficCanon',
    'masqueradeIdentities',
    'npcAutonomy',
    'narrative',
    'secrets',
    'worldAndCanon',
  ],
  location: [
    'name',
    'identity',
    'basics',
    'environment',
    'ecology',
    'history.origin',
    'landmarks',
    'narrative',
    'secrets',
    'worldAndCanon',
  ],
  prop: [
    'name',
    'identity',
    'basics',
    'appearance',
    'mechanics',
    'origin.creation',
    'value',
    'socioCulture',
    'narrative',
    'secrets',
    'worldAndCanon',
  ],
  organization: [
    'name',
    'identity',
    'basics',
    'ideology',
    'structure',
    'culture',
    'narrative',
    'secrets',
    'worldAndCanon',
  ],
  rule: [
    'name',
    'identity',
    'basics',
    'definition',
    'mechanism',
    'boundaries',
    'costs',
    'origin',
    'narrative',
    'secrets',
    'worldAndCanon',
  ],
  visual_motif: [
    'name',
    'identity',
    'basics',
    'definition',
    'sensoryDetails',
    'themeMapping',
    'designConstraints',
    'narrative',
    'secrets',
    'worldAndCanon',
  ],
  lore: [
    'name',
    'identity',
    'basics',
    'storyBody',
    'truth',
    'narrative',
    'secrets',
    'worldAndCanon',
  ],
  golden_finger: [
    'name',
    'identity',
    'basics',
    'abilitySystem',
    'limitations',
    'origin',
    'worldRelation',
    'balance',
    'suppressionArcs',
    'narrative',
    'secrets',
    'worldAndCanon',
  ],
} as const;

const LOCK_META_PROTECTED_PREFIXES = ['locked', 'lockScope', 'status', 'activationGates'] as const;

const isPlainRecord = isPlainRecordGuard;

/** 判定单张卡片当前是否处于锁定保护态（兼容旧版 `status: 'locked'`）。 */
export function isAssetCardLocked(card: Pick<AssetCard, 'locked' | 'status'>): boolean {
  return card.locked === true || (card.locked !== false && card.status === 'locked');
}

/** 解析单卡生效锁范围：未显式指定时默认采用推荐档 `'core_identity'`。 */
export function resolveAssetCardLockScope(card: Pick<AssetCard, 'lockScope'>): AssetCardLockScope {
  return card.lockScope ?? 'core_identity';
}

function collectPatchLeafPaths(patch: Record<string, unknown>, prefix = '', depth = 0): string[] {
  const paths: string[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (prefix === '' && (key === 'id' || key === 'type' || key === 'aiSupplement')) {
      continue;
    }
    if (value === undefined) continue;
    const nextPath = prefix ? `${prefix}.${key}` : key;
    if (nextPath === 'details' && isPlainRecord(value)) {
      const detailKeys = Object.keys(value).filter((dk) => value[dk] !== undefined);
      if (detailKeys.length === 0) {
        paths.push('details');
      } else {
        for (const dk of detailKeys) paths.push(`details.${dk}`);
      }
      continue;
    }
    if (depth < 3 && isPlainRecord(value) && Object.keys(value).length > 0) {
      paths.push(...collectPatchLeafPaths(value, nextPath, depth + 1));
    } else {
      paths.push(nextPath);
    }
  }
  return paths;
}

export function matchesProtectedPrefix(
  path: string,
  protectedPrefixes: readonly string[],
): boolean {
  for (const p of LOCK_META_PROTECTED_PREFIXES) {
    if (path === p || path.startsWith(`${p}.`) || p.startsWith(`${path}.`)) return true;
  }
  for (const p of protectedPrefixes) {
    if (path === p || path.startsWith(`${p}.`) || p.startsWith(`${path}.`)) return true;
  }
  return false;
}

export function getValueAtDotPath(obj: unknown, dotPath: string): unknown {
  const parts = dotPath.split('.');
  let cur: unknown = obj;
  for (const part of parts) {
    if (!isPlainRecord(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

export function setValueAtDotPath(
  target: Record<string, unknown>,
  dotPath: string,
  value: unknown,
): void {
  const parts = dotPath.split('.');
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    const existing = cur[seg];
    cur[seg] = isPlainRecord(existing) ? { ...existing } : {};
    cur = cur[seg] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}

export function deleteValueAtDotPath(
  target: Record<string, unknown>,
  dotPath: string,
  keepEmptyRootContainers: ReadonlySet<string>,
): void {
  const parts = dotPath.split('.');
  if (parts.length === 1) {
    delete target[parts[0]];
    return;
  }
  const stack: Array<{ parent: Record<string, unknown>; key: string }> = [];
  let cur: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const next = cur[parts[i]];
    if (!isPlainRecord(next)) return;
    const cloned = { ...next };
    cur[parts[i]] = cloned;
    stack.push({ parent: cur, key: parts[i] });
    cur = cloned;
  }
  delete cur[parts[parts.length - 1]];
  for (let i = stack.length - 1; i >= 0; i--) {
    const { parent, key } = stack[i];
    const child = parent[key];
    if (isPlainRecord(child) && Object.keys(child).length === 0) {
      if (i > 0 || !keepEmptyRootContainers.has(key)) {
        delete parent[key];
      }
    }
  }
}

function buildSanitizedAllowedPatch(
  existingCard: AssetCard,
  cleanPatch: Record<string, unknown>,
  allowedPaths: readonly string[],
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  const existingRecord = existingCard as unknown as Record<string, unknown>;
  const touchedRoots = new Set<string>();
  for (const path of allowedPaths) {
    const parts = path.split('.');
    const root = parts[0];
    if (parts.length === 1) {
      sanitized[root] = structuredClone(cleanPatch[root]);
      continue;
    }
    if (!touchedRoots.has(root)) {
      touchedRoots.add(root);
      const baseRoot = existingRecord[root];
      sanitized[root] = isPlainRecord(baseRoot) ? structuredClone(baseRoot) : {};
    }
    const patchVal = getValueAtDotPath(cleanPatch, path);
    setValueAtDotPath(sanitized, path, structuredClone(patchVal));
  }
  return sanitized;
}

export interface LockedCardMutationCheckResult {
  allowed: boolean;
  blocked: boolean;
  code?: 'LOCKED_CARD_PROTECTED';
  cardId: string;
  cardName: string;
  lockScope?: AssetCardLockScope;
  blockedPaths: string[];
  strippedPaths: string[];
  allowedPaths: string[];
  sanitizedPatch: Record<string, unknown>;
  reason?: string;
}

export interface CheckLockedCardMutationOptions {
  cardSchema?: CardSchemaSpec | null;
}

function resolveCardSchemaFromArg(
  arg?: CheckLockedCardMutationOptions | CardSchemaSpec | null,
): CardSchemaSpec | null {
  if (!arg || typeof arg !== 'object') return null;
  if ('customFields' in arg && Array.isArray((arg as CardSchemaSpec).customFields)) {
    return arg as CardSchemaSpec;
  }
  const maybeWrapped = (arg as CheckLockedCardMutationOptions).cardSchema;
  return maybeWrapped ?? null;
}

export function collectProtectedCustomDetailPrefixes(
  card: Pick<AssetCard, 'type' | 'customCategory'>,
  cardSchema: CardSchemaSpec | null,
  includeCoreIdentity: boolean,
): string[] {
  if (!cardSchema || !Array.isArray(cardSchema.customFields)) return [];
  const customCat = typeof card.customCategory === 'string' ? card.customCategory.trim() : '';
  const out: string[] = [];
  for (const def of cardSchema.customFields) {
    const policy = def.lockPolicy;
    const isProtected =
      policy === 'full_card' || (includeCoreIdentity && policy === 'core_identity');
    if (!isProtected) continue;
    const applies = def.appliesTo.some((raw) => {
      const target = raw.trim();
      if (!target) return false;
      if (target === 'all' || target === '*' || target === card.type) return true;
      if (!customCat) return false;
      return (
        target === customCat ||
        target === `category:${customCat}` ||
        target === `custom:${customCat}`
      );
    });
    if (applies) {
      out.push(`details.${def.key}`);
    }
  }
  return out;
}

/**
 * 检查针对单张设定卡的 `update_card` 修改是否触发防改锁保护（纯函数）：
 * - `author_ui`：作者界面直改拥有最高主权，恒放行；
 * - 未锁定卡片：除自定义 Schema 中显式标为 `lockPolicy: 'full_card'` 的字段外恒放行；
 * - 已锁 `full_card` + AI（`agent_tool` / `story_sync`）：硬拦截全部修改；
 * - 已锁 `core_identity` + `agent_tool`：触碰静态核心字段或 `lockPolicy: 'core_identity'` 的自定义 `details.<key>` 字段时硬拦截并返回 `blockedPaths`；
 * - 已锁 `core_identity` + `story_sync`：自动剥离受保护核心字段与受保护自定义字段，仅保留备注/关系/标签等动态追加字段。
 */
export function checkLockedCardMutation(
  existingCard: AssetCard,
  patch: Record<string, unknown>,
  actor: AssetCardMutationActor = 'author_ui',
  options?: CheckLockedCardMutationOptions | CardSchemaSpec | null,
): LockedCardMutationCheckResult {
  const { id: _id, type: _type, aiSupplement: _aiSup, ...cleanPatch } = patch;
  if (actor !== 'author_ui') delete cleanPatch.legacyFields;
  const candidatePaths = collectPatchLeafPaths(cleanPatch);
  const cardSchema = resolveCardSchemaFromArg(options);

  const allowResult = (
    extra: Partial<LockedCardMutationCheckResult> & {
      allowedPaths: string[];
      sanitizedPatch: Record<string, unknown>;
    },
  ): LockedCardMutationCheckResult => ({
    allowed: true,
    blocked: false,
    cardId: existingCard.id,
    cardName: existingCard.name,
    blockedPaths: [],
    strippedPaths: [],
    ...extra,
  });
  const blockResult = (
    lockScope: AssetCardLockScope,
    blockedPaths: string[],
    reason: string,
    extra?: Partial<LockedCardMutationCheckResult>,
  ): LockedCardMutationCheckResult => ({
    allowed: false,
    blocked: true,
    code: 'LOCKED_CARD_PROTECTED',
    cardId: existingCard.id,
    cardName: existingCard.name,
    lockScope,
    blockedPaths,
    strippedPaths: [],
    allowedPaths: [],
    sanitizedPatch: {},
    reason,
    ...extra,
  });

  if (actor === 'author_ui') {
    return allowResult({
      ...(isAssetCardLocked(existingCard)
        ? { lockScope: resolveAssetCardLockScope(existingCard) }
        : {}),
      allowedPaths: candidatePaths,
      sanitizedPatch: cleanPatch,
    });
  }

  if (!isAssetCardLocked(existingCard)) {
    const alwaysProtected = collectProtectedCustomDetailPrefixes(existingCard, cardSchema, false);
    if (alwaysProtected.length > 0) {
      const blockedAlways = candidatePaths.filter((p) =>
        matchesProtectedPrefix(p, alwaysProtected),
      );
      if (blockedAlways.length > 0) {
        const allowedAlways = candidatePaths.filter(
          (p) => !matchesProtectedPrefix(p, alwaysProtected),
        );
        if (actor === 'story_sync' && allowedAlways.length > 0) {
          return allowResult({
            lockScope: 'full_card',
            blockedPaths: blockedAlways,
            strippedPaths: blockedAlways,
            allowedPaths: allowedAlways,
            sanitizedPatch: buildSanitizedAllowedPatch(existingCard, cleanPatch, allowedAlways),
          });
        }
        return blockResult(
          'full_card',
          blockedAlways,
          `卡片「${existingCard.name}」（${existingCard.id}）含冻结自定义字段：${blockedAlways.join(', ')}。`,
          {
            strippedPaths: actor === 'story_sync' ? blockedAlways : [],
            allowedPaths: allowedAlways,
          },
        );
      }
    }
    return allowResult({
      allowedPaths: candidatePaths,
      sanitizedPatch: buildSanitizedAllowedPatch(existingCard, cleanPatch, candidatePaths),
    });
  }

  const lockScope = resolveAssetCardLockScope(existingCard);
  if (lockScope === 'full_card') {
    return blockResult(
      'full_card',
      candidatePaths.length > 0 ? candidatePaths : ['<full_card>'],
      `卡片「${existingCard.name}」（${existingCard.id}）已设为整卡冻结（full_card），拒绝 AI 修改。`,
    );
  }

  const staticPrefixes = PROTECTED_CORE_FIELD_PREFIXES[existingCard.type] ?? ['name'];
  const customCorePrefixes = collectProtectedCustomDetailPrefixes(existingCard, cardSchema, true);
  const prefixes =
    customCorePrefixes.length > 0 ? [...staticPrefixes, ...customCorePrefixes] : staticPrefixes;
  const blockedPaths = candidatePaths.filter((p) => matchesProtectedPrefix(p, prefixes));
  const allowedPaths = candidatePaths.filter((p) => !matchesProtectedPrefix(p, prefixes));

  if (blockedPaths.length === 0) {
    return allowResult({
      lockScope: 'core_identity',
      allowedPaths,
      sanitizedPatch: buildSanitizedAllowedPatch(existingCard, cleanPatch, allowedPaths),
    });
  }

  if (actor === 'story_sync') {
    if (allowedPaths.length === 0) {
      return blockResult(
        'core_identity',
        blockedPaths,
        `卡片「${existingCard.name}」（${existingCard.id}）已锁定核心人设（core_identity），本次同步仅含受保护字段（${blockedPaths.join(', ')}），已跳过。`,
        { strippedPaths: blockedPaths },
      );
    }
    return allowResult({
      lockScope: 'core_identity',
      blockedPaths,
      strippedPaths: blockedPaths,
      allowedPaths,
      sanitizedPatch: buildSanitizedAllowedPatch(existingCard, cleanPatch, allowedPaths),
    });
  }

  return blockResult(
    'core_identity',
    blockedPaths,
    `卡片「${existingCard.name}」（${existingCard.id}）已锁定核心设定（core_identity），禁止 AI 修改受保护字段：${blockedPaths.join(', ')}。`,
  );
}
