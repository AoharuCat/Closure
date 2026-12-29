import { sameReadOrdinalDomain } from '@closure/shared-contracts';
import type {
  NativeReadContext,
  NativeReadContextQuestion,
  ReadContextChoice,
  ReadOrdinalDomainOptions,
} from '@closure/shared-contracts';
import type { ReadContextProjectFacts } from '@closure/storage-engine/fs/readContextProjectFacts';
import { failReadContext as fail } from './readContextQuestionErrors';

const RAW_ID_LIKE_RE =
  /^(?:ep|episode|ch|chapter|char|character|card|subj|subject)[-_:]?[0-9a-f-]{3,}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function formatEpisodeDisplayLabel(
  facts: ReadContextProjectFacts,
  episodeId: string,
): string {
  const target = facts.episodeOutlines?.find((episode) => episode.id === episodeId);
  const cleanTitle = target?.title?.trim();
  if (cleanTitle) {
    if (/^(?:第\s*\d+|chapter\s+\d+|ep(?:isode)?\s*\d+)/i.test(cleanTitle)) {
      return cleanTitle;
    }
    return target && typeof target.index === 'number'
      ? `第 ${target.index + 1} 章《${cleanTitle}》`
      : cleanTitle;
  }
  if (target && typeof target.index === 'number') {
    return `第 ${target.index + 1} 章`;
  }
  return RAW_ID_LIKE_RE.test(episodeId.trim()) ? '当前目标章节' : episodeId;
}

export type CharacterDisplayNameMap =
  Readonly<Record<string, string>> | ReadonlyMap<string, string>;

function lookupCharacterDisplayName(
  characterDisplayNames: CharacterDisplayNameMap | undefined,
  key: string | undefined,
): string | undefined {
  if (!characterDisplayNames || !key) return undefined;
  const raw =
    characterDisplayNames instanceof Map
      ? characterDisplayNames.get(key)
      : Object.hasOwn(characterDisplayNames, key)
        ? (characterDisplayNames as Readonly<Record<string, string>>)[key]
        : undefined;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed.length > 0 ? trimmed : undefined;
}

function formatCharacterSubjectDisplayLabel(
  facts: ReadContextProjectFacts,
  characterSubjectId: string | undefined,
  characterDisplayNames?: CharacterDisplayNameMap,
): string {
  const raw = typeof characterSubjectId === 'string' ? characterSubjectId.trim() : '';
  if (!raw) return '指定人物';
  const matched = facts.characterSubjects?.find(
    (item) => item.subjectId === raw || item.cardId === raw,
  );
  const displayName =
    lookupCharacterDisplayName(characterDisplayNames, matched?.cardId) ??
    lookupCharacterDisplayName(characterDisplayNames, raw) ??
    lookupCharacterDisplayName(characterDisplayNames, matched?.subjectId);
  if (displayName) return displayName;
  const candidate = matched?.cardId && !RAW_ID_LIKE_RE.test(matched.cardId) ? matched.cardId : raw;
  return RAW_ID_LIKE_RE.test(candidate) ? '已选定人物' : candidate;
}

export function scopeCopy(
  f: ReadContextProjectFacts,
  s: ReadContextChoice['selection'],
  characterDisplayNames?: CharacterDisplayNameMap,
) {
  const c = formatCharacterSubjectDisplayLabel(f, s.characterSubjectId, characterDisplayNames);
  const k = s.hBoundary !== 'target-chapter' ? 0 : { author: 1, reader: 2, character: 3 }[s.pov];
  return [
    '看全书大纲与伏笔\n（适合开书 / 跨卷统筹）\n允许 AI 读取全书大纲、隐藏设定与后文伏笔（计划与推测不视为已发生正文）。',
    '仅看前文已写正文\n（屏蔽后文防剧透）\n只读本章之前已写正文与本章修改前原稿，屏蔽后文大纲以防提前剧透。',
    '仅看读者已读公开内容\n（排查剧透）\n只读读者截至本章之前能看到的公开正文，用于排查悬念是否泄密。',
    `仅看角色「${c}」已知信息\n（防开天眼）\n只读「${c}」截至当前已知的内容，避免角色说出不该知道的秘密。`,
  ][k].split('\n');
}

export function buildReadContextCandidates(input: {
  facts: ReadContextProjectFacts;
  choices: readonly ReadContextChoice[];
  contexts: readonly NativeReadContext[];
  ordinalMetadata?: ReadOrdinalDomainOptions;
  characterDisplayNames?: CharacterDisplayNameMap;
}): NativeReadContextQuestion['candidates'] {
  const { facts, choices, contexts, ordinalMetadata, characterDisplayNames } = input;
  const distinctEpisodeIds = new Set(choices.map((choice) => choice.episodeId));
  const baseHeadlines = choices.map((choice) => {
    const [mode, tag] = scopeCopy(facts, choice.selection, characterDisplayNames);
    return `${mode}${tag}`;
  });
  const hasDuplicateBaseHeadline = new Set(baseHeadlines).size < baseHeadlines.length;
  const includeEpisodeInHeadline = distinctEpisodeIds.size > 1 || hasDuplicateBaseHeadline;
  return contexts.map((context, index) => {
    const choice = choices[index]!;
    const episodeLabel = formatEpisodeDisplayLabel(facts, choice.episodeId);
    const [mode, tag, scope] = scopeCopy(facts, choice.selection, characterDisplayNames);
    let time = '';
    let timeSuffix = '';
    if (context.t.kind === 'ordinal-bound') {
      time = `旧版来源记录顺序上限 ${context.t.ceiling}（仅表示记录排序，未绑定实际认知时间）`;
      timeSuffix = ` · 顺序上限 ${context.t.ceiling}`;
    }
    if (context.t.kind === 'actual-ordinal-bound') {
      const bound = context.t;
      const option =
        ordinalMetadata?.status === 'available'
          ? ordinalMetadata.options.find((item) =>
              sameReadOrdinalDomain(item.ref, bound.ordinalDomainRef),
            )
          : undefined;
      if (!option) return fail('source-changed');
      time = `认知时间：${option.label} ${bound.point} ${option.unit}（登记修订 ${bound.ordinalDomainRef.revision}）`;
      timeSuffix = ` · ${option.label} ${bound.point}${option.unit}`;
    }
    const headline = includeEpisodeInHeadline
      ? `${index + 1}. ${episodeLabel} · ${mode}${tag}${hasDuplicateBaseHeadline ? timeSuffix : ''}`
      : `${index + 1}. ${mode}${tag}`;
    return { headline, detail: `目标：${episodeLabel}。${scope}${time}` };
  });
}
