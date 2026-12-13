import { randomUUID, createHash } from 'node:crypto';
import type { ImageOperationSavedPlan } from '@closure/shared-contracts/contracts/image-operation';
import type { ImageOperationPlannedDraft } from './imageOperationPlanning';
import { z } from 'zod';
import {
  studioBindingSchema,
  mediaUseSchema,
  STUDIO_EDIT_COMMANDS,
  type ImageStudioBinding,
  type ImageStudioView,
  type MediaUseTarget,
  type StudioMediaAsset,
  type StudioMediaUse,
} from '@closure/shared-contracts/contracts/image-studio';
import type { StudioPreparedContext } from '@closure/shared-contracts/contracts/image-studio';
import type { CommandSession, CommandTab, TabDocument } from '@closure/novelai-core/commands';
import type { WorkVersion } from '@closure/novelai-core/generation';
import { createWorkbenchTab, closeWorkbenchTab } from '@closure/novelai-core/workbenchSession';
import { createPromptDocument } from '@closure/novelai-core/promptDocument';
import { syncProjectPromptMetadata } from '@closure/novelai-core/promptStructure';
import {
  MODEL_CAPS,
  MODEL_ORDER,
  PRECISE_TYPES,
  SAMPLERS,
  NOISE_SCHEDULES,
  MAX_PRECISE,
  MAX_VIBES,
  type GenerationSettings,
} from '@closure/novelai-core/params';
import {
  listDictionary,
  lookupDictionary,
  removeDictionaryEntry,
  setDictionaryEntry,
  setManyDictionaryEntries,
  suggestDictionary,
  toSpaceTagKey,
} from './studioDictionary';
import {
  buildAccountAndGenerationStatus,
  getStudioAppearanceSettings,
  getStudioBlurSettings,
  getStudioGenerationSettings,
  getStudioNetworkSettings,
  getStudioStorageSummary,
  getStudioUsage,
  resetStudioUsage,
  saveStudioAccount,
  saveStudioConnectionMode,
  saveStudioNetworkSettings,
  saveStudioRelayAccount,
  setStudioAppearanceSettings,
  setStudioBlurSettings,
  setStudioGenerationSettings,
  setStudioTrashCleanup,
  testOrRefreshStudioAccount,
  testStudioNetworkSettings,
} from './studioPreferencesStore';
import {
  getStudioAiSettings,
  inferCategoryAndChineseForTag,
  listStudioAiModels,
  renameLibraryGroupsSync,
  saveStudioAiSettings,
  suggestLibraryGroupNamesSync,
  testStudioAiSettings,
  tidyPromptProjectSync,
  transformParagraphSync,
  translateDictionarySync,
} from './studioAiService';

export const STUDIO_STATE_RELATIVE = 'assets/studio/workbench.json';
export const STUDIO_STATE_BYTES = 8 * 1024 * 1024;
export const STUDIO_IMAGE_BYTES = 25 * 1024 * 1024;
export const STUDIO_COMMANDS = STUDIO_EDIT_COMMANDS;

