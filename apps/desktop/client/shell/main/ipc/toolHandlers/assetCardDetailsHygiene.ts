import {
  type AssetCard,
  type AssetCardAction,
  type BlockedAssetCardMutation,
  type CardDetailValidationIssue,
  type CardSchemaSpec,
  type CharacterAddressEntry,
  type CharacterMasqueradeItem,
  type CharacterNamingProfile,
  characterMasqueradeItemSchema,
  characterNamingProfileSchema,
  isAssetCardLocked,
  resolveApplicableCustomFields,
  resolveAssetCardLockScope,
} from '@closure/shared-contracts';

const DEDICATED_KEYS = new Set([
  'namingProfile',
  'aliases',
  'deprecatedNames',
  'species',
  'masqueradeIdentities',
]);
const BASICS_ALIAS_TYPES = new Set<AssetCard['type']>([
  'character',
  'location',
  'prop',
  'organization',
  'golden_finger',
]);

export interface PromotedDetailNote {
  cardId: string;
  cardName: string;
  mappings: string[];
}

type Failure =
  | {
      ok: false;
      code: 'LOCKED_CARD_PROTECTED';
      blocked: BlockedAssetCardMutation[];
      message: string;
    }
  | {
      ok: false;
      code: 'CUSTOM_DETAILS_SCHEMA_INVALID';
      validationIssues: CardDetailValidationIssue[];
      message: string;
    };
export type DetailsHygieneResult =
  { ok: true; actions: AssetCardAction[]; promotedNotes: PromotedDetailNote[] } | Failure;
const NESTED_MERGE_KEYS = ['basics', 'identity', 'namingProfile', 'details'] as const;
const JSON_PARSE_ERROR = Symbol('json-parse-error');

type CardCtx = {
  id: string;
  name: string;
  type: AssetCard['type'];
  existingRec: Record<string, unknown>;
  target: Record<string, unknown>;
  origNaming: Record<string, unknown>;
  promotedNaming: Record<string, unknown>;
  hasPromotedNaming: boolean;
};

const isObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const asObj = (v: unknown): Record<string, unknown> => (isObj(v) ? v : {});
const asStrs = (v: unknown): string[] => (Array.isArray(v) ? (v as string[]) : []);
const dedupe = (vals: readonly string[]) => [...new Set(vals.map((s) => s.trim()).filter(Boolean))];
const parseJson = (v: unknown): unknown => {
  if (typeof v !== 'string') return v;
  const trimmed = v.trim();
  if (!/^[[{]/.test(trimmed)) return v;
  try {
    return JSON.parse(trimmed);
  } catch {
    return JSON_PARSE_ERROR;
  }
};
const parseStrList = (v: unknown): string[] | null => {
  const p = parseJson(v);
  if (p === JSON_PARSE_ERROR) return null;
  if (typeof p === 'string') return p.trim() ? [p.trim()] : [];
  return Array.isArray(p) && p.every((x) => typeof x === 'string') ? dedupe(p) : null;
};
const isAllowedValue = (v: unknown): boolean => {
  if (v == null || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every((x) => typeof x === 'string');
  if (typeof v === 'string') {
    const parsed = parseJson(v);
    if (parsed === JSON_PARSE_ERROR || parsed === v) return true;
    if (isObj(parsed)) return false;
    if (Array.isArray(parsed)) return parsed.every((x) => typeof x === 'string');
    return true;
  }
  return false;
};

function mergeAddressMatrix(base: unknown, inc: unknown, exp: unknown) {
  const map = new Map<string, CharacterAddressEntry>();
  for (const list of [base, inc, exp]) {
    for (const x of Array.isArray(list) ? list : []) {
      if (!isObj(x) || typeof x.speakerLabel !== 'string' || !x.speakerLabel.trim()) continue;
      const key =
        typeof x.speakerId === 'string' && x.speakerId.trim()
          ? `id:${x.speakerId.trim()}`
          : `label:${x.speakerLabel.trim()}`;
      map.set(key, x as CharacterAddressEntry);
    }
  }
  return [...map.values()];
}

function mergeNaming(
  base: Record<string, unknown>,
  inc: CharacterNamingProfile,
  exp: Record<string, unknown>,
) {
  const out: Record<string, unknown> = { ...base, ...inc, ...exp };
  for (const k of ['deprecatedNames', 'derivedTerms'] as const) {
    const list = dedupe([...asStrs(base[k]), ...(inc[k] ?? []), ...asStrs(exp[k])]);
    if (list.length > 0) out[k] = list;
  }
  const addressMatrix = mergeAddressMatrix(
    base.addressMatrix,
    inc.addressMatrix,
    exp.addressMatrix,
  );
  if (addressMatrix.length > 0) out.addressMatrix = addressMatrix;
  return out;
}

function mergeWorkingCard(existing: AssetCard, target: Record<string, unknown>): AssetCard {
  const prev = existing as Record<string, unknown>;
  const next: Record<string, unknown> = { ...prev, ...target };
  for (const k of NESTED_MERGE_KEYS) {
    if (!Object.hasOwn(target, k) || !isObj(target[k])) continue;
    next[k] =
      k === 'namingProfile'
        ? mergeNaming(asObj(prev[k]), target[k] as CharacterNamingProfile, {})
        : { ...asObj(prev[k]), ...target[k] };
  }
  return next as AssetCard;
}

function mergeMasquerades(base: unknown, inc: readonly CharacterMasqueradeItem[], exp: unknown) {
  const map = new Map<string, CharacterMasqueradeItem>();
  for (const list of [base, inc, exp]) {
    for (const x of Array.isArray(list) ? list : []) {
      if (isObj(x) && typeof x.personaId === 'string' && x.personaId)
        map.set(x.personaId, x as CharacterMasqueradeItem);
    }
  }
  return [...map.values()];
}

const failInvalid = (ctx: CardCtx, key: string, msg: string): Failure => ({
  ok: false,
  code: 'CUSTOM_DETAILS_SCHEMA_INVALID',
  validationIssues: [{ key, code: 'INVALID_TYPE', message: msg }],
  message: `资产卡更新被拒 [CUSTOM_DETAILS_SCHEMA_INVALID]：自定义字段校验未通过（整批未改动）：\n- 「${ctx.name}」(${ctx.id}) details.${key} [INVALID_TYPE]: ${msg}`,
});

function failLocked(card: AssetCard, keys: string[]): Failure {
  const lockScope = resolveAssetCardLockScope(card);
  const blockedPaths = keys.map((k) => `details.${k}`);
  const reason = `卡片「${card.name}」（${card.id}）已锁定（${lockScope}），严禁通过 details 绕过写入核心或专属字段：${blockedPaths.join(', ')}。仅允许补充 tags 或简短中文动态备注。`;
  return {
    ok: false,
    code: 'LOCKED_CARD_PROTECTED',
    blocked: [
      {
        blocked: true,
        code: 'LOCKED_CARD_PROTECTED',
        op: 'update_card',
        cardId: card.id,
        cardName: card.name,
        lockScope,
        blockedPaths,
        reason,
      },
    ],
    message: `资产卡更新被拒 [LOCKED_CARD_PROTECTED]：命中已锁定的受保护设定卡，整批操作已拦截且未做任何改动。\n- 卡片「${card.name}」（id: ${card.id}，锁定范围: ${lockScope}，受保护路径: ${blockedPaths.join(', ')}）：${reason}`,
  };
}

function promoteKey(ctx: CardCtx, k: string, v: unknown): string | Failure | null {
  const { type, existingRec, target } = ctx;
  if (k === 'aliases') {
    const list = parseStrList(v);
    if (!list) return failInvalid(ctx, k, '别名请写入 basics.aliases（字符串数组）。');
    const f = BASICS_ALIAS_TYPES.has(type) ? 'basics' : 'identity';
    const exp = asObj(target[f]);
    target[f] = {
      ...exp,
      aliases: dedupe([...asStrs(asObj(existingRec[f]).aliases), ...list, ...asStrs(exp.aliases)]),
    };
    return `details.aliases → ${f}.aliases`;
  }
  if (k === 'species') {
    if (type !== 'character') return null;
    if (typeof v !== 'string')
      return failInvalid(ctx, k, '角色种族请写入 basics.race（简短文本）。');
    const exp = asObj(target.basics);
    if (v.trim() && (typeof exp.race !== 'string' || !exp.race.trim()))
      target.basics = { ...exp, race: v.trim() };
    return 'details.species → basics.race';
  }
  if (!DEDICATED_KEYS.has(k)) return null;
  if (type !== 'character') return failInvalid(ctx, k, `仅角色卡支持 ${k}，请勿写入 details。`);
  if (k === 'deprecatedNames') {
    const list = parseStrList(v);
    if (!list)
      return failInvalid(ctx, k, '曾用旧名请写入 namingProfile.deprecatedNames（字符串数组）。');
    ctx.promotedNaming = mergeNaming(ctx.promotedNaming, { deprecatedNames: list }, {});
    ctx.hasPromotedNaming = true;
    return 'details.deprecatedNames → namingProfile.deprecatedNames';
  }
  const raw = parseJson(v);
  if (k === 'namingProfile') {
    if (raw === JSON_PARSE_ERROR)
      return failInvalid(ctx, k, '请直接写入 namingProfile，勿将无效对象或 JSON 串塞入 details。');
    const res = characterNamingProfileSchema.safeParse(raw);
    if (!isObj(raw) || !res.success)
      return failInvalid(ctx, k, '请直接写入 namingProfile，勿将无效对象或 JSON 串塞入 details。');
    ctx.promotedNaming = mergeNaming(ctx.promotedNaming, res.data, {});
    ctx.hasPromotedNaming = true;
    return 'details.namingProfile → namingProfile';
  }
  if (raw === JSON_PARSE_ERROR)
    return failInvalid(
      ctx,
      k,
      '请直接写入 masqueradeIdentities，勿将无效对象或 JSON 串塞入 details。',
    );
  const res = characterMasqueradeItemSchema.array().safeParse(raw);
  if (!Array.isArray(raw) || !res.success)
    return failInvalid(
      ctx,
      k,
      '请直接写入 masqueradeIdentities，勿将无效对象或 JSON 串塞入 details。',
    );
  target.masqueradeIdentities = mergeMasquerades(
    existingRec.masqueradeIdentities,
    res.data,
    target.masqueradeIdentities,
  );
  return 'details.masqueradeIdentities → masqueradeIdentities';
}

function normalizeTargetDetails(
  ctx: CardCtx,
  existing: AssetCard | null,
  schema: CardSchemaSpec | null,
): { ok: true; mappings: string[] } | Failure {
  const rawDetails = ctx.target.details;
  if (!isObj(rawDetails)) return { ok: true, mappings: [] };
  const customCategory =
    typeof ctx.target.customCategory === 'string'
      ? ctx.target.customCategory
      : (existing?.customCategory ?? null);
  const managed = schema
    ? new Set(
        resolveApplicableCustomFields(schema, { type: ctx.type, customCategory }).map((d) => d.key),
      )
    : new Set<string>();
  if (existing && isAssetCardLocked(existing)) {
    const locked = Object.entries(rawDetails)
      .filter(
        ([k, v]) =>
          v != null &&
          !managed.has(k) &&
          DEDICATED_KEYS.has(k) &&
          (k !== 'species' || ctx.type === 'character'),
      )
      .map(([k]) => k);
    if (locked.length > 0) return failLocked(existing, locked);
  }
  const nextDetails = { ...rawDetails };
  const mappings: string[] = [];
  for (const [k, v] of Object.entries(rawDetails)) {
    if (v == null || managed.has(k)) continue;
    const promoted = promoteKey(ctx, k, v);
    if (promoted && typeof promoted === 'object') return promoted;
    if (typeof promoted === 'string') {
      delete nextDetails[k];
      mappings.push(promoted);
    } else if (!isAllowedValue(v)) {
      return failInvalid(
        ctx,
        k,
        '未托管 details 仅允许简短中文备注（文本、数字、布尔值或字符串数组），严禁写入嵌套对象、含对象数组或 JSON 串。',
      );
    }
  }
  if (ctx.hasPromotedNaming) {
    ctx.target.namingProfile = mergeNaming(
      asObj(ctx.existingRec.namingProfile),
      ctx.promotedNaming as CharacterNamingProfile,
      ctx.origNaming,
    );
  }
  if (mappings.length > 0) {
    if (Object.keys(nextDetails).length > 0) ctx.target.details = nextDetails;
    else delete ctx.target.details;
  }
  return { ok: true, mappings };
}

export function normalizeAssetCardDetailsActions(
  current: readonly AssetCard[],
  actions: readonly AssetCardAction[],
  cardSchema: CardSchemaSpec | null,
): DetailsHygieneResult {
  const working = new Map(current.map((c) => [c.id, structuredClone(c)]));
  const nextActions: AssetCardAction[] = [];
  const promotedNotes: PromotedDetailNote[] = [];
  for (const action of actions) {
    if (action.op !== 'add_card' && action.op !== 'update_card') {
      const ex = working.get(action.cardId);
      if (ex && action.op === 'set_card_lock' && action.locked)
        working.set(ex.id, { ...ex, locked: true, lockScope: action.lockScope ?? ex.lockScope });
      else if (ex && action.op === 'remove_card' && !isAssetCardLocked(ex)) working.delete(ex.id);
      nextActions.push(action);
      continue;
    }
    const existing = action.op === 'update_card' ? working.get(action.cardId) : null;
    if (action.op === 'update_card' && !existing) {
      nextActions.push(action);
      continue;
    }
    const ref = existing ?? (action as Extract<AssetCardAction, { op: 'add_card' }>).card;
    const target = structuredClone(action.op === 'add_card' ? action.card : action.patch) as Record<
      string,
      unknown
    >;
    const existingRec = (existing ?? {}) as Record<string, unknown>;
    const origNaming = structuredClone(asObj(target.namingProfile));
    const res = normalizeTargetDetails(
      {
        id: ref.id,
        name: ref.name,
        type: ref.type,
        existingRec,
        target,
        origNaming,
        promotedNaming: {},
        hasPromotedNaming: false,
      },
      existing ?? null,
      cardSchema,
    );
    if (!res.ok) return res;
    if (res.mappings.length > 0)
      promotedNotes.push({ cardId: ref.id, cardName: ref.name, mappings: res.mappings });
    if (action.op === 'add_card') {
      const card = target as unknown as AssetCard;
      nextActions.push({ op: 'add_card', card });
      working.set(ref.id, card);
    } else {
      nextActions.push({ op: 'update_card', cardId: ref.id, patch: target });
      if (existing && !isAssetCardLocked(existing))
        working.set(ref.id, mergeWorkingCard(existing, target));
    }
  }
  return { ok: true, actions: nextActions, promotedNotes };
}

export const formatPromotedDetailNotes = (notes: readonly PromotedDetailNote[]): string =>
  notes.length === 0
    ? ''
    : `\n注：已将误写入 details 的专属字段自动归位至正式结构化路径：${notes.map((n) => `「${n.cardName}」(${n.cardId})：${n.mappings.join('；')}`).join('；')}。后续请直接写入对应结构化字段。`;
