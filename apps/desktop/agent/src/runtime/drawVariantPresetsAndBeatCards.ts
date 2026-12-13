import { parseJsonLoose } from '@closure/shared-contracts';

export interface NextBeatCardCandidate {
  readonly title: string;
  readonly beatSummary: string;
  readonly involvedCharacterIds: readonly string[];
  readonly hookPromiseId?: string;
  readonly emotionShift: string;
  readonly respectsAdvanceCap: boolean;
  readonly unknownCharactersFlagged?: readonly string[];
}

export interface KnownCharacterWhitelistEntry {
  readonly id: string;
  readonly name: string;
  readonly aliases?: readonly string[];
}

export interface DrawVariantDirection {
  readonly id?: string;
  readonly label: string;
  readonly stylePrompt: string;
  readonly focusTags?: readonly string[];
}

export function verifyNextBeatCardCharacters(
  cards: readonly NextBeatCardCandidate[],
  knownCharacters: readonly KnownCharacterWhitelistEntry[],
): NextBeatCardCandidate[] {
  const tokenToId = new Map<string, string>();
  for (const ch of knownCharacters) {
    const id = ch.id.trim();
    if (!id) continue;
    tokenToId.set(id.toLowerCase(), id);
    const name = ch.name.trim();
    if (name) tokenToId.set(name.toLowerCase(), id);
    for (const alias of ch.aliases ?? []) {
      const a = alias.trim();
      if (a) tokenToId.set(a.toLowerCase(), id);
    }
  }
  return cards.map((card) => {
    const resolvedIds: string[] = [];
    const seenResolved = new Set<string>();
    const unknownFlagged: string[] = [];
    const seenUnknown = new Set<string>();
    for (const rawTok of card.involvedCharacterIds) {
      const tok = typeof rawTok === 'string' ? rawTok.trim() : '';
      if (!tok) continue;
      const matchedId = tokenToId.get(tok.toLowerCase());
      if (matchedId) {
        if (!seenResolved.has(matchedId)) {
          seenResolved.add(matchedId);
          resolvedIds.push(matchedId);
        }
      } else if (!seenUnknown.has(tok)) {
        seenUnknown.add(tok);
        unknownFlagged.push(tok);
      }
    }
    return {
      title: card.title,
      beatSummary: card.beatSummary,
      involvedCharacterIds: resolvedIds,
      ...(card.hookPromiseId ? { hookPromiseId: card.hookPromiseId } : {}),
      emotionShift: card.emotionShift,
      respectsAdvanceCap: card.respectsAdvanceCap,
      ...(unknownFlagged.length > 0 ? { unknownCharactersFlagged: unknownFlagged } : {}),
    };
  });
}

export function parseAndVerifyNextBeatCards(
  rawText: string,
  knownCharacters: readonly KnownCharacterWhitelistEntry[],
  options?: { readonly maxCards?: number },
): NextBeatCardCandidate[] {
  const maxCards = Math.max(1, Math.min(5, options?.maxCards ?? 5));
  const parsedValue = parseJsonLoose<unknown>(rawText, {
    root: 'any',
    allowSafeRepair: true,
    stripTrailingCommas: true,
  });
  if (parsedValue === undefined || parsedValue === null) return [];
  const rawList = Array.isArray(parsedValue)
    ? parsedValue
    : typeof parsedValue === 'object' &&
        Array.isArray((parsedValue as Record<string, unknown>).cards)
      ? ((parsedValue as Record<string, unknown>).cards as unknown[])
      : [];
  const parsed: NextBeatCardCandidate[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    const beatSummary = typeof rec.beatSummary === 'string' ? rec.beatSummary.trim() : '';
    if (!title || !beatSummary) continue;
    const involvedCharacterIds = Array.isArray(rec.involvedCharacterIds)
      ? rec.involvedCharacterIds.filter(
          (x): x is string => typeof x === 'string' && x.trim().length > 0,
        )
      : [];
    const hookPromiseId =
      typeof rec.hookPromiseId === 'string' && rec.hookPromiseId.trim()
        ? rec.hookPromiseId.trim()
        : undefined;
    const emotionShift =
      typeof rec.emotionShift === 'string' && rec.emotionShift.trim()
        ? rec.emotionShift.trim()
        : '平稳推进';
    const respectsAdvanceCap =
      typeof rec.respectsAdvanceCap === 'boolean' ? rec.respectsAdvanceCap : true;
    parsed.push({
      title,
      beatSummary,
      involvedCharacterIds,
      ...(hookPromiseId ? { hookPromiseId } : {}),
      emotionShift,
      respectsAdvanceCap,
    });
    if (parsed.length >= maxCards) break;
  }
  return verifyNextBeatCardCharacters(parsed, knownCharacters);
}

