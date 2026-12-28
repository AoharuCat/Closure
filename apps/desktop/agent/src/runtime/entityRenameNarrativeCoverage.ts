import { isAdultOnlyAssetCard, type CardSchemaSpec } from '@closure/shared-contracts';
import { asRecord } from './entityRenameHelpers';

const CARD_RESEARCH_NOTE_KEY_RE =
  /(?:考据|research|etymolog|histor|reference|footnote|citation|background_?note|lore_?note|world_?note|设定说明|出处|典故)/i;
const CREATIVE_PHILOSOPHY_SKIP_KEYS = new Set([
  'archetype',
  'type',
  'kind',
  'mode',
  'status',
  'rating_scope',
  'ratingScope',
  'adultOnly',
  'adult_only',
]);
const WORLD_GUARDRAIL_TEXT_KEYS = new Set([
  'defaultResourceHierarchyRule',
  'notes',
  'customBottomLine',
  'ceilingSummary',
  'socialReferenceConstant',
  'crossTierRule',
  'mapTransitionRule',
  'intimacyPersonaAnchor',
  'immutableMacroEvents',
  'butterflyConservationRule',
  'immutableCoreRules',
  'tierName',
  'concreteBenchmark',
  'scarcityNote',
]);

export interface EntityRenameNarrativeHooks {
  readonly oldName: string;
  readonly newName: string;
  readonly allowAdult: boolean;
  readonly cardSchema?: CardSchemaSpec | null;
  readonly adultCustomFieldKeys: ReadonlySet<string>;
  readonly targetCardSkipKeys: ReadonlySet<string>;
  readonly countsMap: Record<string, number>;
  readonly setInSection: (yamlPath: readonly (string | number)[], value: unknown) => void;
  readonly replaceYamlStringField: (
    yamlPath: readonly (string | number)[],
    obj: Record<string, unknown>,
    field: string,
    bucket: string,
  ) => void;
  readonly replaceProse: (text: string) => { readonly text: string; readonly count: number };
  readonly hasAdultLineMarker: (text: string) => boolean;
  readonly isAdultRecord: (rec: Record<string, unknown>) => boolean;
  readonly hasVisibleCardText: (val: unknown) => boolean;
  readonly pushManualReview: (source: string, label: string, detail: string) => void;
}

function replaceYamlStringArray(
  hooks: EntityRenameNarrativeHooks,
  yamlPath: readonly (string | number)[],
  arr: unknown,
  bucket: string,
): void {
  if (!Array.isArray(arr) || !hooks.newName) return;
  for (let i = 0; i < arr.length; i += 1) {
    const item = arr[i];
    if (typeof item !== 'string' || !item.includes(hooks.oldName)) continue;
    if (!hooks.allowAdult && hooks.hasAdultLineMarker(item)) continue;
    const res = hooks.replaceProse(item);
    if (res.count > 0) {
      hooks.setInSection([...yamlPath, i], res.text);
      hooks.countsMap[bucket] = (hooks.countsMap[bucket] ?? 0) + res.count;
    }
  }
}

function replaceYamlNarrativeRecursive(
  hooks: EntityRenameNarrativeHooks,
  yamlPath: readonly (string | number)[],
  val: unknown,
  bucket: string,
  skipKeys: ReadonlySet<string>,
): void {
  if (typeof val === 'string') {
    if (!val.includes(hooks.oldName) || !hooks.newName) return;
    if (!hooks.allowAdult && hooks.hasAdultLineMarker(val)) return;
    const res = hooks.replaceProse(val);
    if (res.count > 0) {
      hooks.setInSection(yamlPath, res.text);
      hooks.countsMap[bucket] = (hooks.countsMap[bucket] ?? 0) + res.count;
    }
    return;
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i += 1) {
      replaceYamlNarrativeRecursive(hooks, [...yamlPath, i], val[i], bucket, skipKeys);
    }
    return;
  }
  const rec = asRecord(val);
  if (!rec) return;
  if (!hooks.allowAdult && hooks.isAdultRecord(rec)) return;
  for (const [k, v] of Object.entries(rec)) {
    if (!hooks.allowAdult && hooks.adultCustomFieldKeys.has(k)) continue;
    if (!skipKeys.has(k) && !/(?:^|_)(?:id|ids|ref|refs)$|(?:Id|Ids|Ref|Refs)$/.test(k)) {
      replaceYamlNarrativeRecursive(hooks, [...yamlPath, k], v, bucket, skipKeys);
    }
  }
}

