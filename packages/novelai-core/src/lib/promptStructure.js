import {
  formatPrompt,
  formatPromptGroupedInline,
  formatPromptInline,
  normalizeCategory,
  parsePrompt,
  repairLegacyPromptTags,
} from './prompt.js';
import { analyzeNovelAIAutomaticPrompts, extractNovelAIAutoSettings } from './novelaiAutoPrompt.js';

const createId = () => crypto.randomUUID();
export const MAX_PROMPT_CHARACTERS = 22;

const PROMPT_ANNOTATION_FIELDS = new Set([
  'category',
  'category_source',
  'note',
  'translation',
  'translation_source',
]);

export function isPromptAnnotationField(field) {
  return PROMPT_ANNOTATION_FIELDS.has(field);
}

export function isPromptAnnotationPatch(patch = {}) {
  return Object.keys(patch).every(isPromptAnnotationField);
}

function safeObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function promptCaption(source) {
  return safeObject(source).caption || {};
}

function firstCenter(...candidates) {
  for (const candidate of candidates) {
    const center = Array.isArray(candidate) ? candidate[0] : candidate;
    if (center && Number.isFinite(Number(center.x)) && Number.isFinite(Number(center.y))) {
      return {
        x: Math.max(0, Math.min(1, Number(center.x))),
        y: Math.max(0, Math.min(1, Number(center.y))),
      };
    }
  }
  return { x: 0.5, y: 0.5 };
}

export function extractV4PromptData(
  raw = {},
  fallbackPrompt = '',
  fallbackUndesired = '',
  model = '',
) {
  const positive = safeObject(raw.v4_prompt);
  const negative = safeObject(raw.v4_negative_prompt);
  const positiveCaption = promptCaption(positive);
  const negativeCaption = promptCaption(negative);
  const positiveCharacters = Array.isArray(positiveCaption.char_captions)
    ? positiveCaption.char_captions
    : [];
  const negativeCharacters = Array.isArray(negativeCaption.char_captions)
    ? negativeCaption.char_captions
    : [];
  const characterCount = Math.max(positiveCharacters.length, negativeCharacters.length);

  return {
    base_prompt_raw:
      typeof positiveCaption.base_caption === 'string'
        ? positiveCaption.base_caption
        : String(fallbackPrompt || ''),
    base_undesired_raw:
      typeof negativeCaption.base_caption === 'string'
        ? negativeCaption.base_caption
        : String(fallbackUndesired || ''),
    use_coords: Boolean(positive.use_coords),
    use_order: positive.use_order !== false,
    novelai_auto: extractNovelAIAutoSettings(raw, model),
    characters: Array.from({ length: characterCount }, (_, index) => {
      const prompt = safeObject(positiveCharacters[index]);
      const undesired = safeObject(negativeCharacters[index]);
      return {
        prompt_raw: String(prompt.char_caption || ''),
        undesired_raw: String(undesired.char_caption || ''),
        center: firstCenter(prompt.centers, undesired.centers),
      };
    }),
  };
}

function rawStructureFromMetadata(metadata = {}) {
  if (metadata.prompt_structure_raw) return metadata.prompt_structure_raw;
  const extra = safeObject(metadata.extra_json);
  const parsed = safeObject(extra.parsed);
  return extractV4PromptData(parsed, metadata.prompt_raw, metadata.negative_prompt, metadata.model);
}

function normalizeTag(tag, idFactory) {
  return {
    ...tag,
    id: tag?.id || idFactory(),
    tag: String(tag?.tag || ''),
    translation: String(tag?.translation || ''),
    category: normalizeCategory(tag?.category, tag?.tag),
    weight: Number.isFinite(Number(tag?.weight)) ? Number(tag.weight) : 1,
    brace_depth: Math.trunc(Number(tag?.brace_depth) || 0),
    brace_group: String(tag?.brace_group || ''),
    brace_trailing_comma: Boolean(tag?.brace_trailing_comma),
    note: String(tag?.note || ''),
  };
}

function normalizeTags(tags, rawPrompt, idFactory) {
  const source = Array.isArray(tags)
    ? repairLegacyPromptTags(tags, rawPrompt || '', idFactory)
    : parsePrompt(rawPrompt || '', idFactory);
  return source.map((tag) => normalizeTag(tag, idFactory));
}