export const OPENING_ARENA_DEFAULT_DIRECTIONS: readonly DrawVariantDirection[] = Object.freeze([
  {
    id: 'hook_first',
    label: '强冲突悬念切入',
    stylePrompt:
      '前150字直接抛异常悬念或切身利益撞击，迫使读者立刻发问；世界观仅借动作零碎带出，禁百科旁白。',
    focusTags: ['hook_first', 'high_pull', 'zero_infodump'],
  },
  {
    id: 'atmosphere_immersion',
    label: '氛围感官沉浸',
    stylePrompt:
      '以具象五感环境、器物肌理与气压变化落笔，由静入动引出暗流与反常细节，建立独特审美质感。',
    focusTags: ['atmosphere_immersion', 'sensory_precision', 'slow_burn_tension'],
  },
  {
    id: 'conflict_in_media_res',
    label: '危机突发半途入戏',
    stylePrompt:
      '直接切入紧迫危机、交易僵局或突发变故中段，省去前情铺垫，让主角在当下阻力中即时做出选择。',
    focusTags: ['conflict_in_media_res', 'immediate_stakes', 'kinetic_entry'],
  },
  {
    id: 'golden_finger_immediate',
    label: '金手指直给盘算',
    stylePrompt:
      '迅速亮出核心异能、底牌、信息差或规则筹码，并展示主角当下如何冷结算计与承受真实约束代价。',
    focusTags: ['golden_finger_immediate', 'selling_point_fast', 'cost_anchored'],
  },
  {
    id: 'character_voice_contrast',
    label: '强人设反差亮相',
    stylePrompt:
      '通过言行反差、习惯微动作与尖锐潜台词对白在首场立住鲜活主角性格，避免脸谱化自我介绍。',
    focusTags: ['character_voice_contrast', 'distinct_voice', 'subtext'],
  },
]);

export const SCENARIO_PIVOT_DEFAULT_DIRECTIONS: readonly DrawVariantDirection[] = Object.freeze([
  {
    id: 'paradigm_a_cadence_freeze',
    label: '范式A·演出韵律+远近双层定格',
    stylePrompt:
      '以起落呼吸韵律推进场面调度，在极性拐点处同步落远景环境氛围与近景微物动作的双层定格，忌直白喊话。',
    focusTags: ['paradigm_a', 'cadence_wave', 'dual_freeze_frame'],
  },
  {
    id: 'paradigm_b_spatial_symbolism',
    label: '范式B·空间制约→象征立意',
    stylePrompt:
      '用物理空间阻隔、狭窄边界、视线死角或高低落差卡住人物行动，让实体物件与地景自然承载潜台词与象征立意。',
    focusTags: ['paradigm_b', 'spatial_constraint', 'symbolic_prop'],
  },
  {
    id: 'paradigm_c_causal_montage',
    label: '范式C·因果两面交错蒙太奇',
    stylePrompt:
      '采用明暗双线或主客因果两面交错剪辑推进同一事件，制造信息差与戏剧反讽，用动作衔接切场禁剧本术语。',
    focusTags: ['paradigm_c', 'causal_montage', 'dramatic_irony'],
  },
]);