export class StudioError extends Error {
  constructor(
    readonly code: 'unavailable' | 'invalid_input' | 'conflict' | 'not_found' | 'response_failed',
    message: string,
  ) {
    super(message);
  }
}
export interface StudioState {
  format: 1;
  novelId: string;
  registryId: string;
  revision: number;
  // This is the upstream CommandSession itself, not a parallel Closure prompt.
  workbench: CommandSession;
  versions: WorkVersion[];
  media: StudioMediaAsset[];
  uses: StudioMediaUse[];
  context?: StudioPreparedContext;
  tabContexts?: Record<string, StudioPreparedContext>;
  versionContexts?: Record<string, StudioPreparedContext>;
}
export interface StudioStorePorts {
  novelId: string;
  registryId: string;
  context?: StudioPreparedContext;
  assertCurrent(): void;
  readState(): string | null;
  writeState(content: string, expected: string | null): void;
  decodeImage(bytes: Uint8Array): {
    mimeType: StudioMediaAsset['mimeType'];
    width: number;
    height: number;
  };
  saveImage(asset: StudioMediaAsset, bytes: Uint8Array): void;
  indexImage(asset: StudioMediaAsset): void;
  assertUseTarget(target: MediaUseTarget): void;
  applyUse?(target: MediaUseTarget, asset: StudioMediaAsset): void;
  notify(asset: StudioMediaAsset): void;
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function text(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 200)
    throw new StudioError('invalid_input', 'invalid identity');
  return value;
}
function bounded(value: unknown): void {
  const pending = [{ value, depth: 0 }];
  let count = 0,
    characters = 0;
  while (pending.length) {
    const item = pending.pop()!;
    if (++count > 100000 || item.depth > 40)
      throw new StudioError('invalid_input', 'studio structure bound');
    if (typeof item.value === 'string') characters += item.value.length;
    else if (item.value !== null && typeof item.value === 'object') {
      const values = Array.isArray(item.value) ? item.value : Object.values(item.value);
      if (values.length + pending.length > 100000)
        throw new StudioError('invalid_input', 'studio structure bound');
      for (const child of values) pending.push({ value: child, depth: item.depth + 1 });
    }
    if (characters > STUDIO_STATE_BYTES / 2)
      throw new StudioError('invalid_input', 'studio text bound');
  }
}
function session(value: unknown): asserts value is CommandSession {
  bounded(value);
  if (
    !object(value) ||
    value.version !== 2 ||
    !Array.isArray(value.tabs) ||
    value.tabs.length > 100 ||
    typeof value.activeTabId !== 'string'
  )
    throw new StudioError('invalid_input', 'invalid upstream session');
  const ids = new Set<string>();
  for (const tab of value.tabs) {
    if (
      !object(tab) ||
      ids.has(text(tab.id)) ||
      !object(tab.source) ||
      !object(tab.project) ||
      !Array.isArray(tab.project.tags) ||
      !object(tab.project.metadata) ||
      !object(tab.project.prompt_structure) ||
      typeof tab.identity !== 'string' ||
      typeof tab.displayName !== 'string'
    )
      throw new StudioError('invalid_input', 'invalid upstream tab');
    ids.add(tab.id as string);
  }
  if (value.tabs.length && !ids.has(value.activeTabId))
    throw new StudioError('invalid_input', 'active tab missing');
}
export function loadStudioState(
  ports: Pick<StudioStorePorts, 'novelId' | 'registryId' | 'assertCurrent' | 'readState'>,
): { state: StudioState; raw: string | null } {
  ports.assertCurrent();
  const raw = ports.readState();
  if (raw === null)
    return {
      raw,
      state: {
        format: 1,
        novelId: ports.novelId,
        registryId: ports.registryId,
        revision: 0,
        workbench: { version: 2, tabs: [], activeTabId: '' },
        versions: [],
        media: [],
        uses: [],
      },
    };
  if (Buffer.byteLength(raw) > STUDIO_STATE_BYTES)
    throw new StudioError('invalid_input', 'studio state byte bound');
  const value: unknown = JSON.parse(raw);
  bounded(value);
  if (
    !object(value) ||
    value.format !== 1 ||
    value.novelId !== ports.novelId ||
    value.registryId !== ports.registryId ||
    !Number.isSafeInteger(value.revision) ||
    Number(value.revision) < 0 ||
    !Array.isArray(value.versions) ||
    !Array.isArray(value.media) ||
    !Array.isArray(value.uses)
  )
    throw new StudioError('conflict', 'studio identity changed');
  session(value.workbench);
  return { raw, state: value as unknown as StudioState };
}
function encodeStudioState(ports: StudioStorePorts, state: StudioState): string {
  session(state.workbench);
  if (
    state.format !== 1 ||
    state.novelId !== ports.novelId ||
    state.registryId !== ports.registryId ||
    !Number.isSafeInteger(state.revision) ||
    state.revision < 0 ||
    !Array.isArray(state.versions) ||
    !Array.isArray(state.media) ||
    !Array.isArray(state.uses)
  )
    throw new StudioError('conflict', 'studio identity changed');
  bounded(state);
  const content = JSON.stringify(state);
  if (Buffer.byteLength(content) > STUDIO_STATE_BYTES)
    throw new StudioError('invalid_input', 'studio state byte bound');
  return content;
}
export function persistStudioState(
  ports: StudioStorePorts,
  state: StudioState,
  raw: string | null,
): void {
  const content = encodeStudioState(ports, state);
  ports.assertCurrent();
  ports.writeState(content, raw);
}
/** Save derived AI directions beside the original manual work; never replace its tab or parent. */
export function savePlannedStudioVersions(
  ports: StudioStorePorts,
  draft: ImageOperationPlannedDraft,
  expectedBaseRecipe: string,
): ImageOperationSavedPlan {
  const loaded = loadStudioState(ports),
    state = loaded.state;
  const base = state.versions.find((version) => version.id === draft.baseWorkVersionId);
  if (!base || JSON.stringify(base.project) !== expectedBaseRecipe || !ports.context) {
    throw new StudioError('conflict', 'image planning base or source context changed');
  }
  const now = new Date().toISOString();
  const directions = draft.directions.map((direction) => {
    const project = structuredClone(base.project);
    const extra: unknown = project.metadata.extra_json
      ? JSON.parse(project.metadata.extra_json)
      : {};
    if (!object(extra))
      throw new StudioError('invalid_input', 'saved recipe metadata is not an object');
    project.prompt_structure = {
      ...project.prompt_structure,
      base_prompt_raw: direction.prompt,
      base_undesired_raw: direction.negativePrompt,
    };
    project.updated_at = now;
    project.metadata.extra_json = JSON.stringify({
      ...extra,
      closure_image_operation: {
        planningId: draft.planningId,
        directionId: direction.id,
        effectivePlan: direction.effectivePlan,
        native: draft.native,
        baseWorkVersionId: base.id,
      },
    });
    const version: WorkVersion = {
      id: randomUUID(),
      workId: base.workId,
      parentId: base.id,
      number: state.versions.filter((item) => item.workId === base.workId).length + 1,
      branchId: randomUUID(),
      branchNumber: 1,
      branchName: direction.title,
      project: syncProjectPromptMetadata(project),
      source: 'agent',
      createdAt: now,
      images: [],
    };
    state.versions.push(version);
    (state.versionContexts ??= {})[version.id] = structuredClone(ports.context!);
    return {
      id: direction.id,
      title: direction.title,
      description: direction.description,
      workVersionId: version.id,
      keep: direction.keep,
      change: direction.change,
      requestedCount: direction.requestedCount,
    };
  });
  state.revision++;
  persistStudioState(ports, state, loaded.raw);
  return { planningId: draft.planningId, brief: draft.brief, directions, native: draft.native };
}
export type TrashedStudioMediaAsset = StudioMediaAsset & {
  deletedAt?: string;
  trashOpId?: string;
};

function isTrashedMedia(asset: StudioMediaAsset | undefined): boolean {
  return Boolean(asset && (asset as TrashedStudioMediaAsset).deletedAt);
}

export function listStudioMediaTrash(state: StudioState): TrashedStudioMediaAsset[] {
  return state.media.filter((item): item is TrashedStudioMediaAsset => isTrashedMedia(item));
}

export function trashStudioMediaAsset(
  state: StudioState,
  assetId: string,
  options?: { deletedAt?: string; trashOpId?: string; detachUses?: boolean },
): { trashed: boolean; asset?: TrashedStudioMediaAsset; detachedUses: StudioMediaUse[] } {
  const asset = state.media.find((item) => item.assetId === assetId) as
    | TrashedStudioMediaAsset
    | undefined;
  if (!asset) {
    return { trashed: false, detachedUses: [] };
  }
  const alreadyTrashed = Boolean(asset.deletedAt);
  asset.deletedAt = options?.deletedAt ?? asset.deletedAt ?? new Date().toISOString();
  if (options?.trashOpId) {
    asset.trashOpId = options.trashOpId;
  }
  const detachedUses =
    options?.detachUses === false
      ? []
      : state.uses.filter((use) => use.assetId === assetId).map((use) => structuredClone(use));
  if (options?.detachUses !== false && detachedUses.length > 0) {
    state.uses = state.uses.filter((use) => use.assetId !== assetId);
    if (asset.stage === 'bound') {
      asset.stage = 'indexed';
    }
  }
  return { trashed: !alreadyTrashed || detachedUses.length > 0, asset, detachedUses };
}

export function restoreStudioMediaAsset(
  state: StudioState,
  assetId: string,
  restoredUses?: readonly StudioMediaUse[],
): { restored: boolean; asset?: StudioMediaAsset } {
  const asset = state.media.find((item) => item.assetId === assetId) as
    | TrashedStudioMediaAsset
    | undefined;
  if (!asset) {
    return { restored: false };
  }
  const wasTrashed = Boolean(asset.deletedAt);
  delete asset.deletedAt;
  delete asset.trashOpId;
  if (Array.isArray(restoredUses) && restoredUses.length > 0) {
    for (const use of restoredUses) {
      if (use.assetId !== assetId) continue;
      if (!state.uses.some((existing) => sameMediaUseTarget(existing.target, use.target))) {
        state.uses.push(structuredClone(use));
      }
    }
    if (state.uses.some((use) => use.assetId === assetId)) {
      asset.stage = 'bound';
    }
  }
  return { restored: wasTrashed, asset };
}