/** Checks whether the target card preserves historical aliases matching `oldName`. */
export function hasPreservedHistoricalAliases(
  hooks: EntityRenameNarrativeHooks,
  card: Record<string, unknown>,
): boolean {
  const aliasSources: unknown[] = [
    card.aliases,
    asRecord(card.basics)?.aliases,
    asRecord(card.identity)?.aliases,
    asRecord(card.namingProfile)?.deprecatedNames,
  ];
  return aliasSources.some((src) => hooks.hasVisibleCardText(src));
}

/**
 * Replaces mentions inside research/historical notes (`worldAndCanon`, `namingProfile`
 * etymology/phonetic/destiny/derived/address notes, `origin`/`history`, and matching
 * `details` research keys) on an unlocked non-adult sibling asset card.
 */
function replaceFields(
  hooks: EntityRenameNarrativeHooks,
  yamlPath: readonly (string | number)[],
  obj: Record<string, unknown>,
  fields: readonly string[],
  bucket: string,
): void {
  for (const field of fields) hooks.replaceYamlStringField(yamlPath, obj, field, bucket);
}

function replaceStringArrays(
  hooks: EntityRenameNarrativeHooks,
  yamlPath: readonly (string | number)[],
  obj: Record<string, unknown>,
  keys: readonly string[],
  bucket: string,
): void {
  for (const key of keys) replaceYamlStringArray(hooks, [...yamlPath, key], obj[key], bucket);
}

export function replaceSiblingCardResearchNotes(
  hooks: EntityRenameNarrativeHooks,
  cardIdx: number,
  card: Record<string, unknown>,
): Set<string> {
  const replacedTopKeys = new Set<string>();
  const b = 'asset_card_research_notes';
  const worldAndCanon = asRecord(card.worldAndCanon);
  if (worldAndCanon) {
    const before = hooks.countsMap[b] ?? 0;
    replaceStringArrays(
      hooks,
      ['asset_cards', cardIdx, 'worldAndCanon'],
      worldAndCanon,
      ['localRules', 'canonAnchors'],
      b,
    );
    if ((hooks.countsMap[b] ?? 0) > before) replacedTopKeys.add('worldAndCanon');
  }
  const namingProfile = asRecord(card.namingProfile);
  if (namingProfile) {
    replaceFields(
      hooks,
      ['asset_cards', cardIdx, 'namingProfile'],
      namingProfile,
      ['etymology', 'phoneticNote', 'destinyAnchor'],
      b,
    );
    replaceYamlStringArray(
      hooks,
      ['asset_cards', cardIdx, 'namingProfile', 'derivedTerms'],
      namingProfile.derivedTerms,
      b,
    );
    if (Array.isArray(namingProfile.addressMatrix)) {
      for (let i = 0; i < namingProfile.addressMatrix.length; i += 1) {
        const row = asRecord(namingProfile.addressMatrix[i]);
        if (row)
          replaceFields(
            hooks,
            ['asset_cards', cardIdx, 'namingProfile', 'addressMatrix', i],
            row,
            ['address', 'context'],
            b,
          );
      }
    }
    replacedTopKeys.add('namingProfile.research');
  }
  for (const histKey of ['origin', 'history'] as const) {
    const histObj = asRecord(card[histKey]);
    if (!histObj) continue;
    const before = hooks.countsMap[b] ?? 0;
    replaceFields(hooks, ['asset_cards', cardIdx, histKey], histObj, ['creation', 'origin'], b);
    replaceYamlStringArray(
      hooks,
      ['asset_cards', cardIdx, histKey, 'keyPastEvents'],
      histObj.keyPastEvents,
      b,
    );
    if ((hooks.countsMap[b] ?? 0) > before) replacedTopKeys.add(histKey);
  }
  const details = asRecord(card.details);
  if (details) {
    for (const [k, v] of Object.entries(details)) {
      if (
        (!hooks.allowAdult && hooks.adultCustomFieldKeys.has(k)) ||
        !CARD_RESEARCH_NOTE_KEY_RE.test(k)
      )
        continue;
      replaceYamlNarrativeRecursive(
        hooks,
        ['asset_cards', cardIdx, 'details', k],
        v,
        b,
        hooks.targetCardSkipKeys,
      );
      replacedTopKeys.add(`details.${k}`);
    }
  }
  return replacedTopKeys;
}

