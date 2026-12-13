import path from 'node:path';
import {
  publishWorldGenerationRequestSchema,
  writeWorldStateRequestSchema,
  recordArcAuditRequestSchema,
  type WorkbenchTarget,
} from '@closure/shared-contracts';
import { resolveSettingMdTarget, slugifySettingDoc } from './toolHandlers/settingMdHandlers';

const FIELDS: Readonly<Record<string, string>> = {
  outline_update: 'outline',
  overview_update: 'overview',
  scene_graph_update: 'scene_graph',
  info_release_map_update: 'info_release_map',
  emotion_curve_update: 'emotion_curve',
  promise_ledger_update: 'promise_registry',
  arc_ledger_update: 'arc_registry',
  growth_curve_update: 'growth_curve',
  pacing_curve_update: 'pacing_curve',
  episode_outlines_update: 'episode_outlines',
  creative_brief_update: 'creative_brief',
  creative_preferences_update: 'creative_preferences',
  asset_cards_update: 'asset_cards',
  story_decisions_update: 'story_decisions',
  relationship_graph_update: 'relationship_graph',
  relationship_graph_apply: 'relationship_graph',
};
/** An unaddressed mutation refuses instead of receiving a wildcard target. */
export function workbenchEffectTargets(
  toolId: string,
  params: Record<string, unknown>,
  projectDir?: string,
): WorkbenchTarget[] {
  if (toolId === 'genre_contract_update') {
    const targets: WorkbenchTarget[] = [];
    if (params.genre_tags !== undefined || params.commitments !== undefined)
      targets.push({ domain: 'field', id: 'creative_brief' });
    if (params.world_constitution !== undefined || params.world_guardrails !== undefined)
      targets.push({ domain: 'field', id: 'world_setting' });
    if (!targets.length) throw new Error('workbench-effect-target-required');
    return targets;
  }
  if (toolId === 'record_arc_audit') {
    const audit = recordArcAuditRequestSchema.parse(params);
    return [{ domain: 'derived', id: audit.result.arcRef }];
  }
  if (toolId === 'atlas_edit' || toolId === 'atlas_operation' || toolId === 'atlas_sync_apply')
    return [{ domain: 'file', id: 'maps/atlas.json' }];
  if (toolId === 'memory_update') return [{ domain: 'file', id: 'story-memory.yaml' }];
  if (toolId === 'dismiss_stale_fields') {
    if (
      !Array.isArray(params.fields) ||
      !params.fields.length ||
      params.fields.some((value) => typeof value !== 'string')
    )
      throw new Error('workbench-effect-target-required');
    return params.fields.map((id) => ({ domain: 'field', id: id as string }));
  }
  if (FIELDS[toolId]) return [{ domain: 'field', id: FIELDS[toolId] }];
  const string = (value: unknown): string =>
    typeof value === 'string' && value.trim()
      ? value
      : (() => {
          throw new Error('workbench-effect-target-required');
        })();
  if (toolId === 'write_file')
    return [{ domain: 'file', id: string(params.filePath).replace(/\\/g, '/') }];
  if (toolId === 'chapter_write') {
    const rawChapterId = string(params.chapterId);
    const trimmedChapterId = rawChapterId.trim();
    const normalizedChapterId = trimmedChapterId.replace(/\.md$/i, '');
    if (
      !normalizedChapterId ||
      normalizedChapterId === '.' ||
      /[\\/]|\.\.|[:\x00-\x1f\x7f]|[. ]$/.test(rawChapterId) ||
      /[\\/]|\.\.|[:\x00-\x1f\x7f]|[. ]$/.test(normalizedChapterId)
    ) {
      throw new Error('workbench-effect-chapter-id-invalid');
    }
    return [{ domain: 'chapter', id: trimmedChapterId }];
  }
  if (toolId === 'rewrite_passage') {
    if (
      params.chapterId === undefined &&
      typeof params.filePath === 'string' &&
      params.filePath.trim()
    ) {
      return [{ domain: 'file', id: params.filePath.trim().replace(/\\/g, '/') }];
    }
    return [{ domain: 'chapter', id: string(params.chapterId) }];
  }
  if (toolId === 'setting_md_update') {
    if (!projectDir) throw new Error('workbench-setting-qualified-project-required');
    return [{ domain: 'setting', id: resolveSettingMdTarget(projectDir, params) }];
  }
  if (toolId === 'author_profile_update') return [{ domain: 'profile', id: 'author' }];
  // Agent tool path strictly forbids cross-mode (all_ages <-> r18) switches (human-only via `writing-rules:save`),
  // so `configure_writing_style_and_rules` only writes `settings/writing-rules.json` and never mutates `project.yaml`.
  if (toolId === 'configure_writing_style_and_rules')
    return [{ domain: 'file', id: 'settings/writing-rules.json' }];
  if (toolId === 'card_schema_update')
    return [{ domain: 'file', id: '.closure/setting/card-schema.yaml' }];
  if (toolId === 'run_audit_rescue') return [{ domain: 'chapter', id: string(params.chapterId) }];
  if (toolId === 'sync_chapter_state') {
    const chapterId =
      typeof params.chapterId === 'string' && params.chapterId.trim()
        ? params.chapterId.trim()
        : undefined;
    if (chapterId) return [{ domain: 'chapter', id: chapterId }];
    const episodeId =
      typeof params.episodeId === 'string' && params.episodeId.trim()
        ? params.episodeId.trim()
        : undefined;
    if (episodeId) return [{ domain: 'derived', id: episodeId }];
    return [{ domain: 'derived', id: 'stale-chapters' }];
  }
  if (toolId === 'git_commit' || toolId === 'git_create_checkpoint')
    return [{ domain: 'git', id: 'project' }];
  if (toolId === 'world_table_define') {
    const schemaObj =
      params.schema && typeof params.schema === 'object'
        ? (params.schema as Record<string, unknown>)
        : undefined;
    const defObj =
      params.tableDef && typeof params.tableDef === 'object'
        ? (params.tableDef as Record<string, unknown>)
        : undefined;
    const tableId = string(schemaObj?.tableId ?? defObj?.tableId ?? params.tableId).trim();
    return [{ domain: 'derived', id: `world-table:${tableId}` }];
  }
  if (toolId === 'world_table_mutate')
    return [{ domain: 'derived', id: `world-table:${string(params.tableId).trim()}` }];
  if (toolId === 'safe_entity_rename') {
    if (params.action === 'undo')
      return [{ domain: 'derived', id: `entity-rename-undo:${string(params.patchId).trim()}` }];
    return [{ domain: 'derived', id: `entity-rename:${string(params.entityId).trim()}` }];
  }
  if (toolId === 'draw_variants') {
    const chapterId =
      typeof params.chapterId === 'string' && params.chapterId.trim()
        ? params.chapterId.trim().replace(/\.md$/i, '')
        : undefined;
    if (chapterId) return [{ domain: 'chapter', id: chapterId }];
    if (params.action === 'commit')
      return [{ domain: 'derived', id: `draw-variants:${string(params.drawSessionId).trim()}` }];
    return [{ domain: 'derived', id: 'draw-variants:session' }];
  }
  if (toolId === 'save_craft_doc') {
    const raw =
      typeof params.filename === 'string' && params.filename.trim()
        ? params.filename.trim()
        : string(params.title).trim();
    const slug =
      raw
        .replace(/\.md$/i, '')
        .replace(/[^\w\u4e00-\u9fff-]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 80) || 'untitled';
    return [{ domain: 'profile', id: `craft-kb:${slug}` }];
  }
  if (toolId === 'build_world_snapshot') {
    const projection =
      typeof params.projection === 'string' && params.projection.trim()
        ? params.projection.trim()
        : 'state';
    return [{ domain: 'derived', id: `world-snapshot:${projection}` }];
  }
  if (toolId === 'media_transcribe') {
    const ref = String(params.materialId ?? params.filePath ?? 'source').trim() || 'source';
    return [{ domain: 'derived', id: `media-asr:${ref}` }];
  }
  if (toolId === 'video_fetch_evidence' || toolId === 'promote_research_cache')
    return [{ domain: 'file', id: 'materials' }];
  if (toolId === 'generate_image' || toolId === 'edit_image')
    return [{ domain: 'derived', id: toolId }];
  if (toolId === 'studio_prompt_edit')
    return [{ domain: 'derived', id: 'visual-studio:live-draft' }];
  if (
    [
      'materialize_chapter_summary',
      'record_episode_mentions',
      'degrade_episode_mentions',
      'feedback_ledger_write',
    ].includes(toolId)
  ) {
    return [{ domain: 'derived', id: string(params.episodeId ?? params.episode_id).trim() }];
  }
  if (toolId === 'story_sync_apply') {
    const fieldTargets = Array.isArray(params.patches)
      ? params.patches.map((patch) => ({
          domain: 'field' as const,
          id: string(
            patch && typeof patch === 'object'
              ? (patch as Record<string, unknown>).field
              : undefined,
          ),
        }))
      : [];
    const settingTargets = Array.isArray(params.settingMdPatches)
      ? params.settingMdPatches.map((patch) => ({
          domain: 'setting' as const,
          id: string(
            patch && typeof patch === 'object'
              ? (patch as Record<string, unknown>).settingId
              : undefined,
          ),
        }))
      : [];
    const targets = [...fieldTargets, ...settingTargets];
    if (!targets.length) throw new Error('workbench-effect-target-required');
    return targets;
  }
  if (toolId === 'deep_inquiry_start') {
    const rawRef =
      typeof params.asOfEpisodeId === 'string' && params.asOfEpisodeId.trim()
        ? params.asOfEpisodeId.trim()
        : typeof params.title === 'string' && params.title.trim()
          ? slugifySettingDoc(params.title.trim()).slice(0, 64)
          : 'new';
    return [{ domain: 'derived', id: `deep-inquiry:start:${rawRef || 'new'}` }];
  }
  if (toolId === 'record_author_opinion') {
    return [{ domain: 'derived', id: 'hindsight:author-opinions' }];
  }
  if (toolId === 'screenwriting_blueprint_commit') {
    const targets: WorkbenchTarget[] = [];
    const seen = new Set<string>();
    const pushTarget = (target: WorkbenchTarget) => {
      const key = `${target.domain}:${target.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        targets.push(target);
      }
    };
    const conception =
      params.conception &&
      typeof params.conception === 'object' &&
      !Array.isArray(params.conception)
        ? (params.conception as Record<string, unknown>)
        : undefined;
    if (conception) {
      if (
        conception.creativePhilosophy !== undefined ||
        conception.coreSellingPoint !== undefined ||
        conception.tone !== undefined ||
        conception.taboos !== undefined
      ) {
        pushTarget({ domain: 'field', id: 'creative_brief' });
      }
      if (conception.pinnedCraftGuideIds !== undefined) {
        pushTarget({ domain: 'field', id: 'creative_preferences' });
      }
      if (conception.proseScaleCalibration !== undefined) {
        pushTarget({ domain: 'file', id: 'settings/writing-rules.json' });
      }
    }
    if (Array.isArray(params.characterBones) && params.characterBones.length > 0) {
      pushTarget({ domain: 'field', id: 'asset_cards' });
      pushTarget({ domain: 'field', id: 'growth_curve' });
    }
    const boxScript =
      params.boxScript && typeof params.boxScript === 'object' && !Array.isArray(params.boxScript)
        ? (params.boxScript as Record<string, unknown>)
        : undefined;
    if (boxScript) {
      if (boxScript.budget !== undefined) pushTarget({ domain: 'field', id: 'outline' });
      if (Array.isArray(boxScript.episodeUpdates) && boxScript.episodeUpdates.length > 0) {
        pushTarget({ domain: 'field', id: 'episode_outlines' });
      }
    }
    if (Array.isArray(params.scenes) && params.scenes.length > 0) {
      pushTarget({ domain: 'field', id: 'scene_graph' });
      pushTarget({ domain: 'field', id: 'episode_outlines' });
      pushTarget({ domain: 'field', id: 'info_release_map' });
    }
    if (params.decision !== undefined) {
      pushTarget({ domain: 'field', id: 'story_decisions' });
    }
    if (Array.isArray(params.craftPreferences) && params.craftPreferences.length > 0) {
      pushTarget({ domain: 'derived', id: 'hindsight:author-opinions' });
    }
    if (targets.length === 0) {
      pushTarget({ domain: 'field', id: 'scene_graph' });
    }
    return targets;
  }
  if (toolId === 'deep_inquiry_apply') {
    const runId = string(params.runId).trim();
    const targets: WorkbenchTarget[] = [];
    const seen = new Set<string>();
    const pushTarget = (target: WorkbenchTarget) => {
      const key = `${target.domain}:${target.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        targets.push(target);
      }
    };
    pushTarget({ domain: 'derived', id: `deep-inquiry:${runId}` });
    if (
      params.domainOverrides &&
      typeof params.domainOverrides === 'object' &&
      !Array.isArray(params.domainOverrides)
    ) {
      const ov = params.domainOverrides as Record<string, unknown>;
      if (ov.outline_v2 !== undefined) pushTarget({ domain: 'field', id: 'outline' });
      if (Array.isArray(ov.episode_outlines) && ov.episode_outlines.length > 0)
        pushTarget({ domain: 'field', id: 'episode_outlines' });
      if (ov.scene_graph !== undefined) pushTarget({ domain: 'field', id: 'scene_graph' });
      if (ov.asset_cards !== undefined) {
        pushTarget({ domain: 'field', id: 'asset_cards' });
        const ac = ov.asset_cards as Record<string, unknown>;
        if (
          ac &&
          typeof ac === 'object' &&
          (ac.relationshipGraphActions !== undefined || ac.relationship_graph !== undefined)
        ) {
          pushTarget({ domain: 'field', id: 'relationship_graph' });
        }
      }
      if (ov.promise_registry !== undefined)
        pushTarget({ domain: 'field', id: 'promise_registry' });
      if (ov.story_decisions !== undefined) pushTarget({ domain: 'field', id: 'story_decisions' });
      if (ov.chapterBrief !== undefined) pushTarget({ domain: 'field', id: 'creative_brief' });
      if (ov.world_setting !== undefined) pushTarget({ domain: 'field', id: 'world_setting' });
      if (ov.overview !== undefined) pushTarget({ domain: 'field', id: 'overview' });
      if (Array.isArray(ov.setting_md)) {
        for (const rawItem of ov.setting_md) {
          if (!rawItem || typeof rawItem !== 'object') continue;
          const item = rawItem as Record<string, unknown>;
          const rawRef =
            typeof item.settingId === 'string' && item.settingId.trim()
              ? item.settingId.trim()
              : typeof item.filePath === 'string' && item.filePath.trim()
                ? path.basename(item.filePath.trim(), '.md')
                : typeof item.title === 'string' && item.title.trim()
                  ? item.title.trim()
                  : '';
          if (rawRef) pushTarget({ domain: 'setting', id: slugifySettingDoc(rawRef) });
        }
      }
    }
    return targets;
  }
  if (toolId === 'deep_inquiry_merge' || toolId === 'deep_inquiry_discard_branch') {
    const runId = string(params.runId).trim();
    return [
      { domain: 'derived', id: `deep-inquiry:${runId}` },
      { domain: 'git', id: 'project' },
    ];
  }
  if (toolId === 'write_world_events') {
    const generation = publishWorldGenerationRequestSchema.safeParse(params);
    if (generation.success)
      return [{ domain: 'derived', id: generation.data.generation.episodeId }];
    const slice = writeWorldStateRequestSchema.safeParse(params);
    if (slice.success && slice.data.slice.episodeId)
      return [{ domain: 'derived', id: slice.data.slice.episodeId }];
    throw new Error('workbench-world-qualified-episode-required');
  }
  if (toolId === 'amend_world_state') {
    const slice = writeWorldStateRequestSchema.safeParse(params);
    if (slice.success)
      return [
        { domain: 'derived', id: slice.data.slice.episodeId ?? `amendment:${slice.data.slice.id}` },
      ];
    throw new Error('workbench-effect-target-required');
  }
  // Existing source and derived writes stay on their episode-qualified native effect path.
  const episode = params.episodeId ?? params.episode_id;
  if (episode !== undefined) return [{ domain: 'derived', id: string(episode) }];
  throw new Error('workbench-effect-target-unregistered');
}

