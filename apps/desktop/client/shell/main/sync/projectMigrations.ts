import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { z } from 'zod';
import { projectDocumentSchema, type CreativeFieldKey } from '@closure/shared-contracts';
import { normalizePromiseProjectInput } from '@closure/shared-contracts/server';

export type ProjectDocument = z.infer<typeof projectDocumentSchema>;

export const FIELD_TO_KEY: Record<CreativeFieldKey, string> = {
  creative_brief: 'creative_brief',
  world_setting: 'world_setting',
  outline: 'outline_v2',
  episode_outlines: 'episode_outlines',
  growth_curve: 'growth_curve',
  pacing_curve: 'pacing_curve',
  emotion_curve: 'emotion_curve',
  asset_cards: 'asset_cards',
  relationship_graph: 'relationship_graph',
  promise_registry: 'promise_registry',
  info_release_map: 'info_release_map',
  scene_graph: 'scene_graph',
  arc_registry: 'arc_registry',
  creative_preferences: 'creative_preferences',
};

export const LEGACY_META_FILE = 'project.json';
const META_STRING_FIELDS = [
  'logline',
  'synopsis',
  'genre',
  'theme',
  'writing_style',
  'tone',
] as const;
const PYAML_TIMESTAMP_RE =
  /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?: ?(?:\+00:00|Z))?$/;

export class NarrativeDomainMigrationError extends Error {
  constructor(
    readonly reason: string,
    options?: ErrorOptions,
  ) {
    super(`narrative-domain-migration: ${reason}`, options);
  }
}

export function createEmptyProjectDocument(
  name: string,
  type: 'novel' | 'script' = 'novel',
  extraMeta: Record<string, string> = {},
): ProjectDocument {
  const now = new Date().toISOString();
  return projectDocumentSchema.parse({
    meta: {
      id: crypto.randomUUID(),
      name,
      type,
      version: 1,
      created_at: now,
      updated_at: now,
      ...extraMeta,
    },
    storyboard: {
      shots: [],
    },
  });
}

export function normalizeMetaTimestamp(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const m = PYAML_TIMESTAMP_RE.exec(value);
  if (!m) return value;
  const [, date, time, frac] = m;
  const ms = frac === undefined ? '' : frac.padEnd(3, '0').slice(0, 3);
  return `${date}T${time}${ms ? `.${ms}` : ''}Z`;
}