export function normalizePromptStructure(structure, metadata = {}, idFactory = createId) {
  const parsedStructure = safeObject(structure);
  const metadataStructure = rawStructureFromMetadata(metadata);
  const storedAutomaticSettings = Object.prototype.hasOwnProperty.call(
    parsedStructure,
    'novelai_auto',
  )
    ? safeObject(parsedStructure.novelai_auto)
    : safeObject(metadataStructure.novelai_auto);
  const hasStoredCharacters = Object.prototype.hasOwnProperty.call(parsedStructure, 'characters');
  const sourceCharacters =
    hasStoredCharacters && Array.isArray(parsedStructure.characters)
      ? parsedStructure.characters
      : metadataStructure.characters;
  const baseUndesiredRaw = Object.prototype.hasOwnProperty.call(
    parsedStructure,
    'base_undesired_raw',
  )
    ? String(parsedStructure.base_undesired_raw || '')
    : String(metadataStructure.base_undesired_raw || metadata.negative_prompt || '');

  return {
    base_prompt_raw: Object.prototype.hasOwnProperty.call(parsedStructure, 'base_prompt_raw')
      ? String(parsedStructure.base_prompt_raw || '')
      : String(metadataStructure.base_prompt_raw || metadata.prompt_raw || ''),
    ...(parsedStructure.block_annotations &&
    typeof parsedStructure.block_annotations === 'object' &&
    !Array.isArray(parsedStructure.block_annotations)
      ? {
          block_annotations: Object.fromEntries(
            Object.entries(parsedStructure.block_annotations)
              .filter(([, value]) => Array.isArray(value))
              .map(([key, value]) => [
                key,
                value
                  .filter((entry) => entry && typeof entry.raw === 'string')
                  .map((entry) => ({
                    raw: entry.raw,
                    ...(entry.textLayout ? { textLayout: true } : {}),
                    ...(typeof entry.displayLabel === 'string'
                      ? { displayLabel: entry.displayLabel }
                      : {}),
                    start: Number.isFinite(entry.start) ? entry.start : 0,
                    ...(['tags', 'paragraph'].includes(entry.type) ? { type: entry.type } : {}),
                    ...(typeof entry.translation === 'string'
                      ? { translation: entry.translation }
                      : {}),
                  })),
              ]),
          ),
        }
      : {}),
    base_undesired_raw: baseUndesiredRaw,
    base_undesired_tags: normalizeTags(
      parsedStructure.base_undesired_tags,
      baseUndesiredRaw,
      idFactory,
    ),
    use_coords: Object.prototype.hasOwnProperty.call(parsedStructure, 'use_coords')
      ? Boolean(parsedStructure.use_coords)
      : Boolean(metadataStructure.use_coords),
    use_order: Object.prototype.hasOwnProperty.call(parsedStructure, 'use_order')
      ? Boolean(parsedStructure.use_order)
      : metadataStructure.use_order !== false,
    novelai_auto: { ...extractNovelAIAutoSettings({}, metadata.model), ...storedAutomaticSettings },
    characters: (sourceCharacters || []).map((character, index) => {
      const metadataCharacter = metadataStructure.characters[index] || {};
      const promptRaw = Object.prototype.hasOwnProperty.call(character, 'prompt_raw')
        ? character.prompt_raw
        : metadataCharacter.prompt_raw;
      const undesiredRaw = Object.prototype.hasOwnProperty.call(character, 'undesired_raw')
        ? character.undesired_raw
        : metadataCharacter.undesired_raw;
      return {
        id: character.id || idFactory(),
        label: String(character.label || `Character ${index + 1}`),
        prompt_raw: String(promptRaw || ''),
        undesired_raw: String(undesiredRaw || ''),
        prompt_tags: normalizeTags(character.prompt_tags, promptRaw, idFactory),
        undesired_tags: normalizeTags(character.undesired_tags, undesiredRaw, idFactory),
        center: firstCenter(character.center, character.centers),
      };
    }),
  };
}

export function createPromptStructure(metadata = {}, idFactory = createId) {
  return normalizePromptStructure(null, metadata, idFactory);
}

