import path from 'node:path';
import {
  acceptChapterCandidateCore,
  applyDecisionActions,
  assertScenePlanStateUnchanged,
  markStaleFields,
  projectDocumentSchema,
  requireProjectDocumentLenient,
  storyDecisionActionSchema,
  type CardSchemaSpec,
  type ChapterIntegrationProject,
  type CreativeFieldKey,
  type DomainMutationActor,
  type ProjectFieldPatch,
  type StoryDecision,
} from '@closure/shared-contracts';
import { readCardSchemaOptionalSync } from '@closure/storage-engine/db/cardSchemaReader';
import { snapshotToLocalHistory } from '@closure/storage-engine/fs/localHistory';
import {
  assertChapterWritableOnTrack,
  commitChapterDiskWriteSync,
  emitChapterDiskWrittenEffects,
  registerSelfWriteBestEffort,
  registerSelfWriteSyncBestEffort,
} from '../fs/chapterCommitKernel';
import { prepareAuthorDomainField } from '@closure/storage-engine/sync/authorDomainField';
import {
  loadProjectReadonly,
  prepareProjectSave,
  saveProject,
} from '@closure/storage-engine/sync/localProjectRepository';
import { FIELD_TO_KEY, type ProjectDocument } from '@closure/storage-engine/sync/projectMigrations';

export type FieldSkip = { field: string; reason: string };

export interface PreparedFieldPatches {
  readonly skipped: FieldSkip[];
  commit(): { applied: ProjectDocument; skipped: FieldSkip[] };
}

interface CommittedChapterCandidate {
  chapterId: string;
  relativePath: string;
  absPath: string;
  writtenContent: string;
}