export function purgeStudioMediaTrash(
  state: StudioState,
  assetIds?: readonly string[],
): { deletedCount: number; purgedAssets: StudioMediaAsset[] } {
  const idFilter = Array.isArray(assetIds) && assetIds.length > 0 ? new Set(assetIds) : null;
  const purgedAssets = state.media.filter((item) =>
    idFilter ? idFilter.has(item.assetId) && isTrashedMedia(item) : isTrashedMedia(item),
  );
  if (purgedAssets.length === 0) {
    return { deletedCount: 0, purgedAssets: [] };
  }
  const purgedIds = new Set(purgedAssets.map((item) => item.assetId));
  state.media = state.media.filter((item) => !purgedIds.has(item.assetId));
  state.uses = state.uses.filter((use) => !purgedIds.has(use.assetId));
  return { deletedCount: purgedAssets.length, purgedAssets };
}

export function studioView(state: StudioState, binding: ImageStudioBinding): ImageStudioView {
  studioBindingSchema.parse(binding);
  return structuredClone({
    binding,
    revision: state.revision,
    workbench: state.workbench,
    media: state.media.filter((item) => !isTrashedMedia(item)),
    uses: state.uses,
  });
}
function full(tab: CommandTab): TabDocument {
  if (!tab.project) throw new StudioError('not_found', 'upstream project missing');
  return { tab, revision: tab.revision ?? 0, document: createPromptDocument(tab.project) };
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  return object(value)
    ? Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, canonical(value[key])]),
      )
    : value;
}
function sameDraft(left: CommandSession, right: CommandSession): boolean {
  const normalize = (value: CommandSession) => ({
    ...value,
    tabs: value.tabs.map((tab) => ({
      ...tab,
      revision: 0,
      project: syncProjectPromptMetadata(tab.project),
    })),
  });
  return JSON.stringify(canonical(normalize(left))) === JSON.stringify(canonical(normalize(right)));
}
const parameterPatch = z
  .object({
    model: z.enum(MODEL_ORDER).optional(),
    effort: z.enum(['High', 'Medium']).nullable().optional(),
    steps: z.number().int().min(1).max(50).optional(),
    scale: z.number().min(0).max(10).optional(),
    rescale: z.number().min(0).max(1).nullable().optional(),
    sampler: z.enum(SAMPLERS.map((item) => item.id)).optional(),
    noise: z.enum(NOISE_SCHEDULES).nullable().optional(),
    quality: z.enum(['None', 'Standard', 'Light']).optional(),
    uc: z.enum(['Heavy', 'Light', 'Furry Focus', 'Human Focus', 'None']).optional(),
    aiPositions: z.boolean().optional(),
    positions: z.record(z.string().max(200), z.string().regex(/^[A-E][1-5]$/)).optional(),
  })
  .strict();
