export type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

export type ParsedAutoFactSection = { title: string | null; items: string[] };

const HANDOFF_TAG_RE =
  /\[\/?(?:volume_retrospective_handoff|carry_over_foreshadows|carry_over_info_gaps|volume_character_growth|author_highlights|next_volume_mandates)\b/i;

const BARE_VOLUME_ID_RE = /^vol(?:ume)?[-_]\d+$/i;
const GENERIC_VOLUME_TITLE_RE = /^(?:第\s*\d+\s*卷|volume\s+\d+|vol\.?\s*\d+)$/i;
const PREFIXED_VOLUME_TITLE_RE =
  /^(?:第\s*(?:\d+|[一二三四五六七八九十百]+)\s*卷|volume\s+\d+|vol\.?\s*\d+)\s*[:：\-—·\s]+\S/i;

function isBareOrGenericVolumeTitle(value: string): boolean {
  const trimmed = value.trim();
  return !trimmed || BARE_VOLUME_ID_RE.test(trimmed) || GENERIC_VOLUME_TITLE_RE.test(trimmed);
}

function resolveHandoffVolumeTitle(
  rawVol: string,
  index: string,
  phaseTitlesById?: Readonly<Record<string, string>>,
): string {
  const trimmed = rawVol.trim();
  if (!isBareOrGenericVolumeTitle(trimmed)) return trimmed;
  if (!phaseTitlesById) return '';
  const candidateKeys = [
    trimmed,
    `vol-${index}`,
    `vol_${index}`,
    `volume-${index}`,
    `volume_${index}`,
  ];
  for (const key of candidateKeys) {
    if (!key) continue;
    const candidate = phaseTitlesById[key]?.trim() ?? '';
    if (candidate && !isBareOrGenericVolumeTitle(candidate)) return candidate;
  }
  return '';
}

function humanizeAutoFactFieldTokens(text: string, t: TranslateFn): string {
  const turningPoint = t('cocreation.macroReview.col2.fieldGrowthTurningPoint');
  const arc = t('cocreation.macroReview.col2.fieldGrowthArc');
  return text
    .replace(/\bgrowth_turning_point\b/g, turningPoint)
    .replace(/\bgrowth_arc\b/g, arc)
    .replace(/成长转折/g, turningPoint)
    .replace(/成长弧线/g, arc);
}

export function parseMacroAutoFactForDisplay(
  fact: { code?: string; summary: string },
  t: TranslateFn,
  phaseTitlesById?: Readonly<Record<string, string>>,
): { header: string | null; metrics: string | null; sections: ParsedAutoFactSection[] } {
  const raw = fact.summary.trim();
  if (fact.code !== 'volume_retrospective_handoff' && !HANDOFF_TAG_RE.test(raw)) {
    const cleaned = raw ? humanizeAutoFactFieldTokens(raw, t) : '';
    return {
      header: null,
      metrics: null,
      sections: cleaned ? [{ title: null, items: [cleaned] }] : [],
    };
  }
  const labels: Record<string, string> = {
    carry_over_foreshadows: t('cocreation.macroReview.col2.handoffForeshadows'),
    carry_over_info_gaps: t('cocreation.macroReview.col2.handoffInfoGaps'),
    volume_character_growth: t('cocreation.macroReview.col2.handoffGrowth'),
    author_highlights: t('cocreation.macroReview.col2.handoffHighlights'),
    next_volume_mandates: t('cocreation.macroReview.col2.handoffMandates'),
  };
  let header: string | null = null;
  let metrics: string | null = null;
  const sections: ParsedAutoFactSection[] = [];
  let cur: ParsedAutoFactSection = { title: null, items: [] };
  const flush = () => (cur.title !== null || cur.items.length > 0 ? sections.push(cur) : 0);
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^\[\/[a-z_][a-z0-9_]*\]$/i.test(line)) continue;
    const open = line.match(/^\[volume_retrospective_handoff\b([^\]]*)\]$/i);
    if (open) {
      const a = open[1] ?? '';
      const index = a.match(/\bindex=(\d+)/i)?.[1] ?? '1';
      const chapters = a.match(/\bchapters=([\d-]+)/i)?.[1] ?? '-';
      const rawVol = a.match(/\bvolume="([^"]*)"/i)?.[1]?.trim() ?? '';
      const resolvedVol = resolveHandoffVolumeTitle(rawVol, index, phaseTitlesById);
      header = resolvedVol
        ? PREFIXED_VOLUME_TITLE_RE.test(resolvedVol)
          ? t('cocreation.macroReview.col2.handoffHeaderWithPrefixedTitle', {
              volume: resolvedVol,
              chapters,
            })
          : t('cocreation.macroReview.col2.handoffHeader', {
              index,
              volume: resolvedVol,
              chapters,
            })
        : t('cocreation.macroReview.col2.handoffHeaderNoTitle', {
            index,
            chapters,
          });
      continue;
    }
    const sec = line.match(/^\[([a-z_][a-z0-9_]*)\]$/i);
    if (sec) {
      flush();
      cur = { title: labels[sec[1]!.toLowerCase()] ?? null, items: [] };
      continue;
    }
    if (/^fulfillment=/i.test(line) && /\bpacing=/i.test(line)) {
      metrics = t('cocreation.macroReview.col2.handoffMetrics', {
        fulfillment: line.match(/fulfillment=([^|]+)/i)?.[1]?.trim() ?? '-',
        overdue: line.match(/overdue=(\d+)/i)?.[1] ?? '0',
        avgWords: line.match(/avgWords=(\d+)/i)?.[1] ?? '0',
        unresolvedThreads: line.match(/unresolvedThreads=(\d+)/i)?.[1] ?? '0',
      });
      continue;
    }
    const item = humanizeAutoFactFieldTokens(
      line
        .replace(/^-\s*/, '')
        .replace(/\[\/?volume_retrospective_handoff(?:\s+[^\]]*)?\]/gi, '')
        .replace(/^\[\/?[a-z_][a-z0-9_]*(?:\s+[^\]]*)?\]\s*/gi, '')
        .replace(/^\((?:foreshadow|info_gap|promise|thread)\/[^)]*\)\s*/i, '')
        .trim(),
      t,
    );
    if (item) cur.items.push(item);
  }
  flush();
  return { header, metrics, sections };
}