interface ApplyFieldPatchInternalOptions {
  collectCommittedChapters?: CommittedChapterCandidate[];
  skipChapterTrackCheck?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertSceneGraphPatchesPlanUnchanged(
  project: ProjectDocument,
  fieldPatch: ProjectFieldPatch,
): void {
  let graphProjection: unknown = project.scene_graph;
  let graphVersion = project.field_metadata?.scene_graph?.version;
  for (const patch of fieldPatch.patches) {
    if (patch.field !== 'scene_graph' || project.field_metadata?.scene_graph?.locked) continue;
    if (
      typeof graphVersion === 'number' &&
      typeof patch.fieldVersion === 'number' &&
      patch.fieldVersion < graphVersion
    )
      continue;
    const projected =
      patch.action === 'delete'
        ? undefined
        : patch.action === 'merge' && Array.isArray(graphProjection) && Array.isArray(patch.data)
          ? [...graphProjection, ...patch.data]
          : patch.action === 'merge' && isPlainObject(graphProjection) && isPlainObject(patch.data)
            ? { ...graphProjection, ...patch.data }
            : patch.data;
    assertScenePlanStateUnchanged(graphProjection, projected);
    graphProjection = projected;
    graphVersion = patch.fieldVersion;
  }
}

function applyNonChapterPatchesInMemory(
  next: Record<string, any>,
  patches: ProjectFieldPatch['patches'],
  options: { readonly projectPath: string; readonly defaultActor: DomainMutationActor },
): {
  skipped: FieldSkip[];
  appliedCreativeFields: CreativeFieldKey[];
  storyDecisionErrors: string[];
} {
  const storyDecisionErrors: string[] = [];
  const skipped: FieldSkip[] = [];
  const appliedCreativeFields: CreativeFieldKey[] = [];
  let cachedCardSchema: CardSchemaSpec | null | undefined;
  const resolveCardSchema = (): CardSchemaSpec | null => {
    if (cachedCardSchema !== undefined) return cachedCardSchema;
    try {
      cachedCardSchema = readCardSchemaOptionalSync(options.projectPath);
    } catch {
      cachedCardSchema = null;
    }
    return cachedCardSchema;
  };

  for (const patch of patches) {
    if ((patch.field as string) === 'overview' || (patch.field as string) === 'chapter_candidate')
      continue;

    if ((patch.field as string) === 'story_decisions') {
      const data = patch.data as { actions?: unknown; force?: unknown } | undefined;
      if (Array.isArray(data?.actions) && data.actions.length > 0) {
        const parsedActions = storyDecisionActionSchema.array().safeParse(data.actions);
        if (!parsedActions.success) {
          storyDecisionErrors.push(
            `story_decisions actions schema 校验失败: ${parsedActions.error.message}`,
          );
        } else {
          const novelRef = (next as Record<string, any>).novel;
          const current = (novelRef?.story_decisions ?? []) as StoryDecision[];
          const result = applyDecisionActions(current, parsedActions.data, {
            nowISO: new Date().toISOString(),
            force: data?.force === true,
          });
          if (!result.ok) {
            storyDecisionErrors.push(result.error);
          } else {
            const novel = novelRef ?? { chapters: [] };
            novel.story_decisions = result.next;
            (next as Record<string, any>).novel = novel;
          }
        }
      }
      continue;
    }

    const docKey = FIELD_TO_KEY[patch.field as CreativeFieldKey];
    if (!docKey) continue;

    if (next.field_metadata?.[patch.field as CreativeFieldKey]?.locked) {
      skipped.push({ field: String(patch.field), reason: 'locked' });
      continue;
    }

    const currentVersion = next.field_metadata?.[patch.field as CreativeFieldKey]?.version;
    if (
      typeof currentVersion === 'number' &&
      typeof patch.fieldVersion === 'number' &&
      patch.fieldVersion < currentVersion
    ) {
      continue;
    }

    const domainBefore = {
      asset_cards: next.asset_cards,
      relationship_graph: next.relationship_graph,
      episode_outlines: next.episode_outlines,
      field_metadata: next.field_metadata,
    };
    switch (patch.action) {
      case 'set':
        next[docKey] = patch.data;
        break;
      case 'merge':
        if (Array.isArray(next[docKey]) && Array.isArray(patch.data)) {
          next[docKey] = [...next[docKey], ...patch.data];
        } else if (isPlainObject(next[docKey]) && isPlainObject(patch.data)) {
          next[docKey] = { ...next[docKey], ...patch.data };
        } else {
          next[docKey] = patch.data;
        }
        break;
      case 'delete':
        delete next[docKey];
        break;
    }

    if (
      patch.field === 'asset_cards' ||
      patch.field === 'relationship_graph' ||
      patch.field === 'episode_outlines'
    ) {
      const actor: DomainMutationActor =
        patch.generatedBy === 'story_sync' ? 'story_sync' : options.defaultActor;
      const normalized = prepareAuthorDomainField(domainBefore, patch.field, next[docKey], {
        actor,
        ...(patch.field === 'asset_cards' ? { cardSchema: resolveCardSchema() } : {}),
      });
      if (normalized === undefined) delete next[docKey];
      else next[docKey] = normalized;
    }

    if (!next.field_metadata) next.field_metadata = {};
    next.field_metadata[patch.field as CreativeFieldKey] = {
      version: patch.fieldVersion,
      source: 'agent',
      locked: next.field_metadata[patch.field as CreativeFieldKey]?.locked ?? false,
      dependsOn: next.field_metadata[patch.field as CreativeFieldKey]?.dependsOn ?? [],
      stale: false,
    };
    appliedCreativeFields.push(patch.field as CreativeFieldKey);
  }

  return { skipped, appliedCreativeFields, storyDecisionErrors };
}

function finalizePatchedDocumentMetadata(
  next: Record<string, any>,
  appliedCreativeFields: readonly CreativeFieldKey[],
): void {
  if (appliedCreativeFields.length) {
    for (const meta of Object.values(next.field_metadata ?? {}) as {
      diagnosticBasis?: unknown;
    }[]) {
      delete meta.diagnosticBasis;
    }
  }
  const appliedSet = new Set(appliedCreativeFields);
  for (const appliedField of appliedCreativeFields) {
    const staleFields = markStaleFields([], appliedField);
    for (const sf of staleFields) {
      if (appliedSet.has(sf)) continue;
      if (!next.field_metadata) next.field_metadata = {};
      if (!next.field_metadata[sf]) {
        next.field_metadata[sf] = {
          version: 0,
          source: 'agent',
          locked: false,
          dependsOn: [],
          stale: true,
        };
      } else {
        next.field_metadata[sf].stale = true;
      }
    }
  }
  next.meta.version += 1;
  next.meta.updated_at = new Date().toISOString();
}

/**
 * Pure two-phase field-patch preparation (zero disk writes until `.commit()`).
 * Mirrors `prepareOnFieldEdited` so callers can mark native effect started immediately before `.commit()`.
 */
export function prepareFieldPatchesWithSkipped(
  projectPath: string,
  fieldPatch: ProjectFieldPatch,
  options?: { readonly failOnSkipped?: (skipped: FieldSkip[]) => Error },
): PreparedFieldPatches {
  if (fieldPatch.patches.some((p) => (p.field as string) === 'chapter_candidate')) {
    throw new Error('prepare-field-patches-chapter-candidate-unsupported');
  }
  const project = loadProjectReadonly(projectPath);
  if (!project) {
    throw new Error(`Project not found at ${projectPath}`);
  }
  assertSceneGraphPatchesPlanUnchanged(project, fieldPatch);

  const next = structuredClone(project) as Record<string, any>;
  const defaultActor: DomainMutationActor = fieldPatch.runId?.startsWith('story-sync')
    ? 'story_sync'
    : 'agent_tool';
  const { skipped, appliedCreativeFields, storyDecisionErrors } = applyNonChapterPatchesInMemory(
    next,
    fieldPatch.patches,
    { projectPath, defaultActor },
  );
  if (storyDecisionErrors.length > 0) {
    throw new Error(storyDecisionErrors.join('; '));
  }
  if (skipped.length > 0 && options?.failOnSkipped) {
    throw options.failOnSkipped(skipped);
  }
  finalizePatchedDocumentMetadata(next, appliedCreativeFields);
  const checked = projectDocumentSchema.safeParse(next);
  if (!checked.success) throw checked.error;
  const validated = checked.data;
  const preparedSave = prepareProjectSave(projectPath, validated);
  return Object.freeze({
    skipped,
    commit() {
      preparedSave.commit();
      return { applied: validated, skipped };
    },
  });
}

export function applyFieldPatchesWithSkipped(
  projectPath: string,
  fieldPatch: ProjectFieldPatch,
  options?: ApplyFieldPatchInternalOptions,
): { applied: ProjectDocument; skipped: FieldSkip[] } {
  if (!fieldPatch.patches.some((p) => (p.field as string) === 'chapter_candidate')) {
    return prepareFieldPatchesWithSkipped(projectPath, fieldPatch).commit();
  }
  const project = loadProjectReadonly(projectPath);
  if (!project) {
    throw new Error(`Project not found at ${projectPath}`);
  }

  assertSceneGraphPatchesPlanUnchanged(project, fieldPatch);

  const next = structuredClone(project) as Record<string, any>;
  const chapterCandidateErrors: string[] = [];
  const committedChapters: CommittedChapterCandidate[] = [];

  for (const patch of fieldPatch.patches) {
    if ((patch.field as string) !== 'chapter_candidate') continue;
    const data = patch.data as any;
    if (data?.chapterId && data?.candidate) {
      const nowISO = new Date().toISOString();
      const result = acceptChapterCandidateCore({
        project: next as unknown as ChapterIntegrationProject,
        chapterId: data.chapterId,
        runId: data.runId ?? fieldPatch.runId,
        candidate: data.candidate,
        nowISO,
        storyDecisions: data.storyDecisions,
      });
      if (result) {
        const mdPath = path.join(projectPath, result.mdPath);
        const written = commitChapterDiskWriteSync({
          projectPath,
          chapterId: data.chapterId,
          relativePath: result.mdPath,
          absPath: mdPath,
          incomingContent: result.mdContent,
          projectDoc: next,
          checkInlineAdultContent: true,
          swipePostSource: 'revised',
          skipTrackCheck: options?.skipChapterTrackCheck,
          snapshotToLocalHistoryFn: snapshotToLocalHistory,
        });
        committedChapters.push({
          chapterId: data.chapterId,
          relativePath: written.relativePath,
          absPath: written.absPath,
          writtenContent: written.writtenContent,
        });
        (next as Record<string, any>).novel = (result.updatedProject as any).novel;
      } else {
        chapterCandidateErrors.push(
          `Chapter ${data.chapterId} not found or has no sections in project at ${projectPath}`,
        );
      }
    }
  }

  const defaultActor: DomainMutationActor = fieldPatch.runId?.startsWith('story-sync')
    ? 'story_sync'
    : 'agent_tool';
  const { skipped, appliedCreativeFields, storyDecisionErrors } = applyNonChapterPatchesInMemory(
    next,
    fieldPatch.patches,
    { projectPath, defaultActor },
  );
  finalizePatchedDocumentMetadata(next, appliedCreativeFields);
  const validated = requireProjectDocumentLenient(next, 'applyFieldPatchesWithSkipped');
  if (committedChapters.length > 0 && !options?.collectCommittedChapters) {
    registerSelfWriteSyncBestEffort(path.join(projectPath, 'project.yaml'));
  }
  saveProject(projectPath, validated);

  if (committedChapters.length > 0) {
    if (options?.collectCommittedChapters) {
      options.collectCommittedChapters.push(...committedChapters);
    } else {
      const yamlPath = path.join(projectPath, 'project.yaml');
      void Promise.all(
        committedChapters.map((c) =>
          emitChapterDiskWrittenEffects({
            projectPath,
            chapterId: c.chapterId,
            relativePath: c.relativePath,
            absPath: c.absPath,
            writtenContent: c.writtenContent,
            mode: 'chain_accept',
            syncProjectMeta: false,
            registerSelfWritePaths: [c.absPath, yamlPath],
            reason: `field_patch_chapter_candidate:${c.chapterId}`,
          }),
        ),
      );
    }
  }

  if (chapterCandidateErrors.length > 0) {
    throw new Error(chapterCandidateErrors.join('; '));
  }
  if (storyDecisionErrors.length > 0) {
    throw new Error(storyDecisionErrors.join('; '));
  }

  return { applied: validated, skipped };
}

/** Async patch applier ensuring authoritative dual-track check, self-write guard, and awaited post-write effects for chapter candidates. */
export async function applyFieldPatchesWithSkippedAsync(
  projectPath: string,
  fieldPatch: ProjectFieldPatch,
  options?: { readContext?: unknown },
): Promise<{ applied: ProjectDocument; skipped: FieldSkip[] }> {
  const chapterPatches = fieldPatch.patches.filter(
    (p) => (p.field as string) === 'chapter_candidate',
  );
  if (chapterPatches.length > 0) {
    const project = loadProjectReadonly(projectPath);
    if (project) {
      const chapters = Array.isArray((project as any).novel?.chapters)
        ? ((project as any).novel.chapters as Array<Record<string, any>>)
        : [];
      const selfWritePaths: string[] = [path.join(projectPath, 'project.yaml')];
      for (const patch of chapterPatches) {
        const data = patch.data as any;
        if (!data?.chapterId || !data?.candidate) continue;
        const ch = chapters.find((c) => c?.id === data.chapterId);
        const relPath =
          typeof ch?.sections?.[0]?.content_file === 'string' && ch.sections[0].content_file.trim()
            ? ch.sections[0].content_file.trim()
            : `chapters/${data.chapterId}.md`;
        const absPath = path.join(projectPath, relPath);
        await assertChapterWritableOnTrack({
          projectPath,
          chapterId: data.chapterId,
          relativePath: relPath,
          absPath,
          incomingContent: typeof data.candidate.content === 'string' ? data.candidate.content : '',
          readContext: options?.readContext,
          checkInlineAdultContent: true,
        });
        selfWritePaths.push(absPath);
      }
      await registerSelfWriteBestEffort(selfWritePaths);
    }
  }

  const committed: CommittedChapterCandidate[] = [];
  try {
    return applyFieldPatchesWithSkipped(projectPath, fieldPatch, {
      collectCommittedChapters: committed,
      skipChapterTrackCheck: chapterPatches.length > 0,
    });
  } finally {
    for (const c of committed) {
      await emitChapterDiskWrittenEffects({
        projectPath,
        chapterId: c.chapterId,
        relativePath: c.relativePath,
        absPath: c.absPath,
        writtenContent: c.writtenContent,
        mode: 'chain_accept',
        syncProjectMeta: false,
        reason: `field_patch_chapter_candidate:${c.chapterId}`,
      });
    }
  }
}

export function applyFieldPatches(
  projectPath: string,
  fieldPatch: ProjectFieldPatch,
): ProjectDocument {
  return applyFieldPatchesWithSkipped(projectPath, fieldPatch).applied;
}
