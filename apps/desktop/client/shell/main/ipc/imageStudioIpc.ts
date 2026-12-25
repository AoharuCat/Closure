import { nativeImage } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
// biome-ignore format: keep imports within god-file line budget
import { existsSync, lstatSync, mkdirSync, writeFileSync, openSync, closeSync, fsyncSync, linkSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  IMAGE_STUDIO_CHANNEL,
  studioBindingSchema,
  mediaUseSchema,
  studioContextInputSchema,
  studioImageOperationSchema,
  studioImageModelSchema,
  studioImageReviewSchema,
  studioImagePlanSchema,
  type StudioPreparedContext,
  type ImageStudioBinding,
  type StudioWireResult,
} from '@closure/shared-contracts/contracts/image-studio';
import { defineGuardedIpcDomain, GUARDED_IPC_SANDBOX_READONLY_ERROR } from '../security/guardedIpc';
import {
  captureAuthorizedNativeProject,
  requireCurrentMainFrame,
} from '../core/nativeProjectAuthority';
import { loadVerifiedProjectDocument } from './projectIdentity';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { listAssets, upsertAsset } from '@closure/storage-engine/db/assetRepository';
import {
  bindVisualAssetUse,
  getVisualAsset,
  upsertVisualAsset,
} from '@closure/storage-engine/db/visualRegistryRepository';
import {
  assertDirectImagePromptAllowed,
  assertStudioMediaUseAllowed,
} from '@closure/media-research/imageStudio/visualDualTrackGuard';
import { buildProjectPath } from '@closure/shell-core/ipc/projectIpcHelpers';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { reportProjectDocumentSaved, observeSourceLive, qualifySource } from '../fs/sourceObserver';
import {
  ensureImageOperationApiForProject,
  heldImageOperationApiForProject,
} from '../runtime/piDurable/dialogueHostRegistry';
import '../imageStudio/imageOperation';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { ImageOperationPreparation } from '@closure/shared-contracts';
import {
  prepareImageOperationTarget,
  resolveImageOperationTarget,
  readImageOperationGuideTargets,
} from '../imageStudio/imageOperationTarget';
import { reviewImageOperationPixels } from '../imageStudio/imageOperationReview';
import { readStudioImageOperationHistory } from '../imageStudio/imageOperationRecords';
import { saveProject } from '../sync';
import { readBounded, ordinaryPath } from '@closure/media-research/imageStudio/imageStudioFiles';
import {
  readStudioContextSubject,
  studioSourceEntries,
  studioUsageTargets,
  assertStudioUsageTarget,
} from '@closure/media-research/imageStudio/imageStudioUsage';
import {
  applyGlobalStudioCommand,
  applyStudioCommand,
  bindStudioMedia,
  importStudioMedia,
  loadStudioState,
  persistStudioState,
  studioView,
  StudioError,
  STUDIO_STATE_RELATIVE,
  STUDIO_STATE_BYTES,
  type StudioStorePorts,
} from '@closure/media-research/imageStudio/store';
import { transformParagraphAsync, translateDictionaryAsync } from '@closure/media-research/imageStudio/studioAiService';
import { clearImageConnectionUnknown } from '@closure/media-research/imageStudio/imageOperationConnection';
import { isShowcaseSandboxTarget, SHOWCASE_SANDBOX_READONLY_ERROR } from './showcaseSandboxIpc';
const SHOWCASE_READONLY_STUDIO_ACTIONS = new Set([
  'import',
  'bind',
  'draft-handoff',
  'operation-prepare',
  'operation-plan',
  'operation',
  'operation-review',
]);
const SHOWCASE_AI_COMMAND_NAMES = new Set([
  'paragraph.transform',
  'dictionary.translate',
  'dictionary.retranslate',
]);
const base = z.object({ projectDir: z.string().min(1).max(4096) });
const withBinding = <T extends z.ZodRawShape>(shape: T) =>
  base.extend({ binding: studioBindingSchema, ...shape }).strict();