/** Checks if a sibling card still contains visible mentions outside already-replaced research fields. */
export function hasUnreplacedSiblingCardMention(
  hooks: EntityRenameNarrativeHooks,
  card: Record<string, unknown>,
  replacedTopKeys: ReadonlySet<string>,
): boolean {
  for (const [k, v] of Object.entries(card)) {
    if (!hooks.allowAdult && hooks.adultCustomFieldKeys.has(k)) continue;
    if (replacedTopKeys.has(k)) continue;
    if (k === 'details') {
      const details = asRecord(v);
      if (!details) continue;
      for (const [dk, dv] of Object.entries(details)) {
        if (!hooks.allowAdult && hooks.adultCustomFieldKeys.has(dk)) continue;
        if (replacedTopKeys.has(`details.${dk}`)) continue;
        if (hooks.hasVisibleCardText(dv)) return true;
      }
      continue;
    }
    if (k === 'namingProfile' && replacedTopKeys.has('namingProfile.research')) {
      const np = asRecord(v);
      if (!np) continue;
      for (const pk of ['originLanguageName', 'deprecatedNames', 'paradigm', 'cultureLock']) {
        if (hooks.hasVisibleCardText(np[pk])) return true;
      }
      continue;
    }
    if (hooks.hasVisibleCardText(v)) return true;
  }
  return false;
}

/**
 * Applies step 3a across `asset_cards`: renames target card name + narrative,
 * reports preserved historical aliases, updates research/考据 notes on unlocked
 * non-adult sibling cards, and records remaining sibling mentions for review.
 */
export function applyAssetCardsRename(
  hooks: EntityRenameNarrativeHooks,
  assetCards: unknown,
  targetCardId: string,
): void {
  if (!Array.isArray(assetCards)) return;
  for (let idx = 0; idx < assetCards.length; idx += 1) {
    const card = asRecord(assetCards[idx]);
    if (!card) continue;
    if (!hooks.allowAdult && isAdultOnlyAssetCard(card, hooks.cardSchema)) continue;
    if (card.id === targetCardId) {
      if (card.name !== hooks.newName && hooks.newName) {
        hooks.setInSection(['asset_cards', idx, 'name'], hooks.newName);
        hooks.countsMap['asset_card_master'] = (hooks.countsMap['asset_card_master'] ?? 0) + 1;
      }
      replaceYamlNarrativeRecursive(
        hooks,
        ['asset_cards', idx],
        card,
        'asset_card_self_narrative',
        hooks.targetCardSkipKeys,
      );
      if (hasPreservedHistoricalAliases(hooks, card)) {
        hooks.pushManualReview(
          'asset_card_aliases',
          String(card.name ?? card.id ?? 'target_card'),
          'entity_rename.manual_review.historical_alias_preserved',
        );
      }
    } else {
      const siblingLocked = card.locked === true || card.status === 'locked';
      const replacedKeys = siblingLocked
        ? new Set<string>()
        : replaceSiblingCardResearchNotes(hooks, idx, card);
      if (hasUnreplacedSiblingCardMention(hooks, card, replacedKeys)) {
        hooks.pushManualReview(
          'asset_card_description',
          String(card.name ?? card.id ?? 'unnamed_card'),
          'entity_rename.manual_review.sibling_card_mention',
        );
      }
    }
  }
}

/**
 * Replaces entity mentions across user-visible `project.yaml` narrative fields
 * (`meta.synopsis`/`logline`, `creative_brief`, `creative_preferences.note`,
 * and `world_setting`) without mutating schema ID/enum/path/switch fields.
 */