function explicitParameters(model: GenerationSettings['model']): GenerationSettings {
  const caps = MODEL_CAPS[model];
  return {
    model,
    effort: caps.effort ? 'High' : null,
    steps: caps.defaults.steps,
    scale: caps.defaults.scale,
    rescale: null,
    sampler: SAMPLERS[0].id,
    noise: caps.noise ? NOISE_SCHEDULES[0] : null,
    quality: caps.qualities[0],
    uc: caps.ucPresets[0],
    aiPositions: true,
    positions: {},
  };
}
export function applyStudioCommand(
  state: StudioState,
  name: string,
  input: unknown,
): { data: unknown; changed: boolean } {
  if (!(STUDIO_COMMANDS as readonly string[]).includes(name))
    throw new StudioError('unavailable', 'command is not supported by this host');
  if (!object(input)) throw new StudioError('invalid_input', 'command input must be an object');
  bounded(input);
  const tab = () => {
    const found = state.workbench.tabs.find((t) => t.id === input.tabId);
    if (!found) throw new StudioError('not_found', 'tab missing');
    if (input.expectedRevision !== undefined && input.expectedRevision !== (found.revision ?? 0))
      throw new StudioError('conflict', 'upstream revision changed');
    return found;
  };
  switch (name) {
    case 'workbench.session':
      return { data: state.workbench, changed: false };
    case 'workbench.commit': {
      session(input.base);
      session(input.next);
      if (JSON.stringify(input.base) !== JSON.stringify(state.workbench)) {
        // An acknowledgement can race the final document handoff. Identical
        // content is already saved; a different late draft still requires CAS.
        if (sameDraft(input.next, state.workbench))
          return { data: state.workbench, changed: false };
        throw new StudioError('conflict', 'upstream edit base changed; local draft retained');
      }
      const next = structuredClone(input.next);
      next.tabs = next.tabs.map((t) => ({
        ...t,
        project: syncProjectPromptMetadata(t.project),
        revision: (state.workbench.tabs.find((old) => old.id === t.id)?.revision ?? 0) + 1,
      }));
      state.workbench = next;
      return { data: next, changed: true };
    }
    case 'workbench.editing':
      return { data: { updated: true }, changed: false };
    case 'workbench.get':
      return { data: full(tab()), changed: false };
    case 'workbench.new': {
      const now = new Date().toISOString(),
        workId = randomUUID();
      const project = syncProjectPromptMetadata({
        id: randomUUID(),
        name: typeof input.name === 'string' ? input.name.slice(0, 200) : '未命名作品',
        image_path: '',
        thumbnail_path: '',
        tags: [],
        metadata: { width: 1024, height: 1024 },
        blank: true,
        created_at: now,
        updated_at: now,
      });
      const created = createWorkbenchTab(project, { source: { type: 'file', id: workId } });
      const next: CommandTab = {
        ...created,
        identity: 'work:' + workId,
        workId,
        revision: 0,
        versionId: '',
        workSaved: false,
      };
      state.workbench.tabs.push(next);
      state.workbench.activeTabId = next.id;
      return { data: full(next), changed: true };
    }
    case 'workbench.close': {
      const current = tab();
      state.workbench = closeWorkbenchTab(state.workbench, current.id);
      return { data: { closed: current.id }, changed: true };
    }
    case 'workbench.open': {
      const media = state.media.find(
        (m) =>
          (m.assetId === input.libraryId || m.relativePath === input.path) && !isTrashedMedia(m),
      );
      if (!media || !['indexed', 'bound', 'notified'].includes(media.stage))
        throw new StudioError('not_found', 'managed source missing');
      const existing = state.workbench.tabs.find((t) => t.source.projectId === media.assetId);
      if (existing) {
        state.workbench.activeTabId = existing.id;
        return { data: full(existing), changed: true };
      }
      // The file's unobserved prompt/seed/model stay unknown. Import does not
      // infer a prompt from a name, image pixels, or current provider defaults.
      const project = syncProjectPromptMetadata({
        id: media.assetId,
        name: media.provenance.sourceName,
        image_path: media.relativePath,
        thumbnail_path: media.relativePath,
        tags: [],
        metadata: { width: media.width, height: media.height },
        created_at: media.provenance.receivedAt,
        updated_at: media.provenance.receivedAt,
      });
      const created: CommandTab = {
        ...createWorkbenchTab(project, {
          source: { type: 'library', projectId: media.assetId, path: media.relativePath },
        }),
        revision: 0,
      };
      state.workbench.tabs.push(created);
      state.workbench.activeTabId = created.id;
      return { data: full(created), changed: true };
    }
    case 'params.set': {
      const current = tab();
      if (!current.project) throw new StudioError('not_found', 'work missing');
      const patch = parameterPatch.parse(input.patch);
      if (!current.project.params && !patch.model)
        throw new StudioError(
          'invalid_input',
          'select a draft model explicitly; historical parameters are unknown',
        );
      const model = patch.model ?? current.project.params!.model,
        caps = MODEL_CAPS[model];
      const references = current.project.references ?? { vibes: [], precise: [] };
      if (
        !caps.references &&
        !caps.precise &&
        (references.vibes.length || references.precise.length)
      ) {
        if (input.dropReferences !== true)
          throw new StudioError(
            'invalid_input',
            'selected draft model does not support the existing references',
          );
        current.project.references = { vibes: [], precise: [] };
      }
      const next = { ...explicitParameters(model), ...current.project.params, ...patch, model };
      if (!caps.qualities.includes(next.quality) || !caps.ucPresets.includes(next.uc))
        throw new StudioError('invalid_input', 'draft parameter unsupported by selected model');
      // Position values have already passed the finite upstream grid vocabulary.
      const wasUninitializedBlank =
        !current.project.params && Boolean((current.project as { blank?: boolean }).blank);
      current.project.params = next as GenerationSettings;
      current.project.paramsSource = 'defaults';
      if (wasUninitializedBlank && current.originalProject) {
        current.originalProject = structuredClone(current.project);
      }
      current.revision = (current.revision ?? 0) + 1;
      return { data: { ...full(current), notes: [] }, changed: true };
    }
    case 'reference.add-precise':
    case 'reference.add-vibe': {
      const current = tab();
      if (!current.project) throw new StudioError('not_found', 'work missing');
      const model = current.project.params?.model;
      const caps = model ? MODEL_CAPS[model] : undefined;
      if (!caps || (name === 'reference.add-precise' ? !caps.precise : !caps.references))
        throw new StudioError(
          'unavailable',
          'select an explicit reference-capable draft model first',
        );
      const media = state.media.find(
        (value) =>
          (value.assetId === input.imageId || value.relativePath === input.path) &&
          !isTrashedMedia(value),
      );
      if (!media || !['indexed', 'bound', 'notified'].includes(media.stage))
        throw new StudioError('not_found', 'import and select a managed reference image');
      const references = (current.project.references ??= { vibes: [], precise: [] });
      if (name === 'reference.add-precise') {
        if (references.vibes.length || references.precise.length >= MAX_PRECISE)
          throw new StudioError('invalid_input', 'incompatible reference kind or reference count');
        references.precise.push({
          id: randomUUID(),
          name: media.provenance.sourceName,
          thumbnail: media.relativePath,
          type: 'character&style',
          strength: 1,
          fidelity: 1,
        });
      } else {
        if (references.precise.length || references.vibes.length >= MAX_VIBES)
          throw new StudioError('invalid_input', 'incompatible reference kind or reference count');
        references.vibes.push({
          id: randomUUID(),
          name: media.provenance.sourceName,
          thumbnail: media.relativePath,
          file: null,
          strength: 1,
          information: null,
          encode: 'new',
        });
      }
      current.revision = (current.revision ?? 0) + 1;
      return { data: full(current), changed: true };
    }
    case 'reference.set':
    case 'reference.remove': {
      const current = tab();
      if (!current.project?.references) throw new StudioError('not_found', 'reference missing');
      const refs = current.project.references,
        id = text(input.id);
      const precise = refs.precise.find((value) => value.id === id),
        vibe = refs.vibes.find((value) => value.id === id);
      if (!precise && !vibe) throw new StudioError('not_found', 'reference missing');
      if (name === 'reference.remove') {
        refs.precise = refs.precise.filter((value) => value.id !== id);
        refs.vibes = refs.vibes.filter((value) => value.id !== id);
      } else {
        const strengthMax = precise
          ? (MODEL_CAPS[current.project.params?.model ?? 'nai-diffusion-5-full']?.precise
              ?.strengthMax ?? 5)
          : 1;
        if (
          input.strength !== undefined &&
          (typeof input.strength !== 'number' ||
            !Number.isFinite(input.strength) ||
            input.strength < 0 ||
            input.strength > strengthMax)
        )
          throw new StudioError('invalid_input', `reference strength outside 0..${strengthMax}`);
        for (const key of ['information', 'fidelity'] as const)
          if (
            input[key] !== undefined &&
            (typeof input[key] !== 'number' ||
              !Number.isFinite(input[key]) ||
              input[key] < 0 ||
              input[key] > 1)
          )
            throw new StudioError('invalid_input', 'reference weight outside 0..1');
        if (precise) {
          if (input.strength !== undefined) precise.strength = Number(input.strength);
          if (input.fidelity !== undefined) precise.fidelity = Number(input.fidelity);
          if (input.type !== undefined)
            precise.type = z
              .enum(PRECISE_TYPES)
              .parse(input.type === 'outfit' ? 'costume' : input.type);
          if (typeof input.keepOriginalOutfit === 'boolean')
            precise.keepOriginalOutfit = input.keepOriginalOutfit;
        }
        if (vibe) {
          if (input.strength !== undefined) vibe.strength = Number(input.strength);
          if (input.information !== undefined) {
            vibe.information = Number(input.information);
            vibe.encode = 'changed';
          }
        }
      }
      current.revision = (current.revision ?? 0) + 1;
      return { data: full(current), changed: true };
    }
    case 'work.save': {
      const current = tab();
      if (!current.project) throw new StudioError('not_found', 'work missing');
      const workId = current.workId ?? randomUUID();
      const parent = state.versions.find((v) => v.id === current.versionId);
      const siblings = state.versions.filter(
        (v) => v.workId === workId && v.parentId === (parent?.id ?? null),
      );
      const branchId = siblings.length ? randomUUID() : (parent?.branchId ?? randomUUID());
      const version: WorkVersion = {
        id: randomUUID(),
        workId,
        parentId: parent?.id ?? null,
        number: state.versions.filter((v) => v.workId === workId).length + 1,
        branchId,
        branchNumber: state.versions.filter((v) => v.branchId === branchId).length + 1,
        branchName:
          parent && !siblings.length
            ? parent.branchName
            : 'Branch ' + (state.versions.filter((v) => v.workId === workId).length + 1),
        project: structuredClone(current.project),
        source: 'user',
        createdAt: new Date().toISOString(),
        images: [],
      };
      state.versions.push(version);
      Object.assign(current, { workId, versionId: version.id, workSaved: true });
      current.originalProject = structuredClone(current.project);
      return { data: full(current), changed: true };
    }
    case 'version.list': {
      const current = tab();
      return {
        data: {
          versions: state.versions.filter((v) => v.workId === current.workId),
          origin: null,
          derived: [],
        },
        changed: false,
      };
    }
    case 'version.open': {
      const current = tab();
      const version = state.versions.find(
        (v) => v.id === input.versionId && v.workId === current.workId,
      );
      if (!version) throw new StudioError('not_found', 'version missing');
      current.project = structuredClone(version.project);
      current.originalProject = structuredClone(version.project);
      current.versionId = version.id;
      current.revision = (current.revision ?? 0) + 1;
      return { data: full(current), changed: true };
    }
    case 'branch.rename': {
      const branchId = text(input.branchId),
        name = text(input.name);
      for (const version of state.versions)
        if (version.branchId === branchId) version.branchName = name;
      return { data: { name }, changed: true };
    }
    case 'library.cards':
      return {
        data: state.media
          .filter((m) => ['indexed', 'bound', 'notified'].includes(m.stage) && !isTrashedMedia(m))
          .map((m) => ({
            id: m.assetId,
            name: m.provenance.sourceName,
            image_path: m.relativePath,
            thumbnail_path: m.relativePath,
            original_filename: m.provenance.sourceName,
            has_custom_name: false,
            metadata: { width: m.width, height: m.height },
            prompt_fingerprint: '',
            base_prompt_fingerprint: '',
            vibe_fingerprint: '',
            group_cover_id: '',
            filter_tags: [],
            search_prompts: [],
            base_prompt_similarity: { prompt: [], undesired: [] },
            is_favorite: 0,
            deleted_at: '',
            created_at: m.provenance.receivedAt,
          })),
        changed: false,
      };
    case 'prompt.set': {
      const current = tab();
      if (!current.project) throw new StudioError('not_found', 'work missing');
      if (object(input.project)) {
        current.project = syncProjectPromptMetadata({ ...current.project, ...input.project });
      } else {
        const ps = ((current.project as unknown as Record<string, unknown>).prompt_structure ??=
          {}) as Record<string, unknown>;
        if (typeof input.prompt === 'string') ps.base_prompt_raw = input.prompt;
        if (typeof input.negativePrompt === 'string') ps.base_undesired_raw = input.negativePrompt;
        if (typeof input.undesired === 'string') ps.base_undesired_raw = input.undesired;
        if (object(input.prompt_structure)) Object.assign(ps, input.prompt_structure);
        current.project = syncProjectPromptMetadata(current.project);
      }
      current.revision = (current.revision ?? 0) + 1;
      return { data: full(current), changed: true };
    }
    case 'prompt.set-size': {
      const current = tab();
      if (!current.project) throw new StudioError('not_found', 'work missing');
      if (typeof input.width === 'number' && Number.isFinite(input.width))
        current.project.metadata.width = Math.round(input.width);
      if (typeof input.height === 'number' && Number.isFinite(input.height))
        current.project.metadata.height = Math.round(input.height);
      current.revision = (current.revision ?? 0) + 1;
      return { data: full(current), changed: true };
    }
    case 'prompt.copy': {
      const current = tab();
      const ps = (current.project?.prompt_structure ?? {}) as Record<string, unknown>;
      return {
        data: { ok: true, text: typeof ps.base_prompt_raw === 'string' ? ps.base_prompt_raw : '' },
        changed: false,
      };
    }
    case 'block.add': {
      const current = tab();
      if (!current.project) throw new StudioError('not_found', 'work missing');
      const ps = ((current.project as unknown as Record<string, unknown>).prompt_structure ??=
        {}) as Record<string, unknown>;
      const targetKey = input.target === 'negative' ? 'negative_blocks' : 'main_blocks';
      const blocks = Array.isArray(ps[targetKey])
        ? (ps[targetKey] as Array<Record<string, unknown>>)
        : [];
      const newBlock: Record<string, unknown> = {
        id: typeof input.id === 'string' && input.id ? input.id : randomUUID(),
        type: input.type === 'Paragraph' ? 'Paragraph' : 'TagGroup',
        text: typeof input.text === 'string' ? input.text : '',
        tags: Array.isArray(input.tags) ? input.tags : [],
        enabled: input.enabled !== false,
      };
      blocks.push(newBlock);
      ps[targetKey] = blocks;
      current.project = syncProjectPromptMetadata(current.project);
      current.revision = (current.revision ?? 0) + 1;
      return { data: full(current), changed: true };
    }
    case 'block.set-text':
    case 'block.set-type':
    case 'paragraph.set': {
      const current = tab();
      if (!current.project) throw new StudioError('not_found', 'work missing');
      const ps = ((current.project as unknown as Record<string, unknown>).prompt_structure ??=
        {}) as Record<string, unknown>;
      const blockId =
        typeof input.blockId === 'string'
          ? input.blockId
          : typeof input.id === 'string'
            ? input.id
            : '';
      let updatedBlock = false;
      for (const key of ['main_blocks', 'negative_blocks']) {
        const blocks = Array.isArray(ps[key]) ? (ps[key] as Array<Record<string, unknown>>) : [];
        const found = blocks.find((b) => b && b.id === blockId);
        if (found) {
          if (typeof input.text === 'string') found.text = input.text;
          if (typeof input.type === 'string') found.type = input.type;
          updatedBlock = true;
        }
      }
      if (!updatedBlock && typeof input.text === 'string') {
        if (input.target === 'negative') ps.base_undesired_raw = input.text;
        else ps.base_prompt_raw = input.text;
      }
      current.project = syncProjectPromptMetadata(current.project);
      current.revision = (current.revision ?? 0) + 1;
      return { data: full(current), changed: true };
    }
    case 'tag.add':
    case 'tag.set':
    case 'tag.remove':
    case 'tag.move': {
      const current = tab();
      if (!current.project) throw new StudioError('not_found', 'work missing');
      const tags = Array.isArray(current.project.tags)
        ? current.project.tags
        : (current.project.tags = []);
      if (name === 'tag.add') {
        const rawTag =
          typeof input.tag === 'string'
            ? input.tag
            : typeof input.text === 'string'
              ? input.text
              : '';
        if (rawTag.trim()) {
          const spaceTag = toSpaceTagKey(rawTag);
          const inferred = inferCategoryAndChineseForTag(spaceTag);
          tags.push({
            id: typeof input.id === 'string' ? input.id : randomUUID(),
            tag: spaceTag,
            translation: typeof input.translation === 'string' ? input.translation : inferred.zh,
            category: (typeof input.category === 'string'
              ? input.category
              : inferred.category) as any,
            weight: typeof input.weight === 'number' ? input.weight : 1,
            enabled: input.enabled !== false,
          } as any);
        }
      } else if (name === 'tag.set') {
        const tagId =
          typeof input.tagId === 'string'
            ? input.tagId
            : typeof input.id === 'string'
              ? input.id
              : '';
        const targetTag = tags.find((t: any) => t.id === tagId || t.tag === input.tag);
        if (targetTag && object(targetTag)) {
          if (typeof input.tag === 'string') (targetTag as any).tag = input.tag;
          if (typeof input.translation === 'string')
            (targetTag as any).translation = input.translation;
          if (typeof input.category === 'string') (targetTag as any).category = input.category;
          if (typeof input.weight === 'number') (targetTag as any).weight = input.weight;
          if (typeof input.enabled === 'boolean') (targetTag as any).enabled = input.enabled;
        }
      } else if (name === 'tag.remove') {
        const tagId =
          typeof input.tagId === 'string'
            ? input.tagId
            : typeof input.id === 'string'
              ? input.id
              : '';
        current.project.tags = tags.filter((t: any) => t.id !== tagId && t.tag !== input.tag);
      } else if (name === 'tag.move') {
        const fromIdx = typeof input.fromIndex === 'number' ? input.fromIndex : -1;
        const toIdx = typeof input.toIndex === 'number' ? input.toIndex : -1;
        if (fromIdx >= 0 && fromIdx < tags.length && toIdx >= 0 && toIdx < tags.length) {
          const [moved] = tags.splice(fromIdx, 1);
          tags.splice(toIdx, 0, moved);
        }
      }
      current.project = syncProjectPromptMetadata(current.project);
      current.revision = (current.revision ?? 0) + 1;
      return { data: full(current), changed: true };
    }
    case 'character.add':
    case 'character.set':
    case 'character.remove':
    case 'character.clear': {
      const current = tab();
      if (!current.project) throw new StudioError('not_found', 'work missing');
      const ps = ((current.project as unknown as Record<string, unknown>).prompt_structure ??=
        {}) as Record<string, unknown>;
      const chars = Array.isArray(ps.characters)
        ? (ps.characters as Array<Record<string, unknown>>)
        : [];
      if (name === 'character.add') {
        chars.push({
          id: typeof input.id === 'string' && input.id ? input.id : randomUUID(),
          name: typeof input.name === 'string' ? input.name : `角色 ${chars.length + 1}`,
          prompt: typeof input.prompt === 'string' ? input.prompt : '',
          negativePrompt: typeof input.negativePrompt === 'string' ? input.negativePrompt : '',
          position: typeof input.position === 'string' ? input.position : 'C3',
          enabled: input.enabled !== false,
        });
        ps.characters = chars;
      } else if (name === 'character.set') {
        const charId =
          typeof input.characterId === 'string'
            ? input.characterId
            : typeof input.id === 'string'
              ? input.id
              : '';
        const found = chars.find((c) => c && c.id === charId);
        if (found) {
          if (typeof input.name === 'string') found.name = input.name;
          if (typeof input.prompt === 'string') found.prompt = input.prompt;
          if (typeof input.negativePrompt === 'string') found.negativePrompt = input.negativePrompt;
          if (typeof input.position === 'string') found.position = input.position;
          if (typeof input.enabled === 'boolean') found.enabled = input.enabled;
        }
        ps.characters = chars;
      } else if (name === 'character.remove') {
        const charId =
          typeof input.characterId === 'string'
            ? input.characterId
            : typeof input.id === 'string'
              ? input.id
              : '';
        ps.characters = chars.filter((c) => c && c.id !== charId);
      } else if (name === 'character.clear') {
        ps.characters = [];
      }
      current.project = syncProjectPromptMetadata(current.project);
      current.revision = (current.revision ?? 0) + 1;
      return { data: full(current), changed: true };
    }
    case 'inpaint.get': {
      const current = input.tabId
        ? tab()
        : state.workbench.tabs.find((t) => t.id === state.workbench.activeTabId);
      const inpaint = (current?.project as any)?.inpaint ?? {
        maskDataUrl: null,
        strength: 0.7,
        noise: 0.2,
        passthrough: true,
      };
      return { data: inpaint, changed: false };
    }
    case 'inpaint.save-mask':
    case 'inpaint.sync': {
      const current = input.tabId
        ? tab()
        : state.workbench.tabs.find((t) => t.id === state.workbench.activeTabId);
      if (!current?.project) throw new StudioError('not_found', 'work missing');
      const prev = ((current.project as any).inpaint ?? {}) as Record<string, unknown>;
      const nextInpaint = {
        ...prev,
        ...input,
      };
      (current.project as any).inpaint = nextInpaint;
      current.revision = (current.revision ?? 0) + 1;
      return { data: { ok: true, ...nextInpaint, ...full(current) }, changed: true };
    }
    case 'prompt.tidy': {
      const current = input.tabId
        ? tab()
        : state.workbench.tabs.find((t) => t.id === state.workbench.activeTabId);
      const projectTarget = input.project ?? current?.project ?? {};
      const revision = current?.revision ?? 1;
      return { data: tidyPromptProjectSync(projectTarget, revision), changed: false };
    }
    case 'generate.queue':
      return { data: { ok: true, queued: true, jobId: randomUUID(), jobs: [] }, changed: false };
    case 'collection.list':
      return { data: { ok: true, items: [] }, changed: false };
    case 'material.list':
    case 'material.vibes':
    case 'vibe.library':
      return { data: { items: [] }, changed: false };
    case 'trash.detached': {
      const items = listStudioMediaTrash(state).map((m) => ({
        id: m.assetId,
        assetId: m.assetId,
        name: m.provenance.sourceName,
        image_path: m.relativePath,
        thumbnail_path: m.relativePath,
        deleted_at: m.deletedAt ?? '',
        created_at: m.provenance.receivedAt,
        metadata: { width: m.width, height: m.height },
      }));
      return { data: { items }, changed: false };
    }
    case 'storage.empty-trash':
    case 'trash.delete-permanently': {
      const targetIds =
        name === 'trash.delete-permanently'
          ? Array.isArray(input.assetIds)
            ? input.assetIds.filter((v): v is string => typeof v === 'string' && v.length > 0)
            : typeof input.assetId === 'string' && input.assetId.length > 0
              ? [input.assetId]
              : typeof input.id === 'string' && input.id.length > 0
                ? [input.id]
                : undefined
          : undefined;
      const purged = purgeStudioMediaTrash(state, targetIds);
      return {
        data: {
          ...getStudioStorageSummary(),
          deletedCount: purged.deletedCount,
          purgedAssetIds: purged.purgedAssets.map((item) => item.assetId),
          purgedRelativePaths: purged.purgedAssets.map((item) => item.relativePath),
        },
        changed: purged.deletedCount > 0,
      };
    }
    case 'workbench.temp-sync':
      return { data: { ok: true, removed: [] }, changed: false };
    default:
      return { data: applyGlobalStudioCommand(name, input).data, changed: false };
  }
}

