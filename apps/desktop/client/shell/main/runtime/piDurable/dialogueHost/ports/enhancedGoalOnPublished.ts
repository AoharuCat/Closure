import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { isProjectLockHeld, withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import {
  reportProjectDocumentSaved,
  resolveProjectWorkIdentity,
  sourceLifecycleReadPort,
} from '../../../../fs/sourceObserver';
import { getLogger } from '@closure/shell-core/logger';
import {
  computeCompositeShardedSha256,
  resolveCanonShardPath,
  splitProjectDocumentIntoShards,
  writeDirtyShardsSync,
} from '@closure/storage-engine/sync/projectCanonShards';
import {
  readProjectDocumentRecordSync,
  readProjectDocumentSnapshotSync,
} from '@closure/storage-engine/sync/projectShardedReader';
import { invalidateParsedProjectDocumentCache } from '../../../../sync';
import {
  nativeChapterCandidateMutation,
  nativeChapterSourceMutationReceiptSchema,
  readNativeChapterProjectDocumentWithSha,
} from '../../../nativeChapterSourceReceipt';
import { createNativeContentRatingService } from '../../nativeContentRating';
import { nativeDecisionIdentity } from '@closure/pi-runtime-host/runtime/piDurable/nativeDecisionIdentity';
import { nativeEnhancedDecisionOperationId } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedDecisionAdmission';
import type { NativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { nativeSourceHash } from '../../nativeOperationTool';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type {
  Json,
  PersistedContentRatingTag,
  PiNativeChapterSourceMutationReceipt,
  PiNativeEnhancedGoalRunInput,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import * as yaml from 'yaml';
import { access, readFile } from 'node:fs/promises';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { PreparedEnhancedGoalRun } from './enhancedGoalPreflight';

export function createEnhancedGoalOnPublished(params: {
  deps: DomainPortsDeps;
  input: PiNativeEnhancedGoalRunInput;
  key: string;
  signal: AbortSignal;
  prepared: PreparedEnhancedGoalRun;
}) {
  const { deps, input, key, signal, prepared } = params;
  const {
    initial,
    stopped,
    decision,
    classificationPolicy,
    store,
    inferGoalTargetChapterId,
    effectiveCapture,
  } = prepared;
  const { log, now, projectPath } = deps.kernel;
  return async ({
    candidate,
    receipt: publishedReceipt,
  }: {
    candidate: NonNullable<NativeEnhancedGoalState['candidate']>;
    receipt: Json;
  }): Promise<PiNativeChapterSourceMutationReceipt | undefined> => {
    try {
      if (signal.aborted) return undefined;
      if (!['write', 'revise'].includes(input.family)) return undefined;
      if (
        !effectiveCapture.config.postGenerationTagging ||
        !effectiveCapture.classifier ||
        !classificationPolicy
      )
        return undefined;
      const receiptObj = isPlainObject(publishedReceipt) ? publishedReceipt : undefined;
      const meta = isPlainObject(receiptObj?.metadata) ? receiptObj.metadata : receiptObj;
      let chapterId =
        typeof meta?.chapterId === 'string' && meta.chapterId
          ? meta.chapterId
          : inferGoalTargetChapterId();
      let relativePath =
        typeof meta?.relativePath === 'string' && meta.relativePath ? meta.relativePath : undefined;
      const projectYamlPath = join(projectPath, 'project.yaml');
      if (!chapterId && typeof candidate.data.title === 'string') {
        try {
          const loaded = readProjectDocumentRecordSync(projectPath) as {
            novel?: {
              chapters?: {
                id?: string;
                title?: string;
                sections?: { content_file?: string }[];
              }[];
            };
          } | null;
          const matched = loaded?.novel?.chapters?.find((ch) => ch.title === candidate.data.title);
          if (matched?.id) {
            chapterId = matched.id;
            relativePath ??= matched.sections?.[0]?.content_file;
          }
        } catch {
          /* ignore */
        }
      }
      if (!chapterId) return undefined;
      relativePath = (relativePath ?? `chapters/${chapterId}.md`).replace(/\\/g, '/');
      const fullChapterPath = resolve(projectPath, relativePath);
      const chapterText = await readFile(fullChapterPath, 'utf8').catch(() =>
        typeof candidate.data.content === 'string' ? candidate.data.content : '',
      );
      if (!chapterText.trim()) return undefined;
      const contentHash = createHash('sha256').update(chapterText, 'utf8').digest('hex');
      let chapterSourceRef: import('@closure/shared-contracts').SourceRef;
      const workResolved = resolveProjectWorkIdentity(projectPath);
      const observed = workResolved.ok
        ? await sourceLifecycleReadPort.observeSource({
            projectPath,
            identity: {
              work: workResolved.identity,
              domain: 'chapter-file',
              sourceId: chapterId,
            },
          })
        : undefined;
      if (observed?.ok) {
        chapterSourceRef = observed.observation.ref.contentHash
          ? observed.observation.ref
          : { ...observed.observation.ref, contentHash };
      } else {
        let workId = '00000000-0000-0000-0000-000000000000';
        try {
          const loaded = readProjectDocumentRecordSync(projectPath) as {
            meta?: { id?: unknown };
          } | null;
          if (typeof loaded?.meta?.id === 'string' && loaded.meta.id) workId = loaded.meta.id;
        } catch {
          /* ignore */
        }
        chapterSourceRef = {
          work: workResolved.ok
            ? workResolved.identity
            : { namespace: 'project', workId, registryId: '00001' },
          domain: 'chapter-file',
          sourceId: chapterId,
          clock: 'chapter-file-sha',
          revision: contentHash,
          contentHash,
          locator: { kind: 'chapter-file', key: relativePath },
        };
      }
      const selection = effectiveCapture.classifier;
      const qualificationKey = nativeDecisionIdentity({
        selection,
        policy: classificationPolicy,
      });
      const window =
        classificationPolicy.contextAdmission === 'server-validated-whole-request'
          ? { chunkCharacters: Math.max(2, chapterText.length), contextCharacters: 0 }
          : {
              chunkCharacters: classificationPolicy.chunkCharacters,
              contextCharacters: classificationPolicy.contextCharacters ?? 0,
            };
      const ratingService = createNativeContentRatingService({
        store,
        executeDecision: (request) => stopped(() => decision(request)),
        allowReusableSourceCache: true,
        ...window,
        qualify: async () => true,
      });
      const rated = await ratingService.rate({
        operation: {
          operationId: nativeEnhancedDecisionOperationId(initial.root.rawBlock),
          budgetRef: initial.root.rawBlock.budgetRef,
          cancelGeneration: initial.cancelGeneration,
          signal,
        },
        content: { kind: 'text', text: chapterText },
        binding: {
          model: selection.modelRef,
          backend: selection.connection.backend,
          rubricVersion: initial.capture.config.rubricVersion,
          adapterVersion: classificationPolicy.adapterVersion,
          accessScopeKey: classificationPolicy.accessScopeKey,
          qualificationKey,
          contextPolicy: classificationPolicy.contextPolicy,
          ...(classificationPolicy.modelRevision === undefined
            ? {}
            : { modelRevision: classificationPolicy.modelRevision }),
          source: chapterSourceRef,
          coverage: {
            scopeId: `source:${nativeDecisionIdentity(chapterSourceRef)}`,
            unit: 'characters',
            totalUnits: chapterText.length,
            ranges: [{ start: 0, end: chapterText.length }],
            modalities: ['text'],
            method: 'native-enhanced-full-text-v1',
            complete: true,
            gaps: [],
          },
        },
      });
      if (signal.aborted) return undefined;
      if (rated.privateFailure) {
        log(
          `pi dialogue host: post-generation content rating skipped: ${rated.privateFailure.cause instanceof Error ? rated.privateFailure.cause.message : String(rated.privateFailure.cause)}`,
        );
        return undefined;
      }
      if (rated.observation.status !== 'current' || !rated.complete) return undefined;
      const persistedTag: PersistedContentRatingTag = {
        sex: rated.observation.levels.sex,
        violence: rated.observation.levels.violence,
        // P1 B-09 dual-track isolation: automatic tagging must never synthesize r18=true
        // (especially from V3 violence). sexAuto/violenceAuto trigger directly on sex/violence
        // levels; r18=true is strictly reserved for explicit author declaration.
        r18: false,
        contentHash,
        rubricVersion: initial.capture.config.rubricVersion,
        origin: 'automatic',
        updatedAt: new Date(now()).toISOString(),
      };
      const fileExists = (p: string) =>
        access(p).then(
          () => true,
          () => false,
        );
      if (!(await fileExists(projectYamlPath)) || !(await fileExists(fullChapterPath)))
        return undefined;
      const writeChapterTag = async (): Promise<
        PiNativeChapterSourceMutationReceipt | undefined
      > => {
        if (
          signal.aborted ||
          !(await fileExists(projectYamlPath)) ||
          !(await fileExists(fullChapterPath))
        )
          return undefined;
        let beforeDoc: ReturnType<typeof readNativeChapterProjectDocumentWithSha>;
        let consumedChapter: ReturnType<typeof readNativeConsumedFile>;
        let rawYaml: string;
        let nextYaml: string;
        let snapshot: ReturnType<typeof readProjectDocumentSnapshotSync>;
        let nextShardedLayout: ReturnType<typeof splitProjectDocumentIntoShards> | undefined;
        try {
          beforeDoc = readNativeChapterProjectDocumentWithSha(projectPath);
          consumedChapter = readNativeConsumedFile(fullChapterPath, projectPath);
          if (consumedChapter.bytes === null) return undefined;
          snapshot = readProjectDocumentSnapshotSync(projectPath, {
            includeRawTexts: true,
            throwOnError: true,
          });
          if (!snapshot) return undefined;
          rawYaml = snapshot.rawRootText;
          const parsedDoc = structuredClone(snapshot.doc);
          if (
            !isPlainObject(parsedDoc) ||
            !isPlainObject(parsedDoc.novel) ||
            !Array.isArray(parsedDoc.novel.chapters)
          )
            return undefined;
          const targetEntry = parsedDoc.novel.chapters.find(
            (ch: unknown) => isPlainObject(ch) && ch.id === chapterId,
          ) as Record<string, unknown> | undefined;
          if (!targetEntry) return undefined;
          targetEntry.content_rating = persistedTag;
          if (snapshot.isSharded) {
            nextShardedLayout = splitProjectDocumentIntoShards(parsedDoc, projectPath);
            nextYaml = nextShardedLayout.rootYaml;
          } else {
            nextYaml = yaml.stringify(parsedDoc, {
              lineWidth: 0,
              aliasDuplicateObjects: false,
            });
          }
          const previewAfterDoc = snapshot.isSharded ? parsedDoc : yaml.parse(nextYaml);
          if (!isPlainObject(previewAfterDoc)) return undefined;
          const previewSha = nextShardedLayout
            ? computeCompositeShardedSha256(
                nextShardedLayout.rootSha256,
                nextShardedLayout.shardShas,
              )
            : createHash('sha256').update(nextYaml, 'utf8').digest('hex');
          const previewMutation = nativeChapterCandidateMutation({
            chapterId,
            relativePath,
            before: {
              project: beforeDoc.doc,
              fileBytes: consumedChapter.bytes,
              fileSource: consumedChapter.source,
            },
            after: {
              project: previewAfterDoc,
              fileBytes: consumedChapter.bytes,
              fileSource: consumedChapter.source,
            },
            document: {
              before: beforeDoc,
              after: {
                doc: previewAfterDoc,
                sha256: previewSha,
                source: { ...beforeDoc.source, sha256: previewSha },
              },
            },
          });
          nativeChapterSourceMutationReceiptSchema.parse({
            kind: 'native-chapter-source-mutation',
            version: 1,
            operation: input.ref.operation,
            occurrenceKey: `enhanced-post-tag:${key}`,
            toolId: 'chapter_write',
            paramsHash: nativeSourceHash({ goalKey: input.ref.goalKey, contentHash }),
            manifestRevision: 'closure-enhanced-post-tag-v1',
            mutation: previewMutation,
          });
        } catch (previewErr) {
          getLogger().warn(
            {
              projectPath,
              chapterId,
              err: previewErr instanceof Error ? previewErr.message : String(previewErr),
            },
            'hostDomainAndEnhancedPorts: post-tag chapter mutation preview failed; skipping write',
          );
          return undefined;
        }
        if (nextShardedLayout) {
          writeDirtyShardsSync(projectPath, nextShardedLayout);
        } else {
          atomicWriteFileSync(projectYamlPath, nextYaml);
        }
        invalidateParsedProjectDocumentCache(projectPath);
        try {
          const afterDoc = readNativeChapterProjectDocumentWithSha(projectPath);
          const mutation = nativeChapterCandidateMutation({
            chapterId,
            relativePath,
            before: {
              project: beforeDoc.doc,
              fileBytes: consumedChapter.bytes,
              fileSource: consumedChapter.source,
            },
            after: {
              project: afterDoc.doc,
              fileBytes: consumedChapter.bytes,
              fileSource: consumedChapter.source,
            },
            document: { before: beforeDoc, after: afterDoc },
          });
          const receipt = nativeChapterSourceMutationReceiptSchema.parse({
            kind: 'native-chapter-source-mutation',
            version: 1,
            operation: input.ref.operation,
            occurrenceKey: `enhanced-post-tag:${key}`,
            toolId: 'chapter_write',
            paramsHash: nativeSourceHash({ goalKey: input.ref.goalKey, contentHash }),
            manifestRevision: 'closure-enhanced-post-tag-v1',
            mutation,
          });
          try {
            reportProjectDocumentSaved(projectPath);
          } catch {
            /* optional when unregistered */
          }
          return receipt;
        } catch (commitErr) {
          getLogger().warn(
            {
              projectPath,
              chapterId,
              err: commitErr instanceof Error ? commitErr.message : String(commitErr),
            },
            'hostDomainAndEnhancedPorts: post-tag chapter receipt failed after write; rolling back project.yaml',
          );
          try {
            atomicWriteFileSync(projectYamlPath, rawYaml);
            if (snapshot?.isSharded && snapshot.rawShardTexts?.outline !== undefined) {
              atomicWriteFileSync(
                resolveCanonShardPath(projectPath, 'outline'),
                snapshot.rawShardTexts.outline,
              );
            }
            invalidateParsedProjectDocumentCache(projectPath);
          } catch (rollbackErr) {
            getLogger().warn(
              {
                projectPath,
                chapterId,
                err: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
              },
              'hostDomainAndEnhancedPorts: rollback of project.yaml after post-tag receipt failure also failed',
            );
          }
          return undefined;
        }
      };
      const sourceReceipt = isProjectLockHeld(projectPath)
        ? await writeChapterTag()
        : await withProjectLock(projectPath, async () => writeChapterTag());
      return sourceReceipt;
    } catch (error) {
      if (!signal.aborted) {
        log(
          `pi dialogue host: post-generation content rating skipped: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return undefined;
    }
  };
}