export function replaceProjectOverviewAndNarrativeFields(
  hooks: EntityRenameNarrativeHooks,
  parsedDoc: Record<string, unknown>,
): void {
  const metaObj = asRecord(parsedDoc.meta);
  if (metaObj) replaceFields(hooks, ['meta'], metaObj, ['synopsis', 'logline'], 'project_overview');

  const creativeBrief = asRecord(parsedDoc.creative_brief);
  if (creativeBrief && (hooks.allowAdult || !hooks.isAdultRecord(creativeBrief))) {
    replaceFields(
      hooks,
      ['creative_brief'],
      creativeBrief,
      [
        'rawRequirement',
        'core_selling_point',
        'reader_desire_substitute',
        'theme',
        'tone',
        'audience',
      ],
      'creative_brief',
    );
    replaceStringArrays(
      hooks,
      ['creative_brief'],
      creativeBrief,
      ['userConstraints', 'taboos', 'selling_point_keywords'],
      'creative_brief',
    );
    if (Array.isArray(creativeBrief.commitments)) {
      for (let i = 0; i < creativeBrief.commitments.length; i += 1) {
        const entry = asRecord(creativeBrief.commitments[i]);
        if (entry)
          hooks.replaceYamlStringField(
            ['creative_brief', 'commitments', i],
            entry,
            'content',
            'creative_brief',
          );
      }
    }
    const philosophy = asRecord(creativeBrief.creative_philosophy);
    if (philosophy) {
      replaceYamlNarrativeRecursive(
        hooks,
        ['creative_brief', 'creative_philosophy'],
        philosophy,
        'creative_brief',
        CREATIVE_PHILOSOPHY_SKIP_KEYS,
      );
    }
  }

  const creativePrefs = asRecord(parsedDoc.creative_preferences);
  if (creativePrefs)
    hooks.replaceYamlStringField(
      ['creative_preferences'],
      creativePrefs,
      'note',
      'creative_preferences',
    );

  const worldSetting = asRecord(parsedDoc.world_setting);
  if (worldSetting && (hooks.allowAdult || !hooks.isAdultRecord(worldSetting))) {
    replaceFields(hooks, ['world_setting'], worldSetting, ['premise', 'era'], 'world_setting');
    replaceStringArrays(
      hooks,
      ['world_setting'],
      worldSetting,
      [
        'world_constitution',
        'tone_rules',
        'open_questions',
        'rules',
        'power_structures',
        'taboos',
        'visual_language',
      ],
      'world_setting',
    );
    if (Array.isArray(worldSetting.locations)) {
      for (let i = 0; i < worldSetting.locations.length; i += 1) {
        const loc = asRecord(worldSetting.locations[i]);
        if (loc)
          replaceFields(
            hooks,
            ['world_setting', 'locations', i],
            loc,
            ['name', 'description'],
            'world_setting',
          );
      }
    }
    const society = asRecord(worldSetting.society_and_ecology);
    if (society) {
      hooks.replaceYamlStringField(
        ['world_setting', 'society_and_ecology'],
        society,
        'power_regime',
        'world_setting',
      );
      if (typeof society.social_hierarchy === 'string') {
        hooks.replaceYamlStringField(
          ['world_setting', 'society_and_ecology'],
          society,
          'social_hierarchy',
          'world_setting',
        );
      } else {
        replaceYamlStringArray(
          hooks,
          ['world_setting', 'society_and_ecology', 'social_hierarchy'],
          society.social_hierarchy,
          'world_setting',
        );
      }
      replaceStringArrays(
        hooks,
        ['world_setting', 'society_and_ecology'],
        society,
        ['functional_professions', 'resource_currencies'],
        'world_setting',
      );
    }
    const guardrails = asRecord(worldSetting.world_guardrails);
    if (guardrails) {
      for (const [gk, gv] of Object.entries(guardrails)) {
        const gObj = asRecord(gv);
        if (!gObj) continue;
        for (const [fk, fv] of Object.entries(gObj)) {
          if (fk === 'tierAnchors' && Array.isArray(fv)) {
            for (let i = 0; i < fv.length; i += 1) {
              const anchor = asRecord(fv[i]);
              if (anchor)
                replaceFields(
                  hooks,
                  ['world_setting', 'world_guardrails', gk, 'tierAnchors', i],
                  anchor,
                  ['tierName', 'concreteBenchmark', 'scarcityNote'],
                  'world_setting',
                );
            }
          } else if (WORLD_GUARDRAIL_TEXT_KEYS.has(fk)) {
            if (typeof fv === 'string')
              hooks.replaceYamlStringField(
                ['world_setting', 'world_guardrails', gk],
                gObj,
                fk,
                'world_setting',
              );
            else if (Array.isArray(fv))
              replaceYamlStringArray(
                hooks,
                ['world_setting', 'world_guardrails', gk, fk],
                fv,
                'world_setting',
              );
          }
        }
      }
    }
  }
}