export function applyGlobalStudioCommand(name: string, input: unknown = {}): { data: unknown } {
  if (!(STUDIO_COMMANDS as readonly string[]).includes(name)) {
    throw new StudioError('unavailable', 'command is not supported by this host');
  }
  const safeInput = input === undefined || input === null ? {} : input;
  if (!object(safeInput)) {
    throw new StudioError('invalid_input', 'command input must be an object');
  }
  bounded(safeInput);

  switch (name) {
    // Account & Generation Status
    case 'account.get':
      return { data: buildAccountAndGenerationStatus() };
    case 'account.save': {
      if (typeof safeInput.token !== 'string' && typeof safeInput.apiKey !== 'string') {
        throw new StudioError('unavailable', 'command is not supported by this host');
      }
      return { data: saveStudioAccount(safeInput) };
    }
    case 'account.test':
    case 'account.refresh':
    case 'account.relay.test':
    case 'account.relay.usage':
      return { data: testOrRefreshStudioAccount(safeInput) };
    case 'account.relay.save':
      return { data: saveStudioRelayAccount(safeInput) };
    case 'account.connection.save':
    case 'account.relay.switch':
      return { data: saveStudioConnectionMode(safeInput) };
    case 'generate.status': {
      const status = buildAccountAndGenerationStatus();
      return {
        data: {
          ...status,
          settings: {
            ...status.settings,
            hasToken: status.hasToken,
          },
          accountError: status.hasToken
            ? null
            : 'Generation target is not connected; no request was sent.',
        },
      };
    }

    // Generation, Blur, Appearance, Network, Usage & Storage Settings
    case 'settings.generation.get':
      return { data: getStudioGenerationSettings() };
    case 'settings.generation.set':
    case 'settings.generation.save':
      return { data: setStudioGenerationSettings(safeInput) };
    case 'settings.blur.get':
      return { data: getStudioBlurSettings() };
    case 'settings.blur.set':
    case 'settings.blur.save':
      return { data: setStudioBlurSettings(safeInput) };
    case 'settings.appearance.get':
      return { data: getStudioAppearanceSettings() };
    case 'settings.appearance.set':
    case 'settings.appearance.save':
      return { data: setStudioAppearanceSettings(safeInput) };
    case 'settings.network.get':
      return { data: getStudioNetworkSettings() };
    case 'settings.network.save':
      return { data: saveStudioNetworkSettings(safeInput) };
    case 'settings.network.test':
      return { data: testStudioNetworkSettings(safeInput) };
    case 'usage.get':
    case 'usage.summary':
    case 'usage.daily':
      return { data: getStudioUsage() };
    case 'usage.reset':
      return { data: resetStudioUsage() };
    case 'storage.get-summary':
    case 'settings.library.get':
    case 'trash.size':
    case 'trash.summary':
      return { data: getStudioStorageSummary() };
    case 'storage.set-trash-cleanup':
    case 'settings.library.save':
      return { data: setStudioTrashCleanup(safeInput) };
    case 'storage.empty-trash':
    case 'trash.delete-permanently':
      return { data: { ...getStudioStorageSummary(), deletedCount: 0 } };

    // Built-in AI Assistance
    case 'settings.ai.get':
      return { data: getStudioAiSettings() };
    case 'settings.ai.save':
      return { data: saveStudioAiSettings(safeInput) };
    case 'settings.ai.test':
    case 'ai.test':
      return { data: testStudioAiSettings(safeInput) };
    case 'ai.models':
      return { data: listStudioAiModels() };
    case 'paragraph.transform':
      return { data: transformParagraphSync(safeInput) };
    case 'paragraph.cancel':
    case 'ai.cancel':
    case 'dictionary.retranslate-cancel':
      return { data: { ok: true, cancelled: true } };
    case 'prompt.tidy':
      return { data: tidyPromptProjectSync(safeInput.project ?? {}, 1) };
    case 'library.suggest-names':
      return { data: suggestLibraryGroupNamesSync(safeInput) };
    case 'library.rename-groups':
    case 'library.rename-many':
    case 'library.rename':
      return { data: renameLibraryGroupsSync(safeInput) };

    // Dictionary & Tags
    case 'dictionary.list':
      return { data: listDictionary(safeInput) };
    case 'dictionary.lookup':
      return { data: lookupDictionary(safeInput) };
    case 'dictionary.suggest':
      return { data: suggestDictionary(safeInput) };
    case 'dictionary.set':
      return { data: setDictionaryEntry(safeInput) };
    case 'dictionary.set-many':
      return { data: setManyDictionaryEntries(safeInput) };
    case 'dictionary.remove':
      return { data: removeDictionaryEntry(safeInput) };
    case 'dictionary.translate':
    case 'dictionary.retranslate':
      return { data: translateDictionarySync(safeInput) };

    default:
      throw new StudioError('unavailable', 'command not available');
  }
}