export function getPromptScopes(project) {
  const structure = project.prompt_structure || normalizePromptStructure(null, project.metadata);
  const scopes = [
    {
      key: 'base:prompt',
      kind: 'base',
      polarity: 'prompt',
      label: '基础提示词',
      raw_prompt: structure.base_prompt_raw ?? project.metadata?.prompt_raw ?? '',
      tags: project.tags || [],
    },
    {
      key: 'base:undesired',
      kind: 'base',
      polarity: 'undesired',
      label: '负面提示词',
      raw_prompt: structure.base_undesired_raw ?? project.metadata?.negative_prompt ?? '',
      tags: structure.base_undesired_tags || [],
    },
    ...structure.characters.flatMap((character, index) => [
      {
        key: `character:${character.id}:prompt`,
        kind: 'character',
        polarity: 'prompt',
        characterId: character.id,
        characterIndex: index,
        character,
        label:
          /^Character \d+$/i.test(character.label) || !character.label
            ? `角色 ${index + 1}`
            : character.label,
        raw_prompt: character.prompt_raw || '',
        tags: character.prompt_tags,
      },
      {
        key: `character:${character.id}:undesired`,
        kind: 'character',
        polarity: 'undesired',
        characterId: character.id,
        characterIndex: index,
        character,
        label: `${/^Character \d+$/i.test(character.label) || !character.label ? `角色 ${index + 1}` : character.label} 的负面提示词`,
        raw_prompt: character.undesired_raw || '',
        tags: character.undesired_tags,
      },
    ]),
  ];
  const automatic = analyzeNovelAIAutomaticPrompts(
    { ...project, prompt_structure: structure },
    scopes,
  );
  return scopes.map((scope) => ({ ...scope, automation: automatic.scopes[scope.key] || null }));
}

export function getPromptScope(project, scopeKey = 'base:prompt') {
  return (
    getPromptScopes(project).find((scope) => scope.key === scopeKey) || getPromptScopes(project)[0]
  );
}

export function updatePromptScope(project, scopeKey, tags, rawPrompt) {
  const structure = normalizePromptStructure(project.prompt_structure, project.metadata);
  const nextRawPrompt =
    rawPrompt === undefined ? formatPromptGroupedInline(tags) : String(rawPrompt || '');
  if (scopeKey === 'base:prompt') {
    return { ...project, tags, prompt_structure: { ...structure, base_prompt_raw: nextRawPrompt } };
  }
  if (scopeKey === 'base:undesired') {
    return {
      ...project,
      prompt_structure: {
        ...structure,
        base_undesired_raw: nextRawPrompt,
        base_undesired_tags: tags,
      },
    };
  }
  const [, characterId, polarity] = scopeKey.split(':');
  const field = polarity === 'undesired' ? 'undesired_tags' : 'prompt_tags';
  const rawField = polarity === 'undesired' ? 'undesired_raw' : 'prompt_raw';
  return {
    ...project,
    prompt_structure: {
      ...structure,
      characters: structure.characters.map((character) =>
        character.id === characterId
          ? { ...character, [field]: tags, [rawField]: nextRawPrompt }
          : character,
      ),
    },
  };
}

export function updatePromptScopeAnnotations(project, scopeKey, tags) {
  const scope = getPromptScope(project, scopeKey);
  return updatePromptScope(project, scopeKey, tags, scope.raw_prompt);
}

export function updatePromptCharacter(project, characterId, patch) {
  const structure = normalizePromptStructure(project.prompt_structure, project.metadata);
  return {
    ...project,
    prompt_structure: {
      ...structure,
      characters: structure.characters.map((character) =>
        character.id === characterId ? { ...character, ...patch } : character,
      ),
    },
  };
}

export function addPromptCharacter(project, idFactory = createId) {
  const structure = normalizePromptStructure(project.prompt_structure, project.metadata, idFactory);
  if (structure.characters.length >= MAX_PROMPT_CHARACTERS) return project;
  const names = new Set(
    structure.characters.map((c, i) =>
      /^Character \d+$/.test(c.label) ? `角色 ${i + 1}` : c.label,
    ),
  );
  let number = 1;
  while (names.has(`角色 ${number}`)) number++;
  const character = {
    id: idFactory(),
    label: `角色 ${number}`,
    prompt_tags: [],
    undesired_tags: [],
    center: { x: 0.5, y: 0.5 },
  };
  return {
    ...project,
    prompt_structure: { ...structure, characters: [...structure.characters, character] },
  };
}

export function removePromptCharacter(project, characterId) {
  const structure = normalizePromptStructure(project.prompt_structure, project.metadata);
  return {
    ...project,
    prompt_structure: {
      ...structure,
      characters: structure.characters.filter((character) => character.id !== characterId),
    },
  };
}

export function allPromptTags(project) {
  return getPromptScopes(project).flatMap((scope) => scope.tags);
}

export function countPromptTags(project) {
  return allPromptTags(project).length;
}