export function applyInMemoryProjectMigrations(parsed: any): any {
  if (!parsed.meta || typeof parsed.meta !== 'object' || Array.isArray(parsed.meta)) {
    parsed.meta = {};
  }

  if (!parsed.outline_v2 && parsed.outline) {
    const legacyOutline = parsed.outline;
    const acts = Array.isArray(legacyOutline.acts) ? legacyOutline.acts : [];
    const actSummaries = acts
      .map((act: any) => [act.title, act.summary].filter(Boolean).join('：'))
      .filter(Boolean);
    const turningPoints = acts
      .map((act: any) => act.turning_point ?? act.title)
      .filter((x: any): x is string => typeof x === 'string' && x.trim() !== '')
      .map((label: string) => ({ type: 'core-anchor', label }));

    if (!parsed.meta.logline && legacyOutline.logline) parsed.meta.logline = legacyOutline.logline;
    if (!parsed.meta.synopsis && (legacyOutline.synopsis || actSummaries.length > 0)) {
      parsed.meta.synopsis = legacyOutline.synopsis ?? actSummaries.join('\n');
    }
    if (!parsed.meta.theme && legacyOutline.theme) parsed.meta.theme = legacyOutline.theme;
    if (!parsed.meta.genre && legacyOutline.genre) parsed.meta.genre = legacyOutline.genre;

    parsed.outline_v2 = {
      central_conflict: legacyOutline.central_conflict,
      major_turning_points: turningPoints,
      ending_direction: legacyOutline.ending_direction,
      constraints: [],
    };
  }

  delete parsed.outline;
  delete parsed.detailed_outline;

  if (parsed.novel?.chapters && Array.isArray(parsed.novel.chapters)) {
    for (const ch of parsed.novel.chapters) {
      if (!ch.sections && ch.content_file) {
        ch.sections = [
          {
            id: `${ch.id}_s1`,
            sort_order: 0,
            content_file: ch.content_file,
            word_count: ch.word_count,
          },
        ];
        delete ch.content_file;
        delete ch.bridge_notes;
      }
      delete ch.act_id;
    }
  }

  if (parsed.script?.scenes && Array.isArray(parsed.script.scenes)) {
    for (const sc of parsed.script.scenes) {
      delete sc.act_id;
    }
  }

  if (parsed.assets?.characters && !parsed.asset_cards) {
    parsed.asset_cards = parsed.assets.characters.map((c: any, i: number) => ({
      id: c.id ?? `imported_char_${i}`,
      type: 'character',
      name: c.name,
      summary: [c.appearance, c.personality].filter(Boolean).join('；') || undefined,
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
      locked: false,
    }));
  }

  if (parsed.outline_v2) {
    if (!parsed.meta.logline && parsed.outline_v2.logline)
      parsed.meta.logline = parsed.outline_v2.logline;
    if (!parsed.meta.synopsis && parsed.outline_v2.synopsis)
      parsed.meta.synopsis = parsed.outline_v2.synopsis;
    if (!parsed.meta.theme && parsed.outline_v2.theme) parsed.meta.theme = parsed.outline_v2.theme;
    if (!parsed.meta.genre && parsed.outline_v2.genre) parsed.meta.genre = parsed.outline_v2.genre;
    delete parsed.outline_v2.title;
    delete parsed.outline_v2.logline;
    delete parsed.outline_v2.synopsis;
    delete parsed.outline_v2.theme;
    delete parsed.outline_v2.genre;
  }

  if (parsed.outline_v2?.acts) {
    delete parsed.outline_v2.acts;
  }

  if (parsed.outline_v2) {
    const ov = parsed.outline_v2 as Record<string, unknown>;
    if (typeof ov.growth_curve === 'string' && !ov.arc_design_notes) {
      ov.arc_design_notes = ov.growth_curve;
    }
    if (typeof ov.pacing_curve_text === 'string' && !ov.pacing_design_notes) {
      ov.pacing_design_notes = ov.pacing_curve_text;
    }
    delete ov.growth_curve;
    delete ov.pacing_curve_text;
  }

  if (Array.isArray(parsed.outline_v2?.major_turning_points)) {
    parsed.outline_v2!.major_turning_points = parsed.outline_v2!.major_turning_points.map(
      (tp: any) => (typeof tp === 'string' ? { type: 'core-anchor', label: tp } : tp),
    );
  }
  if (Array.isArray(parsed.scene_graph?.lines)) {
    for (const line of parsed.scene_graph!.lines) {
      if (typeof (line as any).visibility === 'string') {
        (line as any).visibility = { status: 'open' };
      }
    }
  }
  if (Array.isArray(parsed.scene_graph?.edges)) {
    parsed.scene_graph!.edges = parsed.scene_graph!.edges.filter(
      (e: any) => e?.type === 'CAUSAL' || e?.type === 'SUSPENSE',
    );
  }

  parsed = normalizePromiseProjectInput(parsed);

  if (parsed.meta && typeof parsed.meta === 'object') {
    const meta = parsed.meta as Record<string, unknown>;
    for (const key of ['created_at', 'updated_at'] as const) {
      meta[key] = normalizeMetaTimestamp(meta[key]);
    }
  }

  return parsed;
}

export function repairMetaDefaults(doc: Record<string, any>): void {
  const now = new Date().toISOString();
  if (!doc.meta || typeof doc.meta !== 'object') doc.meta = {};
  const m = doc.meta;
  if (typeof m.id !== 'string' || !m.id) m.id = crypto.randomUUID();
  if (typeof m.name !== 'string' || !m.name) m.name = 'Untitled';
  if (m.type !== 'script' && m.type !== 'novel') m.type = 'novel';
  if (typeof m.version !== 'number') m.version = 0;
  if (typeof m.created_at !== 'string') m.created_at = now;
  if (typeof m.updated_at !== 'string') m.updated_at = now;
  if (!doc.storyboard || typeof doc.storyboard !== 'object') doc.storyboard = { shots: [] };
  if (!Array.isArray(doc.storyboard.shots)) doc.storyboard.shots = [];
}

export function readLegacyMeta(projectPath: string): {
  name?: string;
  type?: 'novel' | 'script';
  extra: Record<string, string>;
} {
  const result: { name?: string; type?: 'novel' | 'script'; extra: Record<string, string> } = {
    extra: {},
  };
  try {
    const metaPath = path.join(projectPath, LEGACY_META_FILE);
    if (!existsSync(metaPath)) return result;
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
    if (typeof meta.name === 'string' && meta.name.trim()) result.name = meta.name;
    if (meta.type === 'script' || meta.type === 'novel') result.type = meta.type;
    for (const key of META_STRING_FIELDS) {
      const v = meta[key];
      if (typeof v === 'string' && v.trim()) result.extra[key] = v;
    }
    if (typeof meta.coverImage === 'string' && meta.coverImage.trim())
      result.extra.cover_image = meta.coverImage;
    if (typeof meta.projectId === 'string' && meta.projectId.trim())
      result.extra.project_id = meta.projectId;
  } catch {
    // 读不出/损坏的 project.json 当作不存在处理，用目录名兜底。
  }
  return result;
}

export function bootstrapProjectFromMeta(projectPath: string): ProjectDocument {
  const legacy = readLegacyMeta(projectPath);
  const name = legacy.name ?? path.basename(projectPath);
  const type = legacy.type ?? 'novel';
  return createEmptyProjectDocument(name, type, legacy.extra);
}