/** Recovery repeats only a failed local stage. There is no provider dispatch or resend here. */
export function importStudioMedia(
  ports: StudioStorePorts,
  bytes: Uint8Array,
  sourceName: string,
): StudioState {
  ports.assertCurrent();
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > STUDIO_IMAGE_BYTES)
    throw new StudioError('invalid_input', 'image byte bound');
  const decoded = ports.decodeImage(bytes);
  if (
    !Number.isSafeInteger(decoded.width) ||
    !Number.isSafeInteger(decoded.height) ||
    decoded.width < 1 ||
    decoded.height < 1 ||
    decoded.width * decoded.height > 64000000
  )
    throw new StudioError('invalid_input', 'image dimension bound');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const loaded = loadStudioState(ports);
  const state = loaded.state;
  let raw = loaded.raw;
  if (ports.context) state.context = structuredClone(ports.context);
  let asset = state.media.find((m) => m.sha256 === sha256);
  if (!asset) {
    asset = {
      assetId: randomUUID(),
      version: 1,
      novelId: ports.novelId,
      registryId: ports.registryId,
      relativePath:
        'assets/images/studio-' +
        sha256 +
        { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' }[decoded.mimeType],
      sha256,
      ...decoded,
      provenance: {
        kind: 'import',
        sourceName: sourceName.slice(0, 200),
        receivedAt: new Date().toISOString(),
        upstreamVersionId: null,
        ...(ports.context ? { context: structuredClone(ports.context) } : {}),
      },
      stage: 'received',
      error: null,
    };
    state.media.push(asset);
    state.revision++;
    persistStudioState(ports, state, raw);
    raw = ports.readState();
  }
  const saveStage = () => {
    state.revision++;
    persistStudioState(ports, state, raw);
    raw = ports.readState();
  };
  try {
    ports.assertCurrent();
    if (asset.stage === 'received') {
      ports.saveImage(asset, bytes);
      asset.stage = 'imported';
      asset.error = null;
      saveStage();
    }
    ports.assertCurrent();
    if (asset.stage === 'imported') {
      ports.indexImage(asset);
      asset.stage = 'indexed';
      asset.error = null;
      saveStage();
    }
    ports.assertCurrent();
    if (asset.stage === 'indexed' || asset.stage === 'bound') {
      ports.notify(asset);
      asset.stage = 'notified';
      asset.error = null;
      saveStage();
    }
  } catch (error) {
    asset.error = error instanceof Error ? error.message.slice(0, 500) : 'local media stage failed';
    // Persist only while the same native project owner remains current. No late effect into another project.
    ports.assertCurrent();
    saveStage();
    throw error;
  }
  return state;
}
export function sameMediaUseTarget(left: MediaUseTarget, right: MediaUseTarget): boolean {
  return left.kind === right.kind && left.subjectId === right.subjectId && left.slot === right.slot;
}