export function formatPositivePrompt(project) {
  const scopes = getPromptScopes(project).filter((scope) => scope.polarity === 'prompt');
  return scopes
    .map((scope) => formatPrompt(scope.tags))
    .filter(Boolean)
    .join('\n|\n');
}

/** Blank lines authored in text mode delimit blocks; imported raw bytes remain unchanged. */
export function promptForTransmission(raw, project, key) {
  return project.prompt_structure?.block_annotations?.[key]?.some((b) => b.textLayout)
    ? String(raw).replace(/,?[ \t]*\n[ \t]*\n\s*/g, ', ')
    : raw;
}
export function formatPositivePromptForCopy(project, { includeAutomatic = false } = {}) {
  return getPromptScopes(project)
    .filter((scope) => scope.polarity === 'prompt')
    .map((scope) => {
      let raw = String(scope.raw_prompt || '').trim()
        ? scope.raw_prompt
        : formatPromptInline(scope.tags);
      if (includeAutomatic && scope.automation?.virtual && scope.automation.template)
        raw = [raw, scope.automation.template].filter(Boolean).join(', ');
      else if (!includeAutomatic && ['confirmed', 'inferred'].includes(scope.automation?.status))
        raw = scope.automation.cleanedRaw;
      return promptForTransmission(raw, project, scope.key);
    })
    .filter(Boolean)
    .join('\n|\n');
}

export function positiveRawPromptScopes(project) {
  return getPromptScopes(project).filter(
    (scope) => scope.polarity === 'prompt' && String(scope.raw_prompt || '').trim(),
  );
}

export function formatPositiveScopeForCopy(project, scopeKey) {
  const scope = getPromptScope(project, scopeKey);
  return scope.polarity === 'prompt' ? formatPromptInline(scope.tags) : '';
}

export function positivePromptCopyOptions(project, { includeAutomatic = false } = {}) {
  const scopes = getPromptScopes(project).filter((scope) => scope.polarity === 'prompt');
  return scopes.map((scope) => {
    const excludeAutomatic =
      !includeAutomatic && ['confirmed', 'inferred'].includes(scope.automation?.status);
    const automaticCount = ['confirmed', 'inferred'].includes(scope.automation?.status)
      ? scope.automation.tagCount
      : 0;
    return {
      key: scope.key,
      label:
        scope.kind === 'base'
          ? excludeAutomatic
            ? '复制基础提示词（不含自动质量词）'
            : '复制完整基础提示词'
          : `复制角色 ${(scope.characterIndex ?? 0) + 1} 提示词`,
      text: promptForTransmission(
        excludeAutomatic
          ? scope.automation.cleanedRaw
          : includeAutomatic && scope.automation?.virtual && scope.automation.template
            ? [scope.raw_prompt, scope.automation.template].filter(Boolean).join(', ')
            : String(scope.raw_prompt || '').trim()
              ? scope.raw_prompt
              : formatPromptInline(scope.tags),
        project,
        scope.key,
      ),
      count: scope.tags.length - (excludeAutomatic ? scope.automation.tagIds.length : 0),
      automaticCount,
    };
  });
}

export function syncProjectPromptMetadata(project) {
  const structure = normalizePromptStructure(project.prompt_structure, project.metadata);
  const tags = (project.tags || []).map((tag) => ({
    ...tag,
    category: normalizeCategory(tag.category, tag.tag),
  }));
  return {
    ...project,
    tags,
    prompt_structure: structure,
    metadata: {
      ...project.metadata,
      prompt_raw: structure.base_prompt_raw,
      negative_prompt: structure.base_undesired_raw,
    },
  };
}

export function promptSnapshot(project) {
  return {
    tags: project.tags || [],
    prompt_structure: normalizePromptStructure(project.prompt_structure, project.metadata),
    ...(project.params ? { params: structuredClone(project.params) } : {}),
    ...(project.references ? { references: structuredClone(project.references) } : {}),
  };
}

export function restorePromptSnapshot(project, snapshot) {
  if (Array.isArray(snapshot)) return { ...project, tags: snapshot };
  return {
    ...project,
    tags: Array.isArray(snapshot?.tags) ? snapshot.tags : project.tags,
    prompt_structure: normalizePromptStructure(snapshot?.prompt_structure, project.metadata),
    ...(snapshot?.params ? { params: structuredClone(snapshot.params) } : {}),
    ...(snapshot?.references ? { references: structuredClone(snapshot.references) } : {}),
  };
}
