/**
 * Pure-data test fixture helpers for the four Wave-7+ pre-write hard gates:
 * `entity.sa_character_completeness`, `foundation.writing_style_established`,
 * `foundation.character_design_school_established`, and `foundation.text_model_configured`.
 * Zero side effects and zero host-environment/credential access.
 */

export const PRE_WRITE_STYLE_MARKDOWN_PATH = 'settings/style.md';

export const PRE_WRITE_READY_STYLE_MARKDOWN =
  '# Fixture Style\n\nConcise grounded prose matching the project brief.\n';

export const PRE_WRITE_READY_CREATIVE_PHILOSOPHY = {
  characterDesignSchools: ['classic_dramatic_web'] as const,
};

export const PRE_WRITE_READY_WRITING_RULES = {
  version: 1,
  styleConfirmed: true,
} as const;

export function buildPreWriteReadyWritingRules(
  overrides?: Record<string, unknown>,
): Record<string, unknown> {
  return { ...PRE_WRITE_READY_WRITING_RULES, ...overrides };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nonEmptyString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim().length > 0 ? value : fallback;
}

function nonEmptyStringArray(value: unknown, fallback: readonly string[]): string[] {
  return Array.isArray(value) && value.some((item) => typeof item === 'string' && item.trim())
    ? [...(value as string[])]
    : [...fallback];
}

/**
 * Merges missing S-tier structural anchors and minimal `soulCraft` core anchors
 * into a character card while preserving all existing test-owned fields.
 */
export function withPreWriteReadyProtagonist<T extends Record<string, unknown>>(card: T): T {
  const basics = asRecord(card.basics);
  const personality = asRecord(card.personality);
  const appearance = asRecord(card.appearance);
  const desire = asRecord(card.desireAndBottomline);
  const voice = asRecord(card.voice);
  const background = asRecord(card.background);
  const narrative = asRecord(card.narrative);
  const soulCraft = asRecord(card.soulCraft);
  return {
    ...card,
    characterTier: card.characterTier ?? 'S',
    basics: { ...basics, functionalRole: nonEmptyString(basics.functionalRole, '主角') },
    narrative: {
      ...narrative,
      storyFunction: nonEmptyString(narrative.storyFunction, 'protagonist'),
    },
    personality: {
      ...personality,
      coreTraits: nonEmptyStringArray(personality.coreTraits, ['沉稳', '执着']),
      surface: nonEmptyString(personality.surface, '克制寡言，遇事先查证细节'),
      innerTruth: nonEmptyString(personality.innerTruth, '极度看重承诺，不愿辜负同伴'),
    },
    appearance: {
      ...appearance,
      visualSignature: nonEmptyString(appearance.visualSignature, '眉目冷静，袖口常带旧痕'),
    },
    desireAndBottomline: {
      ...desire,
      coreDesire: nonEmptyString(desire.coreDesire, '守住关键承诺并抵达目标'),
      coreFear: nonEmptyString(desire.coreFear, '因迟疑错失关键窗口导致承诺落空'),
      oocAnchors: nonEmptyStringArray(desire.oocAnchors, ['绝不无故抛弃同行者或伪造证据']),
    },
    voice: {
      ...voice,
      speechStyle: nonEmptyString(voice.speechStyle, '短句直述，先抛事实再问关键'),
      behaviorStyle: nonEmptyString(voice.behaviorStyle, '先确认退路与证据再动手'),
    },
    background: {
      ...background,
      keyPastEvents: nonEmptyStringArray(background.keyPastEvents, [
        '曾在关键交接中吃过信息差亏，此后习惯亲手核验',
      ]),
    },
    soulCraft: {
      ...soulCraft,
      readerHook: nonEmptyString(soulCraft.readerHook, '在高压困局里用细节与底牌反制'),
      arcType: nonEmptyString(soulCraft.arcType, 'positive'),
      humanNoise: nonEmptyString(soulCraft.humanNoise, '紧张时会下意识摩挲旧怀表边缘'),
    },
  };
}

export function createSyntheticTextModelConfig(keyId = 'owned', modelId = 'bounded') {
  return {
    keys: [
      {
        id: keyId,
        name: 'Synthetic Fixture',
        protocol: 'openai-compatible' as const,
        baseUrl: 'https://fixture.invalid/v1',
        apiKey: 'synthetic-only',
        models: [
          { id: modelId, name: 'Fixture Model', enabled: true, capability: 'text' as const },
        ],
      },
    ],
  };
}