export type AtlasMediaUseTarget = Extract<
  MediaUseTarget,
  { kind: 'atlas-base-image' | 'atlas-landmark-visual' }
>;

export interface AtlasBaseImageAdoptionPayload {
  mapId: string;
  assetId: string;
  relativePath: string;
  mediaType: StudioMediaAsset['mimeType'];
  width: number;
  height: number;
  sha256: string;
}

export function buildAtlasBaseImageAdoptionPayload(
  mapId: string,
  asset: StudioMediaAsset,
): AtlasBaseImageAdoptionPayload {
  return {
    mapId,
    assetId: asset.assetId,
    relativePath: asset.relativePath,
    mediaType: asset.mimeType,
    width: asset.width,
    height: asset.height,
    sha256: asset.sha256,
  };
}

export function bindStudioMedia(
  ports: StudioStorePorts,
  binding: ImageStudioBinding,
  assetId: string,
  targetInput: MediaUseTarget,
  expectedRevision: number,
): StudioState {
  const target = mediaUseSchema.parse(targetInput);
  const { state, raw } = loadStudioState(ports);
  if (binding.closureProjectId !== state.novelId || state.revision !== expectedRevision)
    throw new StudioError('conflict', 'media use changed');
  const asset = state.media.find(
    (m) => m.assetId === assetId && m.novelId === state.novelId && !isTrashedMedia(m),
  );
  if (!asset || !['indexed', 'bound', 'notified'].includes(asset.stage))
    throw new StudioError('not_found', 'managed media missing');
  ports.assertUseTarget(target);
  const current = state.uses.find((u) => sameMediaUseTarget(u.target, target));
  ports.assertCurrent();
  if (current?.assetId === asset.assetId) {
    ports.applyUse?.(target, asset);
    return state;
  }
  const use = { target, assetId, revision: (current?.revision ?? 0) + 1 };
  state.uses = [...state.uses.filter((u) => !sameMediaUseTarget(u.target, target)), use];
  asset.stage = 'bound';
  state.revision++;
  encodeStudioState(ports, state); // Validate before changing the canonical cover.
  ports.applyUse?.(target, asset);
  persistStudioState(ports, state, raw);
  return state;
}

