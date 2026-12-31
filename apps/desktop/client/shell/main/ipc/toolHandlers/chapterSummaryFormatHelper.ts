import type { ChapterSummaryRecord } from '../../db/worldStateRepository';

const MAX_FALLBACK_SUMMARY_CHARS = 900;
const MAX_SECTION_ITEMS = 5;
const MAX_ITEM_CHARS = 100;

function truncateInline(raw: string, maxChars: number): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function collectStateSnippets(value: unknown, prefix: string, out: string[], depth = 0): void {
  if (out.length >= 4 || depth > 2 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed)
      out.push(prefix ? `${prefix}=${truncateInline(trimmed, 36)}` : truncateInline(trimmed, 36));
    return;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    out.push(prefix ? `${prefix}=${String(value)}` : String(value));
    return;
  }
  if (Array.isArray(value)) {
    const scalars = value
      .filter(
        (item) => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean',
      )
      .map((item) => String(item).trim())
      .filter(Boolean)
      .slice(0, 3);
    if (scalars.length > 0) {
      const joined = truncateInline(scalars.join('/'), 40);
      out.push(prefix ? `${prefix}=${joined}` : joined);
    }
    return;
  }
  if (typeof value === 'object') {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (out.length >= 4) break;
      if (key.startsWith('__')) continue;
      collectStateSnippets(entry, prefix ? `${prefix}.${key}` : key, out, depth + 1);
    }
  }
}

function formatCompactState(state: Record<string, unknown>): string {
  const snippets: string[] = [];
  collectStateSnippets(state, '', snippets);
  return truncateInline(snippets.join(', '), MAX_ITEM_CHARS);
}

function readOptionalString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === 'string' ? value.trim() : '';
}

function readOptionalStringList(record: Record<string, unknown>, key: string): string[] {
  const value = record[key];
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => truncateInline(entry, MAX_ITEM_CHARS));
}

function formatStructuredFallbackBullets(record: ChapterSummaryRecord): string[] {
  const s = record.summary;
  const extra = s as unknown as Record<string, unknown>;
  const bullets: string[] = [];

  const chapterHook = readOptionalString(extra, 'chapterHook');
  if (chapterHook) {
    bullets.push(`章末钩子：${truncateInline(chapterHook, 140)}`);
  }

  const keyEvents = readOptionalStringList(extra, 'keyEvents');
  if (keyEvents.length > 0) {
    bullets.push(`关键事件：${keyEvents.slice(0, 4).join('；')}`);
  }

  if (s.characterEndStates.length > 0) {
    const items = s.characterEndStates.slice(0, MAX_SECTION_ITEMS).map((entry) => {
      const label = entry.name?.trim() || entry.subjectId;
      const compact = formatCompactState(entry.state);
      return compact ? `${label}(${compact})` : label;
    });
    const suffix =
      s.characterEndStates.length > MAX_SECTION_ITEMS ? ` 等${s.characterEndStates.length}项` : '';
    bullets.push(`角色终态：${items.join('；')}${suffix}`);
  }

  if (s.relationshipChanges.length > 0) {
    const items = s.relationshipChanges.slice(0, MAX_SECTION_ITEMS).map((entry) => {
      const detail = entry.summary?.trim()
        ? truncateInline(entry.summary, MAX_ITEM_CHARS)
        : truncateInline(`${entry.subjectId}:${entry.path}`, MAX_ITEM_CHARS);
      return detail;
    });
    const suffix =
      s.relationshipChanges.length > MAX_SECTION_ITEMS
        ? ` 等${s.relationshipChanges.length}项`
        : '';
    bullets.push(`关系变化：${items.join('；')}${suffix}`);
  } else {
    const shifts = readOptionalStringList(extra, 'relationshipShifts');
    if (shifts.length > 0) {
      bullets.push(`关系变化：${shifts.slice(0, MAX_SECTION_ITEMS).join('；')}`);
    }
  }

  if (s.foreshadowChanges.length > 0) {
    const items = s.foreshadowChanges
      .slice(0, MAX_SECTION_ITEMS)
      .map((entry) =>
        truncateInline(
          `${entry.title}(${entry.stageChange.from}→${entry.stageChange.to}/${entry.beatKind})`,
          MAX_ITEM_CHARS,
        ),
      );
    const suffix =
      s.foreshadowChanges.length > MAX_SECTION_ITEMS ? ` 等${s.foreshadowChanges.length}项` : '';
    bullets.push(`伏笔变化：${items.join('；')}${suffix}`);
  }

  if (s.nextChapterPayoffs.length > 0) {
    const items = s.nextChapterPayoffs
      .slice(0, 4)
      .map((entry) =>
        truncateInline(
          entry.note?.trim() ? `${entry.title}（${entry.note.trim()}）` : entry.title,
          MAX_ITEM_CHARS,
        ),
      );
    const suffix = s.nextChapterPayoffs.length > 4 ? ` 等${s.nextChapterPayoffs.length}项` : '';
    bullets.push(`下章回收：${items.join('；')}${suffix}`);
  }

  if (s.newEntities.length > 0) {
    const items = s.newEntities
      .slice(0, 4)
      .map((entry) => `${entry.name?.trim() || entry.subjectId}(${entry.type})`);
    const suffix = s.newEntities.length > 4 ? ` 等${s.newEntities.length}项` : '';
    bullets.push(`新实体：${items.join('、')}${suffix}`);
  }

  if (s.openPromises.length > 0 && bullets.length < 4) {
    const items = s.openPromises
      .slice(0, 4)
      .map((entry) => truncateInline(`${entry.title}[${entry.stage}]`, MAX_ITEM_CHARS));
    const suffix = s.openPromises.length > 4 ? ` 等${s.openPromises.length}项` : '';
    bullets.push(`未决承诺：${items.join('；')}${suffix}`);
  }

  return bullets;
}

export function formatChapterSummaryLine(record: ChapterSummaryRecord): string {
  const s = record.summary;
  const idx = record.episodeIndex !== null ? ` [#${record.episodeIndex}]` : '';
  const flags = [
    record.truncated ? '已截断' : '',
    s.degradedNote !== undefined ? `⚠ ${s.degradedNote}` : '',
  ]
    .filter(Boolean)
    .join('，');
  const header =
    `- ${record.episodeId}${idx} — 终态 ${s.characterEndStates.length} · 休眠 ${s.oracleDormant.length}` +
    ` · 关系 ${s.relationshipChanges.length} · 伏笔 ${s.foreshadowChanges.length}` +
    ` · 新实体 ${s.newEntities.length} · 未决 ${s.openPromises.length}` +
    ` · 下章回收 ${s.nextChapterPayoffs.length}（≈${record.tokenEstimate} tokens${flags ? `；${flags}` : ''}）`;
  const synopsis = typeof s.synopsis === 'string' ? s.synopsis.trim() : '';
  if (synopsis) return `${header}\n  摘要：${synopsis}`;

  const bullets = formatStructuredFallbackBullets(record);
  if (bullets.length === 0) return header;

  const lines: string[] = [];
  let used = 0;
  for (const bullet of bullets) {
    const remaining = MAX_FALLBACK_SUMMARY_CHARS - used;
    if (remaining <= 16) break;
    const clipped = bullet.length > remaining ? truncateInline(bullet, remaining) : bullet;
    lines.push(`  - ${clipped}`);
    used += clipped.length + 5;
  }
  return lines.length > 0 ? `${header}\n${lines.join('\n')}` : header;
}