const schema = z.discriminatedUnion('action', [
  base
    .extend({
      action: z.literal('open'),
      documentId: z.string().uuid(),
      context: studioContextInputSchema.optional(),
    })
    .strict(),
  withBinding({ action: z.enum(['close', 'read']) }),
  withBinding({ action: z.literal('command'), name: z.string().max(100), input: z.unknown() }),
  z
    .object({
      projectDir: z.string().min(1).max(4096).optional(),
      action: z.literal('global-command'),
      name: z.string().max(100),
      input: z.unknown().optional(),
    })
    .strict(),
  withBinding({ action: z.literal('draft-handoff'), base: z.unknown(), next: z.unknown() }),
  withBinding({
    action: z.literal('import'),
    bytes: z.instanceof(Uint8Array),
    sourceName: z.string().min(1).max(200),
  }),
  withBinding({
    action: z.literal('bind'),
    assetId: z.string().uuid(),
    target: mediaUseSchema,
    expectedRevision: z.number().int().nonnegative(),
    expectedProjectRevision: z.number().int().nonnegative(),
  }),
  withBinding({ action: z.literal('operation-prepare'), model: studioImageModelSchema }),
  withBinding({ action: z.literal('operation-plan'), plan: studioImagePlanSchema }),
  withBinding({ action: z.literal('operation'), operation: studioImageOperationSchema }),
  withBinding({ action: z.literal('operation-review'), review: studioImageReviewSchema }),
]);
interface NativeStudioOwner {
  binding: ImageStudioBinding;
  projectPath: string;
  context: StudioPreparedContext;
  assertCurrent(): void;
}
const sessions = new Map<number, NativeStudioOwner>();
const documentOwners = new Map<number, Map<string, NativeStudioOwner>>();
const observedSenders = new Set<number>();
export function runScopedStudioAiCommand(
  name: string,
  raw: Record<string, unknown>,
  projectPath: string | undefined,
  senderId: number,
) {
  const s = { ...raw, ...(projectPath ? { projectPath } : {}), senderId };
  return name === 'paragraph.transform'
    ? transformParagraphAsync(s)
    : name === 'dictionary.translate' || name === 'dictionary.retranslate'
      ? translateDictionaryAsync(s)
      : undefined;
}
export function registerImageStudioIpc(): void {
  const domain = defineGuardedIpcDomain({ domain: 'image-studio', idempotent: false });
  domain.handle('image-studio:read-targets', {
    syncPrecheck: true,
    handler: () => readImageOperationGuideTargets(),
  });
  const clearUnknownSchema = z
    .object({
      projectDir: z.string().min(1).max(4096).optional(),
      connectionId: z.string().trim().min(1).max(200),
      reconcileToken: z.string().max(200).optional(),
      reason: z.string().max(500).optional(),
    })
    .strict();
  domain.handle<
    [unknown],
    {
      ok: boolean;
      cleared: boolean;
      connectionId: string;
      previousUnknown: boolean;
      error?: string;
    }
  >('image-studio:clear-unknown', {
    extractSandboxTarget: (r) =>
      r && typeof r === 'object' && typeof (r as Record<string, unknown>).projectDir === 'string'
        ? { projectDir: (r as Record<string, unknown>).projectDir as string }
        : undefined,
    handler: (event, raw) => {
      const { projectDir, connectionId, reason } = clearUnknownSchema.parse(raw);
      const activeOwner = sessions.get(event.sender.id);
      const res = isShowcaseSandboxTarget({ projectDir: projectDir ?? activeOwner?.projectPath })
        ? { cleared: false, previousUnknown: false, error: SHOWCASE_SANDBOX_READONLY_ERROR }
        : clearImageConnectionUnknown(connectionId, { reconciled: true, reason });
      return {
        ok: !res.error,
        cleared: res.cleared,
        connectionId,
        previousUnknown: res.previousUnknown,
        ...(res.error ? { error: res.error } : {}),
      };
    },
  });
  domain.handle<[unknown], StudioWireResult>(IMAGE_STUDIO_CHANNEL, {
    shouldEnforceSandbox: (raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
      const { action, name, projectDir } = raw as Record<string, unknown>;
      const a = typeof action === 'string' ? action : '';
      const n = typeof name === 'string' ? name : '';
      return (
        SHOWCASE_READONLY_STUDIO_ACTIONS.has(a) ||
        (a === 'global-command' &&
          (SHOWCASE_AI_COMMAND_NAMES.has(n) || projectDir !== undefined)) ||
        (a === 'command' && SHOWCASE_AI_COMMAND_NAMES.has(n))
      );
    },
    onGuardRejected: (error) => ({
      ok: false,
      error: {
        code:
          error.message === GUARDED_IPC_SANDBOX_READONLY_ERROR ? 'unavailable' : 'response_failed',
        message: error.message.slice(0, 500),
      },
    }),
    handler: async (event, raw: unknown): Promise<StudioWireResult> => {
      try {
        const input = schema.parse(raw);
        if (input.action === 'global-command') {
          const cmdInput = (
            input.input && typeof input.input === 'object' ? input.input : {}
          ) as Record<string, unknown>;
          const activeOwner = sessions.get(event.sender.id);
          if (
            isShowcaseSandboxTarget({
              projectId: cmdInput.projectId,
              projectDir: input.projectDir ?? cmdInput.projectDir ?? activeOwner?.projectPath,
              projectPath: cmdInput.projectPath,
            }) &&
            (SHOWCASE_AI_COMMAND_NAMES.has(input.name) || input.projectDir !== undefined)
          ) {
            throw new StudioError('unavailable', SHOWCASE_SANDBOX_READONLY_ERROR);
          }
          const data: unknown = await (runScopedStudioAiCommand(
            input.name,
            cmdInput,
            input.projectDir ?? activeOwner?.projectPath,
            event.sender.id,
          ) ?? applyGlobalStudioCommand(input.name, cmdInput).data);
          return {
            ok: true,
            data,
            view: {
              binding: activeOwner?.binding ?? {
                closureProjectId: 'global-studio',
                hostSessionId: 'global-session',
                documentId: 'global-document',
              },
              revision: 0,
              workbench: { version: 2, tabs: [], activeTabId: '' },
              media: [],
              uses: [],
            },
          };
        }
        const handoff = input.action === 'draft-handoff' || input.action === 'close';
        const issued =
          input.action === 'open'
            ? undefined
            : documentOwners.get(event.sender.id)?.get(input.binding.hostSessionId);
        if (
          (SHOWCASE_READONLY_STUDIO_ACTIONS.has(input.action) ||
            (input.action === 'command' && SHOWCASE_AI_COMMAND_NAMES.has(input.name))) &&
          isShowcaseSandboxTarget({
            projectDir: input.projectDir,
            projectPath: issued?.projectPath,
          })
        )
          throw new StudioError('unavailable', SHOWCASE_SANDBOX_READONLY_ERROR);
        const foldStudioPath = (p: string) => {
          const resolved = path.resolve(p);
          return process.platform !== 'linux' ? resolved.toLowerCase() : resolved;
        };
        if (
          handoff &&
          (!issued ||
            JSON.stringify(issued.binding) !== JSON.stringify(input.binding) ||
            foldStudioPath(input.projectDir) !== foldStudioPath(issued.projectPath))
        ) {
          throw new StudioError('unavailable', 'original studio document capability unavailable');
        }
        if (input.action === 'close') {
          documentOwners.get(event.sender.id)?.delete(input.binding.hostSessionId);
          if (sessions.get(event.sender.id) === issued) sessions.delete(event.sender.id);
          return { ok: false, error: { code: 'unavailable', message: 'studio document closed' } };
        }
        const authority = handoff
          ? {
              projectPath: issued!.projectPath,
              assertCurrent() {
                requireCurrentMainFrame(event);
                if (
                  documentOwners.get(event.sender.id)?.get(issued!.binding.hostSessionId) !== issued
                )
                  throw new StudioError('unavailable', 'original studio document closed');
              },
            }
          : captureAuthorizedNativeProject(event, input.projectDir);
        const prepared = await withProjectLock<
          StudioWireResult | (() => Promise<StudioWireResult>)
        >(authority.projectPath, async () => {
          authority.assertCurrent();
          const registration = getProject(authority.projectPath);
          if (!registration || registration.deletedAt)
            throw new StudioError('unavailable', 'project registration unavailable');
          const isShowcaseSandbox = isShowcaseSandboxTarget({
            projectId: registration.projectId,
            projectPath: authority.projectPath,
          });
          if (
            isShowcaseSandbox &&
            (SHOWCASE_READONLY_STUDIO_ACTIONS.has(input.action) ||
              (input.action === 'command' && SHOWCASE_AI_COMMAND_NAMES.has(input.name)))
          ) {
            throw new StudioError('unavailable', SHOWCASE_SANDBOX_READONLY_ERROR);
          }
          const verified = await loadVerifiedProjectDocument(authority.projectPath, registration);
          authority.assertCurrent();
          if (!verified.document)
            throw new StudioError('unavailable', 'project identity unavailable');
          const document = verified.document;
          let owner = handoff ? issued : sessions.get(event.sender.id);
          if (input.action === 'open') {
            const owners =
              documentOwners.get(event.sender.id) ?? new Map<string, NativeStudioOwner>();
            if (owners.size >= 16)
              throw new StudioError('unavailable', 'too many unclosed studio documents');
            const supplied = input.context;
            if (
              supplied &&
              (supplied.novelId !== document.meta.id ||
                supplied.expectedSourceRevision !== String(document.meta.version))
            ) {
              throw new StudioError('conflict', 'source revision or novel identity changed');
            }
            const sourceId = supplied?.sourceId ?? 'project.yaml:meta';
            const source = readStudioContextSubject(document, sourceId);
            if (!source) throw new StudioError('not_found', 'source missing');
            const returnTarget = supplied?.returnTarget;
            if (
              returnTarget?.kind === 'asset-card' &&
              !document.asset_cards?.some((card) => card.id === returnTarget.cardId)
            ) {
              throw new StudioError('not_found', 'return subject missing');
            }
            if (
              returnTarget?.kind === 'scene' &&
              !studioUsageTargets(document).some(
                (entry) =>
                  entry.target.kind === 'scene-illustration' &&
                  entry.target.subjectId === returnTarget.sceneId,
              )
            ) {
              throw new StudioError('not_found', 'return scene missing');
            }
            const snapshot = JSON.stringify(source);
            if (snapshot.length > 65536)
              throw new StudioError('invalid_input', 'source snapshot bound');
            const referenceRoles = supplied?.referenceRoles ?? [];
            const knownMedia = loadStudioState({
              assertCurrent: authority.assertCurrent,
              novelId: document.meta.id,
              registryId: registration.projectId,
              readState: () => {
                const file = buildProjectPath(authority.projectPath, STUDIO_STATE_RELATIVE);
                ordinaryPath(authority.projectPath, file);
                return existsSync(file)
                  ? readBounded(file, STUDIO_STATE_BYTES).toString('utf8')
                  : null;
              },
            }).state.media;
            if (
              referenceRoles.some(
                (ref) =>
                  !knownMedia.some(
                    (asset) => asset.assetId === ref.assetId && ref.version === asset.version,
                  ),
              )
            ) {
              throw new StudioError('not_found', 'reference media identity missing');
            }
            const context: StudioPreparedContext = {
              novelId: document.meta.id,
              sourceId,
              sourceRevision: String(document.meta.version),
              sourceHash: createHash('sha256').update(snapshot).digest('hex'),
              snapshot,
              horizon: supplied?.horizon ?? null,
              storyTime: supplied?.storyTime ?? null,
              viewpoint: supplied?.viewpoint ?? null,
              referenceRoles,
              returnTarget: supplied?.returnTarget ?? { kind: 'image_gen' },
              prepared: true,
              inputsSent: false,
              sourceQualification: 'not-qualified-for-execution',
            };
            owner = {
              binding: {
                closureProjectId: document.meta.id,
                hostSessionId: randomUUID(),
                documentId: input.documentId,
              },
              projectPath: authority.projectPath,
              context,
              assertCurrent: authority.assertCurrent,
            };
            sessions.set(event.sender.id, owner);
            owners.set(owner.binding.hostSessionId, owner);
            documentOwners.set(event.sender.id, owners);
            const senderId = event.sender.id;
            if (!observedSenders.has(senderId)) {
              observedSenders.add(senderId);
              event.sender.once('destroyed', () => {
                sessions.delete(senderId);
                documentOwners.delete(senderId);
                observedSenders.delete(senderId);
              });
            }
          }
          if (!owner) throw new StudioError('unavailable', 'studio document not registered');
          const captured = owner;
          const assertCurrent = () => {
            authority.assertCurrent();
            if (!handoff) captured.assertCurrent();
            if (
              (!handoff && sessions.get(event.sender.id) !== captured) ||
              captured.binding.closureProjectId !== document.meta.id ||
              (input.action !== 'open' &&
                JSON.stringify(input.binding) !== JSON.stringify(captured.binding))
            ) {
              throw new StudioError('unavailable', 'studio document replaced');
            }
          };
          assertCurrent();
          const statePath = buildProjectPath(authority.projectPath, STUDIO_STATE_RELATIVE);
          let coverCommit: { before: typeof document; after: typeof document } | null = null;
          const ports: StudioStorePorts = {
            novelId: document.meta.id,
            registryId: registration.projectId,
            context: captured.context,
            assertCurrent,
            readState() {
              ordinaryPath(authority.projectPath, statePath);
              if (!existsSync(statePath)) return null;
              if (lstatSync(statePath).size > STUDIO_STATE_BYTES)
                throw new StudioError('invalid_input', 'studio state byte bound');
              return readBounded(statePath, STUDIO_STATE_BYTES).toString('utf8');
            },
            writeState(content, expected) {
              assertCurrent();
              ordinaryPath(authority.projectPath, statePath);
              if (ports.readState() !== expected)
                throw new StudioError('conflict', 'studio state changed');
              mkdirSync(path.dirname(statePath), { recursive: true });
              ordinaryPath(authority.projectPath, statePath);
              assertCurrent();
              atomicWriteFileSync(statePath, content, 'utf8');
            },
            decodeImage(bytes) {
              const buffer = Buffer.from(bytes);
              const mimeType = buffer
                .subarray(0, 8)
                .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
                ? 'image/png'
                : buffer[0] === 255 && buffer[1] === 216
                  ? 'image/jpeg'
                  : buffer.toString('ascii', 0, 4) === 'RIFF' &&
                      buffer.toString('ascii', 8, 12) === 'WEBP'
                    ? 'image/webp'
                    : null;
              if (!mimeType) throw new StudioError('invalid_input', 'unsupported image bytes');
              const image = nativeImage.createFromBuffer(buffer);
              if (image.isEmpty()) throw new StudioError('invalid_input', 'image decode failed');
              return { mimeType, ...image.getSize() };
            },
            saveImage(asset, bytes) {
              assertCurrent();
              const target = buildProjectPath(authority.projectPath, asset.relativePath);
              ordinaryPath(authority.projectPath, target);
              if (existsSync(target)) {
                if (
                  lstatSync(target).size !== bytes.length ||
                  createHash('sha256')
                    .update(readBounded(target, 25 * 1024 * 1024))
                    .digest('hex') !== asset.sha256
                ) {
                  throw new StudioError('conflict', 'managed image destination changed');
                }
                return;
              }
              mkdirSync(path.dirname(target), { recursive: true });
              ordinaryPath(authority.projectPath, target);
              assertCurrent();
              const staging = target + '.incoming-' + randomUUID();
              const handle = openSync(staging, 'wx');
              try {
                writeFileSync(handle, bytes);
                fsyncSync(handle);
                if (
                  lstatSync(staging).size !== bytes.length ||
                  createHash('sha256')
                    .update(readBounded(staging, 25 * 1024 * 1024))
                    .digest('hex') !== asset.sha256
                )
                  throw new StudioError('conflict', 'incomplete managed image write');
                assertCurrent();
                ordinaryPath(authority.projectPath, target);
                linkSync(staging, target);
              } finally {
                try {
                  closeSync(handle);
                } finally {
                  unlinkSync(staging);
                }
              }
            },
            indexImage(asset) {
              assertCurrent();
              const present = listAssets(registration.projectId).find(
                (r) => r.assetId === asset.assetId,
              );
              if (present) {
                if (present.relativePath !== asset.relativePath || present.assetType !== 'image')
                  throw new StudioError('conflict', 'media index identity changed');
                return;
              }
              let ratingScope: 'general' | 'adult_only';
              try {
                ratingScope = assertDirectImagePromptAllowed(
                  authority.projectPath,
                  asset.provenance.sourceName,
                  asset.relativePath,
                );
              } catch (err) {
                throw new StudioError(
                  'invalid_input',
                  err instanceof Error ? err.message : String(err),
                );
              }
              upsertAsset({
                assetId: asset.assetId,
                projectId: registration.projectId,
                assetType: 'image',
                assetName: asset.provenance.sourceName,
                assetGroup: 'Studio',
                assetStatus: 'active',
                relativePath: asset.relativePath,
                summary: asset.sha256,
              });
              try {
                const absFile = buildProjectPath(authority.projectPath, asset.relativePath);
                const byteLength = existsSync(absFile) ? lstatSync(absFile).size : 0;
                upsertVisualAsset({
                  assetId: asset.assetId,
                  projectId: registration.projectId,
                  sha256: asset.sha256,
                  relativePath: asset.relativePath,
                  mimeType: asset.mimeType,
                  byteLength,
                  width: asset.width,
                  height: asset.height,
                  originKind: 'imported',
                  ratingScope,
                  deduplicateBySha256: false,
                });
              } catch {}
            },
            assertUseTarget(target) {
              assertCurrent();
              assertStudioUsageTarget(document, target);
            },
            applyUse(target, asset) {
              assertCurrent();
              if (
                input.action !== 'bind' ||
                document.meta.version !== input.expectedProjectRevision
              )
                throw new StudioError('conflict', 'image usage target source changed');
              assertStudioUsageTarget(document, target);
              try {
                assertStudioMediaUseAllowed({
                  projectPath: authority.projectPath,
                  assetRail: getVisualAsset(registration.projectId, asset.assetId)?.rail,
                  sourceName: asset.provenance.sourceName,
                  relativePath: asset.relativePath,
                  target,
                });
              } catch (err) {
                throw new StudioError(
                  'invalid_input',
                  err instanceof Error ? err.message : String(err),
                );
              }
              try {
                bindVisualAssetUse({
                  projectId: registration.projectId,
                  assetId: asset.assetId,
                  target,
                });
              } catch {}
              if (target.kind !== 'project-cover') return;
              if (document.meta.cover_image === asset.relativePath) return;
              const previous = structuredClone(document);
              const next = structuredClone(document);
              next.meta.cover_image = asset.relativePath;
              next.meta.version++;
              next.meta.updated_at = new Date().toISOString();
              saveProject(authority.projectPath, next);
              coverCommit = { before: previous, after: structuredClone(next) };
              reportProjectDocumentSaved(authority.projectPath);
              Object.assign(document, next);
            },
            notify(asset) {
              assertCurrent();
              notifyUI({
                type: 'image:created',
                projectPath: authority.projectPath,
                paths: [asset.relativePath],
              });
            },
          };
          const caller: Parameters<typeof heldImageOperationApiForProject>[0] = {
            capture: authority,
            studio: ports,
            resolveTarget: (target) => resolveImageOperationTarget(target, authority.projectPath),
          };
          const currentView = (
            currentDocument = document,
            state = loadStudioState(ports).state,
          ) => ({
            ...studioView(state, captured.binding),
            projectRevision: currentDocument.meta.version,
            projectCover: currentDocument.meta.cover_image ?? null,
            context: captured.context,
            contextStale: captured.context.sourceRevision !== String(currentDocument.meta.version),
            ...(handoff
              ? {}
              : {
                  sourceEntries: studioSourceEntries(currentDocument, captured.context),
                  usageTargets: studioUsageTargets(currentDocument),
                  operations: readStudioImageOperationHistory(caller),
                }),
          });
          if (
            input.action === 'operation-prepare' ||
            input.action === 'operation' ||
            input.action === 'operation-review' ||
            input.action === 'operation-plan'
          ) {
            const capturedSource = async () => {
              const observed = observeSourceLive(authority.projectPath, {
                work: {
                  namespace: 'project',
                  workId: document.meta.id,
                  registryId: registration.projectId,
                },
                domain: 'project-document',
                sourceId: 'project.yaml',
              });
              if (!observed.ok)
                throw new StudioError('unavailable', 'image source observation unavailable');
              const latest = await loadVerifiedProjectDocument(authority.projectPath, registration);
              assertCurrent();
              const current = latest.document;
              if (!current || current.meta.id !== document.meta.id)
                throw new StudioError('unavailable', 'image source identity changed');
              const context = captured.context;
              const subject = readStudioContextSubject(current, context.sourceId);
              if (
                !subject ||
                context.sourceRevision !== String(current.meta.version) ||
                context.sourceHash !==
                  createHash('sha256').update(JSON.stringify(subject)).digest('hex') ||
                context.snapshot !== JSON.stringify(subject)
              )
                throw new StudioError('conflict', 'captured image source changed');
              const qualified = await qualifySource({
                projectPath: authority.projectPath,
                ref: observed.observation.ref,
              });
              assertCurrent();
              if (qualified.status !== 'current')
                throw new StudioError('conflict', 'image source changed during preparation');
              return {
                ref: observed.observation.ref,
                horizon: context.horizon,
                storyTime: context.storyTime,
                viewpoint: context.viewpoint,
              };
            };
            if (input.action === 'operation-prepare') {
              const source = await capturedSource();
              const target = prepareImageOperationTarget(input.model, authority.projectPath);
              assertCurrent();
              const data: ImageOperationPreparation = { source, ...target };
              return { ok: true, data, view: currentView() };
            }
            if (input.action === 'operation-review') {
              const source = await capturedSource();
              return async () => {
                assertCurrent();
                const api = await heldImageOperationApiForProject(caller);
                const data = await reviewImageOperationPixels({
                  ...input.review,
                  api,
                  source,
                  capture: authority,
                  studio: ports,
                  abort: new AbortController().signal,
                });
                return withProjectLock(authority.projectPath, async () => {
                  assertCurrent();
                  const latest = await loadVerifiedProjectDocument(
                    authority.projectPath,
                    registration,
                  );
                  assertCurrent();
                  if (!latest.document || latest.document.meta.id !== document.meta.id)
                    throw new StudioError('unavailable', 'image project identity changed');
                  return { ok: true, data, view: currentView(latest.document) };
                });
              };
            }
            const operation =
              input.action === 'operation-plan'
                ? await (async () => {
                    if (loadStudioState(ports).state.revision !== input.plan.expectedRevision)
                      throw new StudioError(
                        'conflict',
                        'Studio draft revision changed before image planning',
                      );
                    const source = await capturedSource(),
                      prepared = prepareImageOperationTarget(
                        input.plan.model,
                        authority.projectPath,
                      );
                    if (input.plan.variantsPerDirection > prepared.capabilities.admittedSamples)
                      throw new StudioError(
                        'unavailable',
                        'selected target does not admit that image batch',
                      );
                    return {
                      method: 'start' as const,
                      input: {
                        operationId: input.plan.planningId,
                        workVersionId: input.plan.baseWorkVersionId,
                        directionId: `${input.plan.planningId}:planning`,
                        target: prepared.target,
                        source,
                        samples: input.plan.variantsPerDirection,
                        maxImages: input.plan.maxImages,
                        purpose: input.plan.purpose,
                        planning: {
                          intent: input.plan.intent,
                          directionCount: input.plan.directionCount,
                        },
                      },
                    };
                  })()
                : input.operation;
            if (operation.method === 'start') {
              const original = readStudioImageOperationHistory(caller).entries.find(
                (entry) => entry.start.operationId === operation.input.operationId,
              );
              const restoring =
                original && nativeSourceHash(original.start) === nativeSourceHash(operation.input);
              if (
                !restoring &&
                nativeSourceHash(operation.input.source) !==
                  nativeSourceHash(await capturedSource())
              ) {
                throw new StudioError(
                  'conflict',
                  'image operation source does not match the registered document',
                );
              }
            }
            return async () => {
              assertCurrent();
              const api = await (operation.method === 'start'
                ? ensureImageOperationApiForProject(caller)
                : heldImageOperationApiForProject(caller));
              assertCurrent();
              const data =
                operation.method === 'start'
                  ? await api.start(operation.input)
                  : operation.method === 'read'
                    ? await api.read(operation.input)
                    : operation.method === 'reconcile'
                      ? await api.reconcile(operation.input)
                      : operation.method === 'select'
                        ? await api.select(operation.input)
                        : operation.method === 'refine'
                          ? await api.refine(operation.input)
                          : await api.stop(operation.input);
              return withProjectLock(authority.projectPath, async () => {
                assertCurrent();
                const latest = await loadVerifiedProjectDocument(
                  authority.projectPath,
                  registration,
                );
                assertCurrent();
                if (!latest.document || latest.document.meta.id !== document.meta.id)
                  throw new StudioError('unavailable', 'image project identity changed');
                return { ok: true, data, view: currentView(latest.document) };
              });
            };
          }
          const loaded = loadStudioState(ports);
          let state = loaded.state;
          const before = loaded.raw;
          state.context = captured.context;
          state.tabContexts ??= {};
          state.versionContexts ??= {};
          const previousVersions = new Set(state.versions.map((version) => version.id));
          const rememberContext = () => {
            for (const tab of state.workbench.tabs)
              state.tabContexts![tab.id] ??= structuredClone(captured.context);
            for (const version of state.versions)
              if (!previousVersions.has(version.id)) {
                const tab = state.workbench.tabs.find((value) => value.workId === version.workId);
                state.versionContexts![version.id] = structuredClone(
                  (tab && state.tabContexts![tab.id]) || captured.context,
                );
              }
          };
          let data: unknown = null;
          if (input.action === 'draft-handoff') {
            const result = applyStudioCommand(state, 'workbench.commit', {
              base: input.base,
              next: input.next,
            });
            data = result.data;
            if (result.changed) {
              rememberContext();
              state.revision++;
              persistStudioState(ports, state, before);
            }
          } else if (input.action === 'command') {
            const aiCall =
              input.input && typeof input.input === 'object'
                ? runScopedStudioAiCommand(
                    input.name,
                    input.input as Record<string, unknown>,
                    authority.projectPath,
                    event.sender.id,
                  )
                : undefined;
            if (aiCall) data = await aiCall;
            else {
              const result = applyStudioCommand(state, input.name, input.input);
              data = result.data;
              if (result.changed) {
                if (isShowcaseSandbox)
                  throw new StudioError('unavailable', SHOWCASE_SANDBOX_READONLY_ERROR);
                rememberContext();
                state.revision++;
                persistStudioState(ports, state, before);
              }
            }
          } else if (input.action === 'import')
            state = importStudioMedia(ports, input.bytes, input.sourceName);
          else if (input.action === 'bind') {
            try {
              state = bindStudioMedia(
                ports,
                captured.binding,
                input.assetId,
                input.target,
                input.expectedRevision,
              );
            } catch (error) {
              const commit = coverCommit as {
                before: typeof document;
                after: typeof document;
              } | null;
              if (!commit) throw error;
              let disposition: 'cover-restored' | 'cover-changed' | 'cover-unresolved' =
                'cover-unresolved';
              try {
                const latest = await loadVerifiedProjectDocument(
                  authority.projectPath,
                  registration,
                );
                assertCurrent();
                if (!latest.document || latest.document.meta.id !== document.meta.id)
                  throw new Error('project identity changed during cover reconciliation', {
                    cause: error,
                  });
                let actual = latest.document;
                if (JSON.stringify(actual) === JSON.stringify(commit.after)) {
                  const restored = structuredClone(commit.before);
                  restored.meta.version = actual.meta.version + 1;
                  restored.meta.updated_at = new Date().toISOString();
                  saveProject(authority.projectPath, restored);
                  reportProjectDocumentSaved(authority.projectPath);
                  actual = restored;
                  disposition = 'cover-restored';
                } else disposition = 'cover-changed';
                const errText = error instanceof Error ? error.message : 'Studio use failed';
                const suffix =
                  disposition === 'cover-restored'
                    ? '; canonical cover restored; retry with refreshed revisions.'
                    : '; newer canonical cover retained; review before retrying.';
                return {
                  ok: false,
                  error: {
                    code: 'response_failed',
                    partial: disposition,
                    message: errText + suffix,
                  },
                  recovery: {
                    ...studioView(loadStudioState(ports).state, captured.binding),
                    projectRevision: actual.meta.version,
                    projectCover: actual.meta.cover_image ?? null,
                  },
                };
              } catch (reconciliationError) {
                const rMsg =
                  reconciliationError instanceof Error ? reconciliationError.message : 'unknown';
                return {
                  ok: false,
                  error: {
                    code: 'response_failed',
                    partial: disposition,
                    message: `Canonical cover was saved but Studio use failed; reconciliation unavailable: ${rMsg}`,
                  },
                };
              }
            }
          }
          assertCurrent();
          return { ok: true, data, view: currentView(document, state) };
        });
        return typeof prepared === 'function' ? await prepared() : prepared;
      } catch (error) {
        return {
          ok: false,
          error: {
            code: error instanceof StudioError ? error.code : 'response_failed',
            message: error instanceof Error ? error.message.slice(0, 500) : 'Studio host failed',
          },
        };
      }
    },
  });
}