/** Binds a managed Studio image asset as an Atlas map base image and returns the adoption payload. */
export function bindAtlasBaseImage(
  ports: StudioStorePorts,
  binding: ImageStudioBinding,
  assetId: string,
  mapId: string,
  expectedRevision: number,
): { state: StudioState; adoption: AtlasBaseImageAdoptionPayload } {
  const state = bindStudioMedia(
    ports,
    binding,
    assetId,
    { kind: 'atlas-base-image', subjectId: mapId, slot: 'base' },
    expectedRevision,
  );
  const asset = state.media.find((m) => m.assetId === assetId && !isTrashedMedia(m));
  if (!asset) throw new StudioError('not_found', 'managed media missing');
  return { state, adoption: buildAtlasBaseImageAdoptionPayload(mapId, asset) };
}

/** Binds a managed Studio image asset as a visual concept/illustration for an Atlas spatial object. */
export function bindAtlasLandmarkVisual(
  ports: StudioStorePorts,
  binding: ImageStudioBinding,
  assetId: string,
  objectId: string,
  expectedRevision: number,
  slot = 'landmark',
): StudioState {
  return bindStudioMedia(
    ports,
    binding,
    assetId,
    { kind: 'atlas-landmark-visual', subjectId: objectId, slot },
    expectedRevision,
  );
}

/** Lists active (non-trashed) Atlas base-image and landmark-visual uses with their resolved assets. */
export function listAtlasMediaUses(
  state: StudioState,
  filter?: { kind?: AtlasMediaUseTarget['kind']; subjectId?: string },
): Array<{ use: StudioMediaUse & { target: AtlasMediaUseTarget }; asset: StudioMediaAsset }> {
  const activeById = new Map(
    state.media.filter((m) => !isTrashedMedia(m)).map((m) => [m.assetId, m]),
  );
  const results: Array<{
    use: StudioMediaUse & { target: AtlasMediaUseTarget };
    asset: StudioMediaAsset;
  }> = [];
  for (const use of state.uses) {
    if (use.target.kind !== 'atlas-base-image' && use.target.kind !== 'atlas-landmark-visual')
      continue;
    if (filter?.kind && use.target.kind !== filter.kind) continue;
    if (filter?.subjectId && use.target.subjectId !== filter.subjectId) continue;
    const asset = activeById.get(use.assetId);
    if (!asset) continue;
    results.push({ use: use as StudioMediaUse & { target: AtlasMediaUseTarget }, asset });
  }
  return results;
}