// Typed source writers retain their own occurrence/source/receipt gates. Generic
// file effects cannot bypass those protocols with a broad project file target.
export function assertWorkbenchSourceEffectSupported(
  toolId: string,
  params: Record<string, unknown>,
  projectDir: string,
): void {
  if (toolId === 'chapter_write') {
    const raw = typeof params.chapterId === 'string' ? params.chapterId : '';
    const normalized = raw.trim().replace(/\.md$/i, '');
    if (
      !normalized ||
      normalized === '.' ||
      /[\\/]|\.\.|[:\x00-\x1f\x7f]|[. ]$/.test(raw) ||
      /[\\/]|\.\.|[:\x00-\x1f\x7f]|[. ]$/.test(normalized)
    ) {
      throw new Error(
        'workbench-source-effect-adapter-unavailable:chapter_write-invalid-chapter-id',
      );
    }
    return;
  }
  if (toolId !== 'write_file' || typeof params.filePath !== 'string') return;
  const relative = path
    .relative(path.resolve(projectDir), path.resolve(projectDir, params.filePath))
    .replace(/\\/g, '/')
    .toLowerCase();
  // Source files use their typed producer-qualified tools; generic file writes
  // still support ordinary exact-scope project notes outside these source paths.
  if (
    /^(?:chapters|settings)(?:\/|$)/.test(relative) ||
    ['project.yaml', 'project.yml'].includes(relative)
  ) {
    throw new Error('workbench-source-effect-adapter-unavailable:write_file-source-path');
  }
}
