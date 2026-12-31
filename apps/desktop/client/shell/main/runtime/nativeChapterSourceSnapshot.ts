import path from 'node:path';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { captureNativeSettingSources } from '@closure/storage-engine/db/settingMdConsumedSources';
import {
  OVERVIEW_META_KEYS,
  observeNativeChapterCreativeSource,
} from '@closure/shell-core/core/creativeFieldBaseline';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  nativeChapterSourceMutationSchema,
  readNativeChapterProjectDocumentWithSha,
  readNativeChapterWorldSource,
  type NativeChapterProjectDocumentRead,
  type NativeChapterSourceMutation,
  type NativeChapterSourceTarget,
} from './nativeChapterSourceReceipt';

export const CHAPTER_SOURCE_MUTATION_FIELDS = [
  'creative_brief',
  'world_setting',
  'outline',
  'episode_outlines',
  'growth_curve',
  'pacing_curve',
  'emotion_curve',
  'asset_cards',
  'relationship_graph',
  'promise_registry',
  'info_release_map',
  'scene_graph',
  'arc_registry',
  'creative_preferences',
] as const;

const hashFact = (value: unknown) => canonicalJsonHash(JSON.parse(JSON.stringify(value)));

function projectSourceFacts(doc: Record<string, unknown>) {
  const meta = doc.meta as { theme?: unknown } | undefined;
  const outline = doc.outline as { phases?: unknown } | undefined;
  const novel = doc.novel as { story_decisions?: unknown } | undefined;
  return {
    overviewSha256: hashFact(
      Object.fromEntries(
        OVERVIEW_META_KEYS.filter((k) => Object.hasOwn(doc.meta ?? {}, k)).map((k) => [
          k,
          (doc.meta as Record<string, unknown>)[k],
        ]),
      ),
    ),
    fields: Object.fromEntries(
      CHAPTER_SOURCE_MUTATION_FIELDS.map((field) => [
        field,
        observeNativeChapterCreativeSource(doc, field),
      ]),
    ),
    immutable: hashFact({
      theme: typeof meta?.theme === 'string' && meta.theme.length > 0 ? meta.theme : null,
      outlinePhases: Array.isArray(outline?.phases) ? outline.phases : null,
      foreshadowRegistry: doc.foreshadow_registry ?? null,
    }),
    decisionsSha256: hashFact(Array.isArray(novel?.story_decisions) ? novel.story_decisions : []),
  };
}

export interface ChapterSourceMutationSnapshot {
  readonly resolvedProjectDir: string;
  readonly projectId: string | undefined;
  readonly world: { valueSha256: string } | undefined;
  readonly doc: NativeChapterProjectDocumentRead;
  readonly settings: Map<string, ReturnType<typeof captureNativeSettingSources>[number]>;
}

/** Captures before-state of world, project.yaml, and settings/*.md for receipted derived writes. */
export function captureChapterSourceMutationSnapshot(
  projectDir: string,
): ChapterSourceMutationSnapshot {
  const resolvedProjectDir = path.resolve(projectDir);
  const projectId = getProject(resolvedProjectDir)?.projectId;
  return {
    resolvedProjectDir,
    projectId,
    world: projectId ? readNativeChapterWorldSource(projectId) : undefined,
    doc: readNativeChapterProjectDocumentWithSha(projectDir),
    settings: new Map(
      captureNativeSettingSources(projectDir).map((item) => [item.relativePath, item]),
    ),
  };
}

/** Computes exact before->after NativeChapterSourceMutation targets (never chapter-source). */
export function diffChapterSourceMutationSnapshot(
  projectDir: string,
  before: ChapterSourceMutationSnapshot,
): { mutation: NativeChapterSourceMutation | undefined; projectDocChanged: boolean } {
  const targets: NativeChapterSourceTarget[] = [];
  const afterProjectId = getProject(before.resolvedProjectDir)?.projectId;
  const afterWorld = afterProjectId ? readNativeChapterWorldSource(afterProjectId) : undefined;
  if (
    before.projectId &&
    afterProjectId === before.projectId &&
    before.world &&
    afterWorld &&
    hashFact(before.world) !== hashFact(afterWorld)
  ) {
    targets.push({
      kind: 'world-project',
      projectId: afterProjectId,
      before: before.world,
      after: afterWorld,
    });
  }

  const afterDoc = readNativeChapterProjectDocumentWithSha(projectDir);
  const beforeFacts = projectSourceFacts(before.doc.doc);
  const afterFacts = projectSourceFacts(afterDoc.doc);
  for (const field of CHAPTER_SOURCE_MUTATION_FIELDS) {
    if (hashFact(beforeFacts.fields[field]) !== hashFact(afterFacts.fields[field])) {
      targets.push({
        kind: 'creative-field',
        field,
        before: beforeFacts.fields[field],
        after: afterFacts.fields[field],
      });
    }
  }
  if (beforeFacts.decisionsSha256 !== afterFacts.decisionsSha256) {
    targets.push({
      kind: 'story-decisions',
      before: { decisionsSha256: beforeFacts.decisionsSha256 },
      after: { decisionsSha256: afterFacts.decisionsSha256 },
    });
  }
  if (
    beforeFacts.overviewSha256 !== afterFacts.overviewSha256 ||
    beforeFacts.immutable !== afterFacts.immutable
  ) {
    targets.push({
      kind: 'project-meta',
      before: {
        overviewSha256: beforeFacts.overviewSha256,
        immutable: beforeFacts.immutable,
      },
      after: {
        overviewSha256: afterFacts.overviewSha256,
        immutable: afterFacts.immutable,
      },
    });
  }
  const projectDocChanged = hashFact(before.doc.source) !== hashFact(afterDoc.source);
  if (projectDocChanged) {
    targets.push({
      kind: 'project-document',
      before: before.doc.source,
      after: afterDoc.source,
    });
  }

  const afterSettings = captureNativeSettingSources(projectDir);
  for (const afterSetting of afterSettings) {
    if (afterSetting.source.sha256 === null) continue;
    const prevSource = before.settings.get(afterSetting.relativePath)?.source ?? {
      sha256: null,
      fingerprint: null,
    };
    if (hashFact(prevSource) !== hashFact(afterSetting.source)) {
      targets.push({
        kind: 'setting-file',
        settingId: afterSetting.settingId,
        relativePath: afterSetting.relativePath,
        before: prevSource,
        after: afterSetting.source,
      });
    }
  }

  return {
    mutation:
      targets.length > 0
        ? nativeChapterSourceMutationSchema.parse({ version: 1, targets })
        : undefined,
    projectDocChanged,
  };
}
